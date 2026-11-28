import { test, expect, Page } from '@playwright/test';
import * as fs from 'fs';
import {
  openApp, importFiles, thumbs, canvas, canvasSize, clickTab, setRange, setBrushFrac,
  trackErrors, recordMetrics, imageDims, rawFixtures, perfMarks, RING,
} from './helpers';

// Issue #42: a Heal/Clone on a RAW is recorded in the recipe (mode, radius,
// original-image path, clone source, seed) and replayed by the worker after
// develop, so the item stays a RAW across a reload and the stroke rides later
// edits (exposure) and the export. The old behaviour baked the stroke into an
// 8-bit raster (gen > 0), which dropped RAW develop on reload.
const RAWS = rawFixtures();
const MiB = 1048576;

/** Sensor develop has landed: canvas past the camera-JPEG tier, the develop
 *  mark recorded, and the interim "Developing RAW…" badge gone. */
async function waitDeveloped(page: Page) {
  await expect.poll(async () => (await canvasSize(page)).w, { timeout: 60_000 }).toBeGreaterThan(1200);
  await expect.poll(async () => (await canvasSize(page)).w, { timeout: 60_000 }).toBeGreaterThan(2000);
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          ((window as any).__pes?.perf?.() || []).some(
            (e: any) => e.name === 'proxy.raw_develop' || e.name === 'pool.develop',
          ),
        ),
      { timeout: 60_000 },
    )
    .toBe(true);
  await expect(page.locator('.developing-badge')).toHaveCount(0, { timeout: 30_000 });
  // Let any hi render that the develop triggered settle.
  await page.waitForTimeout(1000);
}

/**
 * Luma of the normalized box at (x, y) ± half, resampled to an n×n grid so a
 * comparison survives the canvas changing resolution between renders (the
 * proxy tier and the device-pixel hi tier differ).
 */
async function boxLuma(page: Page, x: number, y: number, half: number, n = 40): Promise<number[]> {
  return page.evaluate(
    ({ x, y, half, n }) => {
      const c = document.querySelector('.canvas-wrap canvas') as HTMLCanvasElement | null;
      if (!c || !c.width || !c.height) return new Array(n * n).fill(0);
      const ctx = c.getContext('2d')!;
      const x0 = Math.max(0, Math.floor((x - half) * c.width));
      const y0 = Math.max(0, Math.floor((y - half) * c.height));
      const w = Math.max(1, Math.min(c.width - x0, Math.round(half * 2 * c.width)));
      const h = Math.max(1, Math.min(c.height - y0, Math.round(half * 2 * c.height)));
      const img = ctx.getImageData(x0, y0, w, h);
      const mid = document.createElement('canvas');
      mid.width = w;
      mid.height = h;
      mid.getContext('2d')!.putImageData(img, 0, 0);
      const out = document.createElement('canvas');
      out.width = n;
      out.height = n;
      const octx = out.getContext('2d')!;
      octx.drawImage(mid, 0, 0, w, h, 0, 0, n, n);
      const d = octx.getImageData(0, 0, n, n).data;
      const v: number[] = [];
      for (let i = 0; i < d.length; i += 4) {
        v.push(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
      }
      return v;
    },
    { x, y, half, n },
  );
}

const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;
const std = (v: number[]) => {
  const m = mean(v);
  return Math.sqrt(v.reduce((s, x) => s + (x - m) * (x - m), 0) / v.length);
};
const mad = (a: number[], b: number[]) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
};

/**
 * PSNR (RGB) between the preview canvas and the export inside one normalized
 * box, with both surfaces drawn down to 1024 px wide first. The two renders
 * come from different source buffers (proxy vs sensor), so equality has to be
 * judged at a common resolution.
 */
async function exportBoxPsnr(
  page: Page,
  bytes: Buffer,
  mime: string,
  at: { x: number; y: number },
  half: number,
): Promise<number> {
  return page.evaluate(
    async ({ b64, mime, at, half }) => {
      const c = document.querySelector('.canvas-wrap canvas') as HTMLCanvasElement | null;
      if (!c || !c.width || !c.height) return -1;
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([u8], { type: mime }));
      const at1024 = (src: CanvasImageSource, sw: number, sh: number) => {
        const w = 1024;
        const h = Math.max(1, Math.round(sh * (w / sw)));
        const o = document.createElement('canvas');
        o.width = w;
        o.height = h;
        const ctx = o.getContext('2d')!;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(src, 0, 0, w, h);
        return { ctx, w, h };
      };
      const a = at1024(c, c.width, c.height);
      const b = at1024(bmp, bmp.width, bmp.height);
      bmp.close();
      const x0 = Math.max(0, Math.floor((at.x - half) * a.w));
      const y0 = Math.max(0, Math.floor((at.y - half) * a.h));
      const bw = Math.max(1, Math.min(a.w - x0, Math.round(half * 2 * a.w)));
      const bh = Math.max(1, Math.min(a.h - y0, Math.round(half * 2 * a.h)));
      const da = a.ctx.getImageData(x0, y0, bw, bh).data;
      const db = b.ctx.getImageData(x0, y0, bw, bh).data;
      let mse = 0;
      let n = 0;
      for (let i = 0; i < da.length; i += 4) {
        for (let k = 0; k < 3; k++) {
          const d = da[i + k] - db[i + k];
          mse += d * d;
          n++;
        }
      }
      mse /= n;
      return mse > 0 ? 10 * Math.log10((255 * 255) / mse) : 99;
    },
    { b64: bytes.toString('base64'), mime, at, half },
  );
}

type Box = { x: number; y: number; m: number; sd: number };

/** Grid of 3%-wide boxes over the middle of the canvas, with mean luma + std. */
async function gridBoxes(page: Page): Promise<Box[] | null> {
  return page.evaluate(() => {
    const c = document.querySelector('.canvas-wrap canvas') as HTMLCanvasElement | null;
    if (!c || !c.width || !c.height) return null;
    const ctx = c.getContext('2d')!;
    const W = c.width;
    const H = c.height;
    const bw = Math.max(8, Math.floor(W * 0.03));
    const bh = Math.max(8, Math.floor(H * 0.03));
    const out: { x: number; y: number; m: number; sd: number }[] = [];
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 7; gx++) {
        const nx = 0.12 + gx * (0.76 / 6);
        const ny = 0.12 + gy * (0.76 / 6);
        const x0 = Math.min(W - bw, Math.max(0, Math.round(nx * W - bw / 2)));
        const y0 = Math.min(H - bh, Math.max(0, Math.round(ny * H - bh / 2)));
        const d = ctx.getImageData(x0, y0, bw, bh).data;
        let s = 0;
        let s2 = 0;
        for (let i = 0; i < d.length; i += 4) {
          const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          s += y;
          s2 += y * y;
        }
        const cnt = d.length / 4;
        const m = s / cnt;
        out.push({ x: nx, y: ny, m, sd: Math.sqrt(Math.max(0, s2 / cnt - m * m)) });
      }
    }
    return out;
  });
}

