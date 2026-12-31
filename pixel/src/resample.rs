//! Separable RGBA8 resampling for the render pipeline.
//!
//! Downscales of 2× or more average the exact source area, so fine texture
//! (feathers, 1-px stripes) cannot alias into moiré; smaller scales use a
//! Lanczos3 kernel normalised per destination pixel. Canvas `drawImage` is
//! only bilinear and drops that detail, so proxies, previews and worker
//! renders all use this instead.

/// Destination rows per strip in the two-pass loop. Bounds the intermediate
/// buffer to the source rows one band needs, not the whole frame.
const STRIP_ROWS: usize = 32;

struct Axis {
    starts: Vec<usize>,
    lens: Vec<u16>,
    offs: Vec<usize>,
    weights: Vec<f32>,
}

impl Axis {
    fn new(src: usize, dst: usize) -> Self {
        assert!(src > 0 && dst > 0, "resample: zero-sized axis");
        let f = src as f64 / dst as f64;
        let mut ax = Axis {
            starts: vec![0; dst],
            lens: vec![0; dst],
            offs: vec![0; dst],
            weights: Vec::with_capacity(src + dst),
        };
        for i in 0..dst {
            let (start, ws) = if f >= 2.0 {
                area_weights(src, dst, i)
            } else {
                lanczos_weights(src, dst, i)
            };
            ax.starts[i] = start;
            ax.lens[i] = ws.len() as u16;
            ax.offs[i] = ax.weights.len();
            ax.weights.extend_from_slice(&ws);
        }
        ax
    }
}

/// Box filter: weight of source pixel `j` is its overlap with the destination
/// pixel's source interval, normalised by the interval length.
fn area_weights(src: usize, dst: usize, i: usize) -> (usize, Vec<f32>) {
    let scale = src as f64 / dst as f64;
    let a = i as f64 * scale;
    let b = (i + 1) as f64 * scale;
    let j0 = a.floor() as usize;
    let j1 = (b.ceil() as usize).min(src);
    let span = b - a;
    let mut ws = Vec::with_capacity(j1 - j0);
    for j in j0..j1 {
        let lo = (j as f64).max(a);
        let hi = ((j + 1) as f64).min(b);
        ws.push(((hi - lo) / span) as f32);
    }
    (j0, ws)
}

/// Lanczos3, widened by the downscale factor so the kernel still integrates
/// the source area.
fn lanczos_weights(src: usize, dst: usize, i: usize) -> (usize, Vec<f32>) {
    let f = src as f64 / dst as f64;
    let stretch = f.max(1.0);
    let support = 3.0 * stretch;
    let center = (i as f64 + 0.5) * f - 0.5;
    let lo = ((center - support).ceil() as isize).max(0) as usize;
    let hi = ((center + support).floor() as isize).min(src as isize - 1);
    if hi < lo as isize {
        let j = center.round().clamp(0.0, src as f64 - 1.0) as usize;
        return (j, vec![1.0]);
    }
    let hi = hi as usize;
    let mut ws = Vec::with_capacity(hi - lo + 1);
    let mut sum = 0.0;
    for j in lo..=hi {
        let w = lanczos3((j as f64 - center) / stretch);
        ws.push(w as f32);
        sum += w;
    }
    if sum.abs() < 1e-6 {
        let j = center.round().clamp(0.0, src as f64 - 1.0) as usize;
        return (j, vec![1.0]);
    }
    let inv = (1.0 / sum) as f32;
    for w in &mut ws {
        *w *= inv;
    }
    (lo, ws)
}

fn lanczos3(x: f64) -> f64 {
    if x == 0.0 {
        return 1.0;
    }
    let ax = x.abs();
    if ax >= 3.0 {
        return 0.0;
    }
    let px = std::f64::consts::PI * x;
    
    (px.sin() / px) * ((px / 3.0).sin() / (px / 3.0))
}

/// A channel sample, 8-bit or 16-bit: what the resampler and the retouch
/// tools read and write, so one implementation serves the stored 8-bit frame
/// and the 16-bit RAW develop.
pub trait Sample: Copy {
    fn to_f32(self) -> f32;
    fn from_f32(v: f32) -> Self;
    /// The nearest code to `v`, clamped to the type's range.
    fn nearest(v: f64) -> Self;
    fn to_u32(self) -> u32;
    fn from_u32(v: u32) -> Self;
}