const dist = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y);

/** Textured box to heal, plus a mid-tone untouched control box far from it. */
async function pickHealAndControl(page: Page) {
  const boxes = await gridBoxes(page);
  if (!boxes) return null;
  const heal = boxes.reduce((a, b) => (b.sd > a.sd ? b : a));
  const med = [...boxes].sort((a, b) => a.m - b.m)[Math.floor(boxes.length / 2)].m;
  let control: Box | null = null;
  for (const b of boxes) {
    if (dist(b, heal) < 0.24) continue;
    if (!control || Math.abs(b.m - med) < Math.abs(control.m - med)) control = b;
  }
  return { heal, control: control ?? heal, median: med };
}

/** Highest-contrast pair at least 0.3 apart: clone the brighter box onto the
 *  darker one. Real fixtures run dark (DSC05290 tops out near delta 18), so the
 *  picker maximises the measurable difference instead of assuming a mid-tone. */
async function pickCloneBoxes(page: Page) {
  const boxes = await gridBoxes(page);
  if (!boxes) return null;
  let src: Box | null = null;
  let dest: Box | null = null;
  let best = 0;
  for (const a of boxes) {
    for (const b of boxes) {
      if (dist(a, b) < 0.3) continue;
      const d = Math.abs(a.m - b.m);
      if (d > best) {
        best = d;
        if (a.m >= b.m) {
          src = a;
          dest = b;
        } else {
          src = b;
          dest = a;
        }
      }
    }
  }
  return src && dest ? { src, dest } : null;
}

async function clickNorm(page: Page, x: number, y: number) {
  const b = await canvas(page).boundingBox();
  await canvas(page).click({ position: { x: b!.width * x, y: b!.height * y } });
}

type SessionRec = {
  raw: boolean;
  raster: boolean;
  hs: any[] | null;
};

/** First item record: raw/raster flags and the parsed `hs` stroke list. */
async function itemRecord(page: Page): Promise<SessionRec | null> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((res, rej) => {
      const req = indexedDB.open('pes-session');
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    try {
      const vals = await new Promise<any[]>((res) => {
        const rq = db.transaction('items', 'readonly').objectStore('items').getAll();
        rq.onsuccess = () => res(rq.result ?? []);
        rq.onerror = () => res([]);
      });
      vals.sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0));
      const rec = vals[0];
      if (!rec) return null;
      let recipe: any = null;
      try {
        recipe = rec.recipe ? JSON.parse(rec.recipe) : null;
      } catch {}
      return {
        raw: rec.raw === true,
        raster: rec.raster === true,
        hs: Array.isArray(recipe?.hs) ? recipe.hs : null,
      };
    } finally {
      db.close();
    }
  });
}

type BoxPair = { src: number[]; dest: number[] };

/** Sample two normalized boxes out of an encoded image (export bytes). */
async function imageBoxPair(
  page: Page,
  bytes: Buffer,
  mime: string,
  srcAt: { x: number; y: number },
  destAt: { x: number; y: number },
  half: number,
  n = 40,
): Promise<BoxPair> {
  return page.evaluate(
    async ({ b64, mime, srcAt, destAt, half, n }) => {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([u8], { type: mime }));
      const full = document.createElement('canvas');
      full.width = bmp.width;
      full.height = bmp.height;
      full.getContext('2d')!.drawImage(bmp, 0, 0);
      const ctx = full.getContext('2d')!;
      const sample = (p: { x: number; y: number }) => {
        const x0 = Math.max(0, Math.floor((p.x - half) * full.width));
        const y0 = Math.max(0, Math.floor((p.y - half) * full.height));
        const w = Math.max(1, Math.min(full.width - x0, Math.round(half * 2 * full.width)));
        const h = Math.max(1, Math.min(full.height - y0, Math.round(half * 2 * full.height)));
        const img = ctx.getImageData(x0, y0, w, h);
        const mid = document.createElement('canvas');
        mid.width = w;
        mid.height = h;
        mid.getContext('2d')!.putImageData(img, 0, 0);
        const o = document.createElement('canvas');
        o.width = n;
        o.height = n;
        const octx = o.getContext('2d')!;
        octx.drawImage(mid, 0, 0, w, h, 0, 0, n, n);
        const d = octx.getImageData(0, 0, n, n).data;
        const v: number[] = [];
        for (let i = 0; i < d.length; i += 4) v.push(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
        return v;
      };
      const out = { src: sample(srcAt), dest: sample(destAt) };
      bmp.close();
      return out;
    },
    { b64: bytes.toString('base64'), mime, srcAt, destAt, half, n },
  );
}

/** PSNR between the visible canvas and the export drawn down to its size. */
async function psnrCanvasVsExport(page: Page, bytes: Buffer, mime: string): Promise<number> {
  return page.evaluate(
    async ({ b64, mime }) => {
      const c = document.querySelector('.canvas-wrap canvas') as HTMLCanvasElement | null;
      if (!c || !c.width || !c.height) return -1;
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([u8], { type: mime }));
      const exp = document.createElement('canvas');
      exp.width = c.width;
      exp.height = c.height;
      exp.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
      const a = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
      const b = exp.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
      let mse = 0;
      let n = 0;
      for (let i = 0; i < a.length; i += 4) {
        for (let k = 0; k < 3; k++) {
          const d = a[i + k] - b[i + k];
          mse += d * d;
          n++;
        }
      }
      bmp.close();
      mse /= n;
      return mse > 0 ? 10 * Math.log10((255 * 255) / mse) : 99;
    },
    { b64: bytes.toString('base64'), mime },
  );
}

/** Mean R, G, B of the normalized box at (x, y) ± half, once two reads a
 *  moment apart agree: the render behind an edit has landed. */
async function settledPatch(page: Page, x: number, y: number, half = 0.04): Promise<number[]> {
  const read = () =>
    canvas(page).evaluate(
      (c: HTMLCanvasElement, [x, y, half]) => {
        const x0 = Math.round(c.width * (x - half));
        const y0 = Math.round(c.height * (y - half));
        const w = Math.max(1, Math.round(c.width * half * 2));
        const h = Math.max(1, Math.round(c.height * half * 2));
        const d = c.getContext('2d')!.getImageData(x0, y0, w, h).data;
        const sum = [0, 0, 0];
        for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += d[i + k];
        return sum.map((v) => v / (d.length / 4));
      },
      [x, y, half],
    );
  let prev = await read();
  let same = 0;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(500);
    const cur = await read();
    same = cur.every((v, i) => Math.abs(v - prev[i]) < 0.05) ? same + 1 : 0;
    prev = cur;
    if (same >= 3) return cur;
  }
  throw new Error('canvas patch never settled');
}

const rgbGap = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

/**
 * Spots clear of every edit in these tests, for "Highlights still acts on the
 * photo". Highlights barely moves a dark area: the CI camera RAW (#71) has
 * shaded foliage at (0.12, 0.12), where it moves 0.6 levels with no edit at
 * all. So the check takes the most any of these spots moved.
 */
const LIVE: [number, number][] = [[0.12, 0.12], [0.12, 0.5], [0.3, 0.3]];
const liveGap = (a: number[][], b: number[][]) => Math.max(...a.map((p, i) => rgbGap(p, b[i])));
const livePatches = async (page: Page) => {
  const out: number[][] = [];
  for (const p of LIVE) out.push(await settledPatch(page, ...p));
  return out;
};

/** Drag a rectangle selection over the photo, in fractions of the canvas. */
async function rectSelect(page: Page, x0: number, y0: number, x1: number, y1: number) {
  await clickTab(page, 'Select');
  await page.locator('.select-tab .chip', { hasText: /^Rect$/ }).click();
  const b = (await canvas(page).boundingBox())!;
  await page.mouse.move(b.x + b.width * x0, b.y + b.height * y0);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * (x0 + x1) / 2, b.y + b.height * (y0 + y1) / 2, { steps: 5 });
  await page.mouse.move(b.x + b.width * x1, b.y + b.height * y1, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(150);
}

async function exportPng(page: Page): Promise<Buffer> {
  await clickTab(page, 'Export');
  await page.locator('label', { hasText: 'Format' }).locator('select').selectOption('png');
  const [dl] = await Promise.all([
    page.waitForEvent('download', { timeout: 180_000 }),
    page.locator('button.btn.primary', { hasText: 'Download this' }).click(),
  ]);
  return fs.readFileSync((await dl.path())!);
}

/** Mean R, G, B and alpha of an exported PNG around a normalized point.
 *  Colour is read un-premultiplied, so it means something only where the
 *  patch is opaque. */
const pngPatch = (page: Page, png: Buffer, x: number, y: number): Promise<number[]> =>
  page.evaluate(
    async ({ b64, x, y }) => {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([u8], { type: 'image/png' }));
      const c = document.createElement('canvas');
      c.width = 600;
      c.height = Math.round((600 * bmp.height) / bmp.width);
      const g = c.getContext('2d')!;
      g.imageSmoothingQuality = 'high';
      g.drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close();
      const d = g.getImageData(Math.round(c.width * x) - 12, Math.round(c.height * y) - 12, 24, 24).data;
      const sum = [0, 0, 0, 0];
      for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 4; k++) sum[k] += d[i + k];
      return sum.map((v) => v / (d.length / 4));
    },
    { b64: png.toString('base64'), x, y },
  );

type Box4 = [number, number, number, number];

/** Decode `png` in the page and keep the RGBA of some boxes of it, each
 *  [x, y, w, h] in pixels, under their keys. Returns the image's size. */
const keepRegions = (page: Page, png: Buffer, boxes: Record<string, Box4>): Promise<[number, number]> =>
  page.evaluate(
    async ({ b64, boxes }) => {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([u8], { type: 'image/png' }));
      const store = ((window as any).__regions ??= {});
      for (const [key, [x, y, w, h]] of Object.entries(boxes)) {
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true })!;
        g.drawImage(bmp, x, y, w, h, 0, 0, w, h);
        store[key] = { d: g.getImageData(0, 0, w, h).data, w, h };
      }
      const size: [number, number] = [bmp.width, bmp.height];
      bmp.close();
      return size;
    },
    { b64: png.toString('base64'), boxes },
  );

/** How two kept regions differ: the share of pixels that are not identical,
 *  and the mean over pixels of the largest channel difference. `turned`: `b`
 *  is `a` after a clockwise quarter turn. */
const regionDiff = (page: Page, a: string, b: string, turned = false): Promise<{ changed: number; mean: number }> =>
  page.evaluate(
    ({ a, b, turned }) => {
      const A = (window as any).__regions[a];
      const B = (window as any).__regions[b];
      let changed = 0;
      let sum = 0;
      for (let y = 0; y < A.h; y++) {
        for (let x = 0; x < A.w; x++) {
          const i = (y * A.w + x) * 4;
          const j = turned ? (x * B.w + (A.h - 1 - y)) * 4 : i;
          let d = 0;
          for (let k = 0; k < 4; k++) d = Math.max(d, Math.abs(A.d[i + k] - B.d[j + k]));
          if (d) changed++;
          sum += d;
        }
      }
      return { changed: changed / (A.w * A.h), mean: sum / (A.w * A.h) };
    },
    { a, b, turned },
  );

/** Share of a kept region's pixels that are orange: the ring of ring.jpg. */
const orangeShare = (page: Page, key: string): Promise<number> =>
  page.evaluate((key) => {
    const R = (window as any).__regions[key];
    let n = 0;
    for (let i = 0; i < R.d.length; i += 4) if (R.d[i] > R.d[i + 2] + 40) n++;
    return n / (R.w * R.h);
  }, key);