impl Sample for u8 {
    #[inline]
    fn to_f32(self) -> f32 {
        self as f32
    }
    #[inline]
    fn from_f32(v: f32) -> Self {
        (v + 0.5).clamp(0.0, 255.0) as u8
    }
    #[inline]
    fn nearest(v: f64) -> Self {
        v.clamp(0.0, 255.0).round() as u8
    }
    #[inline]
    fn to_u32(self) -> u32 {
        self as u32
    }
    #[inline]
    fn from_u32(v: u32) -> Self {
        v as u8
    }
}

impl Sample for u16 {
    #[inline]
    fn to_f32(self) -> f32 {
        self as f32
    }
    #[inline]
    fn from_f32(v: f32) -> Self {
        (v + 0.5).clamp(0.0, 65535.0) as u16
    }
    #[inline]
    fn nearest(v: f64) -> Self {
        v.clamp(0.0, 65535.0).round() as u16
    }
    #[inline]
    fn to_u32(self) -> u32 {
        self as u32
    }
    #[inline]
    fn from_u32(v: u32) -> Self {
        v as u16
    }
}

/// Resample RGBA8 pixels from `sw`×`sh` to `dw`×`dh`.
pub fn resample(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
    resample_impl::<u8, false>(src, sw, sh, dw, dh)
}

/// Resample RGBA8 pixels whose alpha varies (an image layer): each colour is
/// weighted by its alpha, so a transparent pixel lends nothing to an edge.
/// Opaque pixels resample as [`resample`] does, within a code.
pub fn resample_alpha(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
    resample_impl::<u8, true>(src, sw, sh, dw, dh)
}