// The fill is the same search for every photo; a RAW records it (#69) and
// any other photo has it written into its pixels. This is the written one.
test('Content fill on a JPEG removes what is selected and leaves the rest', async ({ page }) => {
  test.setTimeout(240_000);
  const errors = trackErrors(page);
  await openApp(page);
  await importFiles(page, [RING]);
  await expect.poll(async () => (await canvasSize(page)).w, { timeout: 60_000 }).toBeGreaterThan(1200);
  await page.waitForTimeout(800);
  const whole = await exportPng(page);
  const { w: W, h: H } = await imageDims(page, whole, 'image/png');
  const px = (x0: number, y0: number, x1: number, y1: number): Box4 => [
    Math.round(W * x0),
    Math.round(H * y0),
    Math.round(W * (x1 - x0)),
    Math.round(H * (y1 - y0)),
  ];
  const ring = px(0.3, 0.2, 0.7, 0.8);
  const corner = px(0.02, 0.02, 0.2, 0.12);
  await keepRegions(page, whole, { ring0: ring, corner0: corner });
  expect(await orangeShare(page, 'ring0'), 'the fixture has no ring').toBeGreaterThan(0.3);

  await rectSelect(page, 0.26, 0.15, 0.74, 0.85);
  await page.locator('.select-row button', { hasText: /^Content fill$/ }).click();
  await expect
    .poll(async () => Object.keys(await perfMarks(page, /^worker\.fill_selection$/)).length, { timeout: 120_000 })
    .toBeGreaterThan(0);
  await page.waitForTimeout(1500);
  const filled = await exportPng(page);
  await keepRegions(page, filled, { ring1: ring, corner1: corner });
  expect(await orangeShare(page, 'ring1'), 'the ring is still there after the fill').toBeLessThan(0.002);
  expect((await regionDiff(page, 'corner0', 'corner1')).changed, 'the fill changed pixels outside the selection').toBe(0);
  expect(errors, errors.join('\n')).toEqual([]);
});

test.describe('RAW retouch (#42): non-destructive Heal/Clone', () => {
  test.skip(RAWS.length === 0, 'no RAW fixture in dl-raw; run gen_dng.py to create one');

  for (const RAW of RAWS) {
    const name = RAW.split('/').pop()!;

    test(`RAW ${name} keeps a healed area and RAW develop after reload`, async ({ page }, testInfo) => {
      test.setTimeout(300_000);
      const errors = trackErrors(page);

      await openApp(page);
      await importFiles(page, [RAW]);
      await waitDeveloped(page);

      await clickTab(page, 'Heal');
      await page.locator('.heal-panel .chip', { hasText: /^Smooth fill$/ }).click();
      await setBrushFrac(page, /^Brush size:/, 0.06);
      await page.waitForTimeout(300);

      const pick = await pickHealAndControl(page);
      expect(pick, 'canvas had no pixels to sample').not.toBeNull();
      const { heal, control } = pick!;
      const half = 0.02;
      const pre = await boxLuma(page, heal.x, heal.y, half);
      const preSd = std(pre);
      const preControl = await boxLuma(page, control.x, control.y, half);
      expect(preSd, 'picked heal spot has no texture to flatten').toBeGreaterThan(4);

      await clickNorm(page, heal.x, heal.y);
      await expect
        .poll(async () => std(await boxLuma(page, heal.x, heal.y, half)) / preSd, { timeout: 120_000 })
        .toBeLessThan(0.8);
      await page.waitForTimeout(400);
      const post = await boxLuma(page, heal.x, heal.y, half);
      const postMad = mad(pre, post);

      // The session record must stay a RAW whose recipe carries the stroke.
      await expect
        .poll(async () => (await itemRecord(page))?.hs?.length ?? 0, { timeout: 30_000 })
        .toBeGreaterThan(0);
      const rec = await itemRecord(page);
      expect(rec?.raw, 'raw flag dropped after a heal').toBe(true);
      expect(rec?.raster, 'heal was baked into a raster').toBe(false);
      const hs = rec!.hs!;
      expect(hs[0].m, 'mode').toBe(1); // Smooth fill
      expect(Math.abs(hs[0].r - 0.06)).toBeLessThan(0.001);
      expect(Math.abs(hs[0].p[0][0] - heal.x)).toBeLessThan(0.02);
      expect(Math.abs(hs[0].p[0][1] - heal.y)).toBeLessThan(0.02);

      // Reload: the RAW develop panel returns and the stroke replays. The
      // discriminator is texture, not colour — the restored proxy may differ
      // from the developed frame until the hi render lands, but a lost stroke
      // would bring the original texture back.
      await page.reload();
      await expect(thumbs(page)).toHaveCount(1, { timeout: 120_000 });
      await expect(page.locator('.overlay')).toHaveCount(0, { timeout: 120_000 });
      await expect
        .poll(async () => std(await boxLuma(page, heal.x, heal.y, half)) / preSd, {
          timeout: 120_000,
          intervals: [500],
        })
        .toBeLessThan(0.85);
      await page.waitForTimeout(500);
      const reload = await boxLuma(page, heal.x, heal.y, half);
      const reloadMad = mad(pre, reload);

      await clickTab(page, 'RAW');
      await expect(page.locator('.raw-panel .panel-title', { hasText: 'RAW develop' })).toBeVisible();

      // A later RAW edit still applies on top of the recorded stroke, and the
      // heal stays smooth at the new exposure.
      const controlBefore = mean(await boxLuma(page, control.x, control.y, half));
      await page.locator('label.slider', { hasText: /^Exposure/ }).locator('input').evaluate((el: HTMLInputElement) => {
        el.value = '1'; el.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await expect
        .poll(async () => mean(await boxLuma(page, control.x, control.y, half)) - controlBefore, {
          timeout: 60_000,
          intervals: [500],
        })
        .toBeGreaterThan(5);
      await expect
        .poll(async () => std(await boxLuma(page, heal.x, heal.y, half)) / preSd, { timeout: 60_000 })
        .toBeLessThan(0.85);
      const exposedSd = std(await boxLuma(page, heal.x, heal.y, half));

      recordMetrics(testInfo, {
        raw_fixture: name,
        heal_pre_sd: Math.round(preSd * 10) / 10,
        heal_post_sd: Math.round(std(post) * 10) / 10,
        heal_post_mad: Math.round(postMad * 10) / 10,
        heal_reload_sd: Math.round(std(reload) * 10) / 10,
        heal_reload_mad: Math.round(reloadMad * 10) / 10,
        heal_exposed_sd: Math.round(exposedSd * 10) / 10,
        heal_control_mean_delta: Math.round((mean(await boxLuma(page, control.x, control.y, half)) - controlBefore) * 10) / 10,
        heal_record_raw: rec!.raw,
        heal_record_raster: rec!.raster,
      });

      expect(errors, errors.join('\n')).toEqual([]);
    });

    // Issue #69: a stroke used to move the whole RAW onto the 8-bit develop
    // path, where the highlights are already clipped. One Heal stroke in a
    // corner brightened the rest of the frame by up to 60 levels, and the
    // Highlights slider did nothing afterwards. Strokes now replay on the
    // 16-bit develop, so a stroke changes the pixels under it and no others.
    test(`RAW ${name} keeps its develop when a stroke is added`, async ({ page }, testInfo) => {
      test.setTimeout(300_000);
      const errors = trackErrors(page);

      await openApp(page);
      await importFiles(page, [RAW]);
      await waitDeveloped(page);

      await clickTab(page, 'RAW');
      await setRange(page, /^Exposure/, 0.7);
      await setRange(page, /^Highlights/, 60);
      // Far from the stroke, which goes in the bottom-right corner.
      const far: [number, number] = [0.12, 0.12];
      const before = await settledPatch(page, ...far);

      await clickTab(page, 'Heal');
      await page.locator('.heal-panel .chip', { hasText: /^Smooth fill$/ }).click();
      await setBrushFrac(page, /^Brush size:/, 0.03);
      const box = (await canvas(page).boundingBox())!;
      await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.9);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.92, box.y + box.height * 0.92, { steps: 4 });
      await page.mouse.up();
      // The stroke is in the recipe, and the item is still a RAW.
      await expect
        .poll(async () => (await itemRecord(page))?.hs?.length ?? 0, { timeout: 30_000 })
        .toBe(1);
      expect((await itemRecord(page))?.raw, 'the item stopped being a RAW').toBe(true);
      const after = await settledPatch(page, ...far);
      expect(rgbGap(before, after), 'a stroke in one corner changed the far side of the photo').toBeLessThanOrEqual(1);
      const afterLive = await livePatches(page);

      // The develop is still live: Highlights still acts on the photo.
      await clickTab(page, 'RAW');
      await setRange(page, /^Highlights/, 0);
      await settledPatch(page, ...far);
      const flatLive = await livePatches(page);
      expect(liveGap(afterLive, flatLive), 'Highlights no longer changes a RAW that has a stroke').toBeGreaterThan(3);
      recordMetrics(testInfo, {
        [`raw_stroke_far_shift_${name}`]: Math.round(rgbGap(before, after) * 100) / 100,
        [`raw_stroke_highlights_range_${name}`]: Math.round(liveGap(afterLive, flatLive) * 100) / 100,
      });
      expect(errors, errors.join('\n')).toEqual([]);
    });

    // #69, part 2. Cut and Delete used to write the hole into the pixels,
    // which moved a RAW onto the 8-bit develop: the whole photo changed, the
    // Highlights slider stopped working, and the session kept a baked PNG.
    // Both are now recorded in the recipe and replayed on the develop, for a
    // drawn selection and for a painted one.
    test(`RAW ${name} keeps its develop through Delete and Cut to layer`, async ({ page }, testInfo) => {
      test.setTimeout(600_000);
      const errors = trackErrors(page);
      const rgb = (p: number[]) => p.slice(0, 3);

      await openApp(page);
      await importFiles(page, [RAW]);
      await waitDeveloped(page);

      await clickTab(page, 'RAW');
      await setRange(page, /^Exposure/, 0.7);
      await setRange(page, /^Highlights/, 60);
      await settledPatch(page, 0.12, 0.12);
      const whole = await exportPng(page);
      const far: [number, number] = [0.12, 0.12];
      const piece: [number, number] = [0.5, 0.82];
      const before = await pngPatch(page, whole, ...far);
      const pieceBefore = await pngPatch(page, whole, ...piece);

      // Delete the middle of the photo.
      await rectSelect(page, 0.4, 0.4, 0.6, 0.6);
      await page.locator('.select-row button', { hasText: /^Delete$/ }).click();
      await expect
        .poll(async () => (await itemRecord(page))?.hs?.length ?? 0, { timeout: 30_000 })
        .toBe(1);
      expect((await itemRecord(page))?.raw, 'Delete stopped the item being a RAW').toBe(true);
      await settledPatch(page, ...far);
      const deleted = await exportPng(page);
      const hole = await pngPatch(page, deleted, 0.5, 0.5);
      const kept = await pngPatch(page, deleted, ...far);
      expect(hole[3], 'the deleted area is not transparent in the export').toBeLessThan(1);
      expect(kept[3], 'the photo outside the deleted area lost alpha').toBeGreaterThan(254);
      expect(rgbGap(rgb(before), rgb(kept)), 'Delete changed the photo outside the selection').toBeLessThanOrEqual(1);

      // Cut another area to a layer: the piece sits where it was cut from.
      await rectSelect(page, 0.4, 0.74, 0.6, 0.9);
      await page.locator('.select-row button', { hasText: /^Cut to layer$/ }).click();
      await expect
        .poll(async () => (await itemRecord(page))?.hs?.length ?? 0, { timeout: 120_000 })
        .toBe(2);
      expect((await itemRecord(page))?.raw, 'Cut to layer stopped the item being a RAW').toBe(true);
      await expect(page.locator('.developing-badge')).toHaveCount(0, { timeout: 120_000 });
      await settledPatch(page, ...far);
      const cut = await exportPng(page);
      const keptCut = await pngPatch(page, cut, ...far);
      const keptCutLive = await Promise.all(LIVE.map((p) => pngPatch(page, cut, ...p)));
      const pieceCut = await pngPatch(page, cut, ...piece);
      expect(rgbGap(rgb(before), rgb(keptCut)), 'Cut to layer changed the photo outside the selection').toBeLessThanOrEqual(1);
      expect(pieceCut[3], 'the cut piece does not cover its hole').toBeGreaterThan(254);
      expect(rgbGap(rgb(pieceBefore), rgb(pieceCut)), 'the cut piece is not the photo it was cut from').toBeLessThanOrEqual(2);

      // A painted selection is a raster mask: the worker gets it by reference
      // and the session stores it with the recipe.
      await clickTab(page, 'Select');
      await page.locator('.select-tab .chip', { hasText: /^Brush$/ }).click();
      await setBrushFrac(page, /^Size:/, 0.2);
      await setRange(page, /^Softness:/, 0);
      const box = (await canvas(page).boundingBox())!;
      await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.18);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.56, box.y + box.height * 0.18, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(300);
      await page.locator('.select-row button', { hasText: /^Delete$/ }).click();
      await expect
        .poll(async () => (await itemRecord(page))?.hs?.length ?? 0, { timeout: 30_000 })
        .toBe(3);
      const painted: [number, number] = [0.53, 0.18];

      // The develop is still live: Highlights changes the photo.
      await clickTab(page, 'RAW');
      await setRange(page, /^Highlights/, 0);
      await settledPatch(page, ...far);
      await expect(page.locator('.developing-badge')).toHaveCount(0, { timeout: 120_000 });
      const last = await exportPng(page);
      const flat = await pngPatch(page, last, ...far);
      const flatLive = await Promise.all(LIVE.map((p) => pngPatch(page, last, ...p)));
      expect(liveGap(keptCutLive.map(rgb), flatLive.map(rgb)), 'Highlights no longer changes a RAW that has a cut').toBeGreaterThan(3);
      expect((await pngPatch(page, last, ...painted))[3], 'the painted area is not transparent in the export').toBeLessThan(1);

      // A reload brings back a RAW with both holes and the same develop.
      await page.waitForTimeout(2500);
      await page.reload();
      await expect(thumbs(page)).toHaveCount(1, { timeout: 60_000 });
      await waitDeveloped(page);
      expect((await itemRecord(page))?.raw, 'the reload restored a baked image').toBe(true);
      await settledPatch(page, ...far);
      const back = await exportPng(page);
      const holeBack = await pngPatch(page, back, 0.5, 0.5);
      const keptBack = await pngPatch(page, back, ...far);
      expect(holeBack[3], 'the deleted area came back after a reload').toBeLessThan(1);
      expect((await pngPatch(page, back, ...painted))[3], 'the painted hole came back after a reload').toBeLessThan(1);
      expect(rgbGap(rgb(flat), rgb(keptBack)), 'the develop changed across the reload').toBeLessThanOrEqual(1);
      recordMetrics(testInfo, {
        [`raw_cut_far_shift_${name}`]: Math.round(rgbGap(rgb(before), rgb(keptCut)) * 100) / 100,
        [`raw_cut_piece_gap_${name}`]: Math.round(rgbGap(rgb(pieceBefore), rgb(pieceCut)) * 100) / 100,
        [`raw_cut_highlights_range_${name}`]: Math.round(liveGap(keptCutLive.map(rgb), flatLive.map(rgb)) * 100) / 100,
      });
      expect(errors, errors.join('\n')).toEqual([]);
    });

    // #69, part 3. Content fill was the last edit that wrote a RAW's pixels
    // and so moved it onto the 8-bit develop. It is now recorded like a cut:
    // the worker makes the fill once on the 16-bit frame the develop starts
    // from and pastes it on every render, through a turn and after a reload.
    test(`RAW ${name} keeps its develop through Content fill`, async ({ page }, testInfo) => {
      test.setTimeout(600_000);
      const errors = trackErrors(page);
      const rgb = (p: number[]) => p.slice(0, 3);
      const far: [number, number] = [0.12, 0.12];

      await openApp(page);
      await importFiles(page, [RAW]);
      await waitDeveloped(page);

      await clickTab(page, 'RAW');
      await setRange(page, /^Exposure/, 0.7);
      await setRange(page, /^Highlights/, 60);
      await settledPatch(page, ...far);
      const whole = await exportPng(page);
      const { w: W, h: H } = await imageDims(page, whole, 'image/png');
      const px = (x0: number, y0: number, x1: number, y1: number): Box4 => [
        Math.round(W * x0),
        Math.round(H * y0),
        Math.round(W * (x1 - x0)),
        Math.round(H * (y1 - y0)),
      ];
      // Well inside the selection, and well away from it. The selection
      // takes in a corner of the synthetic frame's flat grey patch, so the
      // fill has something to remove there too.
      const inside = px(0.61, 0.66, 0.69, 0.74);
      const spot: [number, number] = [0.65, 0.7];
      const away = px(0.05, 0.05, 0.3, 0.3);
      await keepRegions(page, whole, { in0: inside, away0: away });
      const before = await pngPatch(page, whole, ...far);

      await rectSelect(page, 0.59, 0.64, 0.71, 0.76);
      const t0 = Date.now();
      await page.locator('.select-row button', { hasText: /^Content fill$/ }).click();
      await expect
        .poll(async () => (await itemRecord(page))?.hs?.length ?? 0, { timeout: 180_000 })
        .toBe(1);
      const fillMs = Date.now() - t0;
      const rec = await itemRecord(page);
      expect(rec?.hs?.[0]?.m, 'the fill was not recorded as a fill').toBe(5);
      expect(rec?.raw, 'Content fill stopped the item being a RAW').toBe(true);
      await expect(page.locator('.developing-badge')).toHaveCount(0, { timeout: 180_000 });
      await settledPatch(page, ...far);
      const filled = await exportPng(page);
      await keepRegions(page, filled, { in1: inside, away1: away });
      const kept = await pngPatch(page, filled, ...far);
      const keptLive = await Promise.all(LIVE.map((p) => pngPatch(page, filled, ...p)));
      const made = await regionDiff(page, 'in0', 'in1');
      const outside = await regionDiff(page, 'away0', 'away1');
      expect(made.changed, 'the fill left the selected area as it was').toBeGreaterThan(0.2);
      expect((await pngPatch(page, filled, ...spot))[3], 'the filled area is not opaque').toBeGreaterThan(254);
      expect(rgbGap(rgb(before), rgb(kept)), 'Content fill changed the photo outside the selection').toBeLessThanOrEqual(1);
      // Not exactly 0: the noise reduction measures the noise over the whole
      // frame, fill included, so a far pixel can move by a level.
      expect(outside.mean, 'Content fill changed pixels far from the selection').toBeLessThan(0.5);

      // The develop is still live, and it runs over the fill as well.
      await clickTab(page, 'RAW');
      await setRange(page, /^Highlights/, 0);
      await settledPatch(page, ...far);
      await expect(page.locator('.developing-badge')).toHaveCount(0, { timeout: 120_000 });
      const flat = await exportPng(page);
      await keepRegions(page, flat, { in2: inside });
      const flatLive = await Promise.all(LIVE.map((p) => pngPatch(page, flat, ...p)));
      expect(liveGap(keptLive.map(rgb), flatLive.map(rgb)), 'Highlights no longer changes a RAW that has a fill').toBeGreaterThan(3);
      const developed = await regionDiff(page, 'in1', 'in2');
      expect(developed.changed, 'Highlights does not reach the filled area').toBeGreaterThan(0.05);

      // A quarter turn carries the fill: the same pixels, turned.
      await clickTab(page, 'Rotate');
      await page.locator('button.btn', { hasText: '⟳ 90°' }).click();
      await page.waitForTimeout(800);
      await expect(page.locator('.developing-badge')).toHaveCount(0, { timeout: 120_000 });
      await settledPatch(page, 0.5, 0.12);
      const turned = await exportPng(page);
      const [ix, iy, iw, ih] = inside;
      const insideTurned: Box4 = [H - (iy + ih), ix, ih, iw];
      const [TW, TH] = await keepRegions(page, turned, { in3: insideTurned });
      expect([TW, TH], 'the export was not turned').toEqual([H, W]);
      const carried = await regionDiff(page, 'in2', 'in3', true);
      expect(carried.mean, 'the fill is not the same after a quarter turn').toBeLessThan(1.5);

      // A reload makes the fill again from the recipe: the same pixels.
      await page.waitForTimeout(2500);
      await page.reload();
      await expect(thumbs(page)).toHaveCount(1, { timeout: 60_000 });
      // A RAW with a fill loads its full-size frame straight away: the fill
      // on screen has to be the one the export makes, and the display
      // proxy's would be another.
      await expect
        .poll(async () => Object.keys(await perfMarks(page, /^worker\.raw_develop$/)).length, { timeout: 120_000 })
        .toBeGreaterThan(0);
      await expect(page.locator('.developing-badge')).toHaveCount(0, { timeout: 180_000 });
      const recBack = await itemRecord(page);
      expect(recBack?.raw, 'the reload restored a baked image').toBe(true);
      expect(recBack?.hs?.length, 'the fill was not restored').toBe(1);
      await settledPatch(page, 0.5, 0.12);
      await expect(page.locator('.developing-badge')).toHaveCount(0, { timeout: 180_000 });
      const back = await exportPng(page);
      // The reload emptied the page: the export from before it goes back in.
      await keepRegions(page, turned, { in3: insideTurned });
      await keepRegions(page, back, { in4: insideTurned });
      const again = await regionDiff(page, 'in3', 'in4');
      expect(again.changed, 'the fill is not the same after a reload').toBe(0);
      recordMetrics(testInfo, {
        [`raw_fill_ms_${name}`]: fillMs,
        [`raw_fill_far_shift_${name}`]: Math.round(rgbGap(rgb(before), rgb(kept)) * 100) / 100,
        [`raw_fill_area_changed_${name}`]: Math.round(made.changed * 1e3) / 1e3,
        [`raw_fill_outside_mean_${name}`]: Math.round(outside.mean * 1e3) / 1e3,
        [`raw_fill_highlights_area_${name}`]: Math.round(developed.changed * 1e3) / 1e3,
        [`raw_fill_turn_gap_${name}`]: Math.round(carried.mean * 100) / 100,
        [`raw_fill_highlights_range_${name}`]: Math.round(liveGap(keptLive.map(rgb), flatLive.map(rgb)) * 100) / 100,
      });
      expect(errors, errors.join('\n')).toEqual([]);
    });

    test(`RAW ${name} replays a clone through exposure and the export`, async ({ page }, testInfo) => {
      test.setTimeout(360_000);
      const errors = trackErrors(page);

      await openApp(page);
      await importFiles(page, [RAW]);
      await waitDeveloped(page);

      const pick = await pickCloneBoxes(page);
      expect(pick, 'canvas had no pixels to sample').not.toBeNull();
      const { src, dest } = pick!;
      const half = 0.02;
      const srcPre = await boxLuma(page, src.x, src.y, half);
      const destPre = await boxLuma(page, dest.x, dest.y, half);
      const preDelta = Math.abs(mean(srcPre) - mean(destPre));
      // DSC05290 is a dark frame whose largest grid-pair delta is ~18.5; that
      // is still 3x the 6-level tolerance the clone is checked against below.
      expect(preDelta, 'source and destination look alike; clone would prove nothing').toBeGreaterThan(12);

      await clickTab(page, 'Clone');
      await setBrushFrac(page, /^Brush size:/, 0.07);
      await page.locator('.clone-panel .chip', { hasText: /^Set source$/ }).click();
      await clickNorm(page, src.x, src.y);
      await clickNorm(page, dest.x, dest.y);

      // Sample off the Clone tab: its persistent source crosshair is about the
      // size of the box and would skew the source mean. The RAW tab holds the
      // Exposure slider used below.
      await clickTab(page, 'RAW');

      // Preview: the destination now renders the source content.
      await expect
        .poll(
          async () =>
            Math.abs(
              mean(await boxLuma(page, dest.x, dest.y, half)) - mean(await boxLuma(page, src.x, src.y, half)),
            ),
          { timeout: 120_000, intervals: [500] },
        )
        .toBeLessThan(6);
      await page.waitForTimeout(300);
      const srcCloned = await boxLuma(page, src.x, src.y, half);
      const destCloned = await boxLuma(page, dest.x, dest.y, half);
      const cloneDelta = Math.abs(mean(srcCloned) - mean(destCloned));

      await expect
        .poll(async () => (await itemRecord(page))?.hs?.length ?? 0, { timeout: 30_000 })
        .toBeGreaterThan(0);
      const rec = await itemRecord(page);
      expect(rec?.raw, 'raw flag dropped after a clone').toBe(true);
      expect(rec?.raster, 'clone was baked into a raster').toBe(false);
      const stroke = rec!.hs![0];
      expect(stroke.m, 'mode').toBe(3); // Clone
      expect(stroke.src, 'clone source missing from the recipe').toBeTruthy();
      expect(Math.abs(stroke.src[0] - src.x)).toBeLessThan(0.02);
      expect(Math.abs(stroke.src[1] - src.y)).toBeLessThan(0.02);

      // Exposure +1 must apply without losing the clone.
      const srcBeforeExp = mean(await boxLuma(page, src.x, src.y, half));
      await page.locator('label.slider', { hasText: /^Exposure/ }).locator('input').evaluate((el: HTMLInputElement) => {
        el.value = '1'; el.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await expect
        .poll(async () => mean(await boxLuma(page, src.x, src.y, half)) - srcBeforeExp, {
          timeout: 120_000,
          intervals: [500],
        })
        .toBeGreaterThan(5);
      await expect
        .poll(
          async () =>
            Math.abs(
              mean(await boxLuma(page, dest.x, dest.y, half)) - mean(await boxLuma(page, src.x, src.y, half)),
            ),
          { timeout: 60_000 },
        )
        .toBeLessThan(8);
      const srcExposed = await boxLuma(page, src.x, src.y, half);
      const destExposed = await boxLuma(page, dest.x, dest.y, half);
      const deltaExposed = Math.abs(mean(srcExposed) - mean(destExposed));

      // Export: sensor-size decode, then the same boxes must still match —
      // proof the export replayed the stroke after develop.
      await clickTab(page, 'Export');
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 240_000 }),
        page.locator('button.btn.primary', { hasText: 'Download this' }).click(),
      ]);
      const bytes = fs.readFileSync((await dl.path())!);
      const dims = await imageDims(page, bytes, 'image/jpeg');
      expect(dims.w * dims.h, 'export is not at sensor resolution').toBeGreaterThan(4_000_000);
      const pair = await imageBoxPair(page, bytes, 'image/jpeg', src, dest, half);
      const exportDelta = Math.abs(mean(pair.src) - mean(pair.dest));
      const psnr = await psnrCanvasVsExport(page, bytes, 'image/jpeg');

      recordMetrics(testInfo, {
        raw_fixture: name,
        clone_src_luma: Math.round(mean(srcPre)),
        clone_dest_luma: Math.round(mean(destPre)),
        clone_pre_delta: Math.round(preDelta * 10) / 10,
        clone_preview_delta: Math.round(cloneDelta * 10) / 10,
        clone_exposed_delta: Math.round(deltaExposed * 10) / 10,
        clone_export_delta: Math.round(exportDelta * 10) / 10,
        clone_export_psnr_db: Math.round(psnr * 10) / 10,
        clone_export_w: dims.w,
        clone_export_h: dims.h,
        clone_record_raw: rec!.raw,
        clone_record_raster: rec!.raster,
      });

      expect(exportDelta, 'export did not replay the clone stroke').toBeLessThan(8);
      expect(psnr, 'preview-vs-export PSNR').toBeGreaterThan(22);
      expect(errors, errors.join('\n')).toEqual([]);
    });

    test(`RAW ${name} replays a content-aware heal identically in preview and export`, async ({ page }, testInfo) => {
      test.setTimeout(420_000);
      const errors = trackErrors(page);

      await openApp(page);
      await importFiles(page, [RAW]);
      await waitDeveloped(page);

      await clickTab(page, 'Heal');
      await page.locator('.heal-panel .chip', { hasText: /^Content-aware$/ }).click();
      await setBrushFrac(page, /^Brush size:/, 0.06);
      await page.waitForTimeout(300);

      const pick = await pickHealAndControl(page);
      expect(pick, 'canvas had no pixels to sample').not.toBeNull();
      const { heal } = pick!;
      const half = 0.02;
      const pre = await boxLuma(page, heal.x, heal.y, half);
      const preSd = std(pre);
      expect(preSd, 'picked heal spot has no texture to flatten').toBeGreaterThan(4);

      await clickNorm(page, heal.x, heal.y);
      await expect
        .poll(async () => std(await boxLuma(page, heal.x, heal.y, half)) / preSd, { timeout: 120_000 })
        .toBeLessThan(0.8);

      // The chosen patch must be pinned in the recipe at stroke time: a
      // replay that searches again would find different pixels at export.
      await expect
        .poll(async () => (await itemRecord(page))?.hs?.[0]?.src?.length ?? 0, { timeout: 30_000 })
        .toBe(2);
      const rec = await itemRecord(page);
      expect(rec?.raw, 'raw flag dropped after a heal').toBe(true);
      expect(rec?.raster, 'heal was baked into a raster').toBe(false);
      const stroke = rec!.hs![0];
      expect(stroke.m, 'mode').toBe(0); // Content-aware

      // Off the Heal tab so no brush cursor sits over the sampled box.
      await clickTab(page, 'RAW');
      await page.waitForTimeout(400);
      const previewSd = std(await boxLuma(page, heal.x, heal.y, half));

      // Export: sensor-size decode. Inside the healed box the export must
      // match the preview despite the 2888 px vs 6192 px replay resolution.
      await clickTab(page, 'Export');
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 240_000 }),
        page.locator('button.btn.primary', { hasText: 'Download this' }).click(),
      ]);
      const bytes = fs.readFileSync((await dl.path())!);
      const dims = await imageDims(page, bytes, 'image/jpeg');
      expect(dims.w * dims.h, 'export is not at sensor resolution').toBeGreaterThan(4_000_000);
      const boxPsnr = await exportBoxPsnr(page, bytes, 'image/jpeg', heal, half);
      const psnr = await psnrCanvasVsExport(page, bytes, 'image/jpeg');

      recordMetrics(testInfo, {
        raw_fixture: name,
        heal_ca_pre_sd: Math.round(preSd * 10) / 10,
        heal_ca_preview_sd: Math.round(previewSd * 10) / 10,
        heal_ca_anchor: `${stroke.src[0].toFixed(4)},${stroke.src[1].toFixed(4)}`,
        heal_ca_box_psnr_db: Math.round(boxPsnr * 10) / 10,
        heal_ca_export_psnr_db: Math.round(psnr * 10) / 10,
        heal_ca_export_w: dims.w,
        heal_ca_export_h: dims.h,
      });

      // 27 dB with the default capture sharpening on (it was 30 without):
      // the half-size preview sharpens the bands the export's land on, which
      // agrees to about 39 dB over the frame and less inside a patch this
      // contrasty (measured 28.0 dB here, 31.3 dB with Sharpening at 0).
      expect(boxPsnr, 'preview-vs-export PSNR inside the healed box').toBeGreaterThan(27);
      expect(errors, errors.join('\n')).toEqual([]);
    });
  }
});