/// Resample a 16-bit RGBA frame (the neutral RAW develop) between sizes.
pub fn resample_wide(src: &[u16], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u16> {
    resample_impl::<u16, false>(src, sw, sh, dw, dh)
}

/// `PREMUL` (8-bit only) weights colours by alpha and divides it back out.
fn resample_impl<T: Sample, const PREMUL: bool>(
    src: &[T],
    sw: usize,
    sh: usize,
    dw: usize,
    dh: usize,
) -> Vec<T> {
    assert_eq!(src.len(), sw * sh * 4, "resample: source size mismatch");
    assert!(dw > 0 && dh > 0, "resample: zero-sized target");
    if (sw, sh) == (dw, dh) {
        return src.to_vec();
    }
    let ax = Axis::new(sw, dw);
    let ay = Axis::new(sh, dh);
    let mut out = vec![T::from_f32(0.0); dw * dh * 4];
    let strip = STRIP_ROWS.min(dh);
    let mut tmp: Vec<f32> = Vec::new();
    let mut y0 = 0;
    while y0 < dh {
        let y1 = (y0 + strip).min(dh);
        let sy0 = ay.starts[y0];
        let sy1 = ay.starts[y1 - 1] + ay.lens[y1 - 1] as usize;
        let rows = sy1 - sy0;
        tmp.clear();
        tmp.resize(dw * rows * 4, 0.0);
        for sy in sy0..sy1 {
            let src_row = &src[sy * sw * 4..(sy + 1) * sw * 4];
            let dst_row = &mut tmp[(sy - sy0) * dw * 4..(sy - sy0 + 1) * dw * 4];
            for dx in 0..dw {
                let start = ax.starts[dx];
                let len = ax.lens[dx] as usize;
                let wgt = &ax.weights[ax.offs[dx]..ax.offs[dx] + len];
                let (mut r, mut g, mut b, mut a) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
                for (k, &w) in wgt.iter().enumerate() {
                    let p = (start + k) * 4;
                    let alpha = src_row[p + 3].to_f32();
                    let wc = if PREMUL { w * alpha * (1.0 / 255.0) } else { w };
                    r += src_row[p].to_f32() * wc;
                    g += src_row[p + 1].to_f32() * wc;
                    b += src_row[p + 2].to_f32() * wc;
                    a += alpha * w;
                }
                let o = dx * 4;
                dst_row[o] = r;
                dst_row[o + 1] = g;
                dst_row[o + 2] = b;
                dst_row[o + 3] = a;
            }
        }
        for dy in y0..y1 {
            let start = ay.starts[dy] - sy0;
            let len = ay.lens[dy] as usize;
            let wgt = &ay.weights[ay.offs[dy]..ay.offs[dy] + len];
            let dst_row = &mut out[dy * dw * 4..(dy + 1) * dw * 4];
            for dx in 0..dw {
                let (mut r, mut g, mut b, mut a) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
                for (k, &w) in wgt.iter().enumerate() {
                    let p = ((start + k) * dw + dx) * 4;
                    r += tmp[p] * w;
                    g += tmp[p + 1] * w;
                    b += tmp[p + 2] * w;
                    a += tmp[p + 3] * w;
                }
                if PREMUL {
                    let k = if a > 0.0 { 255.0 / a } else { 0.0 };
                    (r, g, b) = (r * k, g * k, b * k);
                }
                let o = dx * 4;
                dst_row[o] = T::from_f32(r);
                dst_row[o + 1] = T::from_f32(g);
                dst_row[o + 2] = T::from_f32(b);
                dst_row[o + 3] = T::from_f32(a);
            }
        }
        y0 = y1;
    }
    out
}

/// Downscale so the long edge fits `long_edge`; a no-op (copy) when it
/// already does. Used for display proxies and destructive-op previews.
pub fn fit_long_edge(src: &[u8], w: usize, h: usize, long_edge: u32) -> (Vec<u8>, usize, usize) {
    let le = w.max(h) as u32;
    if le <= long_edge {
        return (src.to_vec(), w, h);
    }
    let scale = long_edge as f64 / le as f64;
    let tw = ((w as f64 * scale).round() as usize).max(1);
    let th = ((h as f64 * scale).round() as usize).max(1);
    (resample(src, w, h, tw, th), tw, th)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(w: usize, h: usize, v: [u8; 4]) -> Vec<u8> {
        v.iter().copied().cycle().take(w * h * 4).collect()
    }

    #[test]
    fn identity_returns_a_copy() {
        let px = solid(7, 5, [10, 20, 30, 255]);
        assert_eq!(resample(&px, 7, 5, 7, 5), px);
    }

    #[test]
    fn area_average_kills_one_pixel_stripes() {
        // Alternating 0/255 columns downscaled 4× must average to one flat
        // tone: any residual column-to-column swing is aliasing.
        let (w, h) = (400usize, 4usize);
        let mut px = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let v = if x % 2 == 0 { 0 } else { 255 };
                let i = (y * w + x) * 4;
                px[i] = v;
                px[i + 1] = v;
                px[i + 2] = v;
                px[i + 3] = 255;
            }
        }
        let out = resample(&px, w, h, 100, 1);
        let values: Vec<u8> = (0..100).map(|x| out[x * 4]).collect();
        let min = *values.iter().min().unwrap();
        let max = *values.iter().max().unwrap();
        assert!(
            max - min <= 1,
            "stripes aliased after 4× box downscale: {min}..={max}"
        );
        assert!((127..=128).contains(&values[0]), "mean {} not 50% grey", values[0]);
    }

    #[test]
    fn uniform_tone_survives_fractional_downscale() {
        // 1.25× is below the area-filter threshold, so this exercises the
        // Lanczos weight normalisation at the frame edges.
        let px = solid(100, 80, [200, 100, 50, 255]);
        let out = resample(&px, 100, 80, 80, 64);
        for i in 0..out.len() / 4 {
            assert!((out[i * 4] as i16 - 200).abs() <= 1);
            assert!((out[i * 4 + 1] as i16 - 100).abs() <= 1);
            assert!((out[i * 4 + 2] as i16 - 50).abs() <= 1);
            assert_eq!(out[i * 4 + 3], 255);
        }
    }

    #[test]
    fn gradient_stays_monotonic() {
        let (w, h) = (64usize, 8usize);
        let mut px = vec![255u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let v = (x * 255 / (w - 1)) as u8;
                let i = (y * w + x) * 4;
                px[i] = v;
                px[i + 1] = v;
                px[i + 2] = v;
            }
        }
        let out = resample(&px, w, h, 16, 8);
        for x in 1..16 {
            assert!(out[x * 4] >= out[(x - 1) * 4], "gradient reversed at {x}");
        }
        // 4× box cells average four gradient steps, so the ends sit a few
        // levels in from the source extremes.
        assert!(out[0] <= 8);
        assert!(out[15 * 4] >= 247);
    }

    #[test]
    fn wide_resample_narrows_to_the_u8_result() {
        let (w, h) = (64usize, 32usize);
        let mut px = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                let v = ((x * 7 + y * 3) % 256) as u8;
                px[i] = v;
                px[i + 1] = v / 2;
                px[i + 2] = 255 - v;
                px[i + 3] = 255;
            }
        }
        let wide: Vec<u16> = px.iter().map(|&v| v as u16 * 257).collect();
        let narrow = resample(&px, w, h, 23, 11);
        let sixteen = resample_wide(&wide, w, h, 23, 11);
        for (a, b) in narrow.iter().zip(sixteen.iter()) {
            assert!(
                (*b as i32 - *a as i32 * 257).abs() <= 258,
                "wide {b} vs u8 {a} scaled"
            );
        }
    }

    #[test]
    fn fit_long_edge_never_upscales() {
        let px = solid(40, 20, [1, 2, 3, 255]);
        let (out, w, h) = fit_long_edge(&px, 40, 20, 1024);
        assert_eq!((w, h), (40, 20));
        assert_eq!(out, px);

        let (out, w, h) = fit_long_edge(&px, 40, 20, 10);
        assert_eq!(w, 10);
        assert_eq!(h, 5);
        assert_eq!(out.len(), 10 * 5 * 4);
    }

    fn noise(w: usize, h: usize, alpha: impl Fn(usize, usize) -> u8) -> Vec<u8> {
        let mut seed = 0x2545_f491u32;
        let mut out = Vec::with_capacity(w * h * 4);
        for y in 0..h {
            for x in 0..w {
                for _ in 0..3 {
                    seed ^= seed << 13;
                    seed ^= seed >> 17;
                    seed ^= seed << 5;
                    out.push((seed >> 24) as u8);
                }
                out.push(alpha(x, y));
            }
        }
        out
    }

    #[test]
    fn alpha_resample_of_an_opaque_layer_matches_the_frame_resample() {
        let px = noise(301, 203, |_, _| 255);
        for (dw, dh) in [(75, 51), (150, 101), (260, 180)] {
            let a = resample(&px, 301, 203, dw, dh);
            let b = resample_alpha(&px, 301, 203, dw, dh);
            let worst = a.iter().zip(&b).map(|(x, y)| x.abs_diff(*y)).max().unwrap();
            assert!(worst <= 1, "{dw}x{dh}: off by {worst}");
        }
    }

    #[test]
    fn transparent_pixels_lend_no_colour_to_an_edge() {
        // A red square on transparent black. A straight resample darkens the
        // square's edge towards the black; the alpha-weighted one keeps it red.
        let (w, h) = (64, 64);
        let mut px = vec![0u8; w * h * 4];
        for y in 16..48 {
            for x in 16..48 {
                px[(y * w + x) * 4..(y * w + x) * 4 + 4].copy_from_slice(&[220, 40, 30, 255]);
            }
        }
        let straight = resample(&px, w, h, 19, 19);
        let weighted = resample_alpha(&px, w, h, 19, 19);
        let mut edge_seen = false;
        for (s, a) in straight.chunks_exact(4).zip(weighted.chunks_exact(4)) {
            assert_eq!(s[3], a[3], "alpha must not depend on the mode");
            if a[3] == 0 {
                assert_eq!(&a[..3], &[0, 0, 0]);
            } else if a[3] > 8 {
                assert!(a[0].abs_diff(220) <= 2 && a[1].abs_diff(40) <= 2 && a[2].abs_diff(30) <= 2, "{a:?}");
                if a[3] < 250 {
                    edge_seen = true;
                    assert!(s[0] < 200, "the straight resample should darken a partial edge: {s:?}");
                }
            }
        }
        assert!(edge_seen, "the test needs partially covered edge pixels");
    }
}
