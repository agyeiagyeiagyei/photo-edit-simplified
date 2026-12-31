import { test, expect, Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { openApp, trackErrors, recordMetrics, importFiles, canvas, clickTab } from './helpers';

// Issue #73: at Fit an image layer looked grainier than the photo under it.
// The photo reaches the canvas through the worker's resampler (an area average
// from 2x down); the layer was drawn from its full-size pixels in one canvas
// drawImage, which reads only a few source pixels per output pixel and lets
// fine grain alias through. A layer copy of a noisy photo stood out as a
// noisier patch until you zoomed in.

/** Grey per-pixel noise, written to a temporary PNG. */
async function noisePng(page: Page, w: number, h: number): Promise<string> {
  const dataUrl = await page.evaluate(([w, h]) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const x = c.getContext('2d')!;
    const img = x.createImageData(w, h);
    let seed = 2463534242;
    for (let i = 0; i < img.data.length; i += 4) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const v = 128 + (((seed >>> 0) % 121) - 60);
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
      img.data[i + 3] = 255;
    }
    x.putImageData(img, 0, 0);
    return c.toDataURL('image/png');
  }, [w, h]);
  const file = path.join(os.tmpdir(), `pes-noise-${w}x${h}-${Date.now()}.png`);
  fs.writeFileSync(file, Buffer.from(dataUrl.split(',')[1], 'base64'));
  return file;
}

/** RMS of luma minus the mean of its four neighbours, over the middle 200x200 canvas pixels. */
const grain = (page: Page) =>
  canvas(page).evaluate((c: HTMLCanvasElement) => {
    const n = 200;
    const x0 = Math.round(c.width / 2 - n / 2);
    const y0 = Math.round(c.height / 2 - n / 2);
    const d = c.getContext('2d')!.getImageData(x0 - 1, y0 - 1, n + 2, n + 2).data;
    const W = n + 2;
    const L = (x: number, y: number) => {
      const i = (y * W + x) * 4;
      return 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    };
    let s = 0;
    for (let y = 1; y <= n; y++) {
      for (let x = 1; x <= n; x++) {
        const r = L(x, y) - (L(x - 1, y) + L(x + 1, y) + L(x, y - 1) + L(x, y + 1)) / 4;
        s += r * r;
      }
    }
    return Math.sqrt(s / (n * n));
  });

const canvasHash = (page: Page) =>
  canvas(page).evaluate((c: HTMLCanvasElement) => {
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let h = 2166136261 >>> 0;
    for (let i = 0; i < d.length; i += 4099) {
      h ^= d[i];
      h = Math.imul(h, 16777619) >>> 0;
    }
    return `${c.width}:${h}`;
  });

async function settle(page: Page, stableMs = 1500) {
  let prev = '';
  let since = Date.now();
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const cur = await canvasHash(page);
    if (cur !== prev) {
      prev = cur;
      since = Date.now();
    } else if (Date.now() - since >= stableMs) {
      return;
    }
    await page.waitForTimeout(150);
  }
  throw new Error('canvas never settled');
}

test('an image layer at Fit is no grainier than the photo under it (#73)', async ({ browser }, testInfo) => {
  test.setTimeout(180_000);
  // Wide enough that the view is a sharp frame from the worker, which makes
  // the photo with the same resampler as the layer. A narrower view shows
  // the 1024 px import preview, which the browser's own scaler made, and
  // that scaler differs between platforms (Linux leaves more grain).
  const ctx = await browser.newContext({ viewport: { width: 1900, height: 1200 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = trackErrors(page);
  await openApp(page);
  const file = await noisePng(page, 3200, 2400);
  await importFiles(page, [file]);
  await settle(page);

  // Copy the middle to a layer: the same pixels, drawn over the photo.
  await clickTab(page, 'Select');
  await page.locator('.select-tab .chip', { hasText: /^Rect$/ }).click();
  const b = (await page.locator('.canvas-wrap').boundingBox())!;
  await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.7, b.y + b.height * 0.7, { steps: 8 });
  await page.mouse.up();
  await page.locator('.select-row button', { hasText: /^Copy to layer$/ }).click();
  await clickTab(page, 'Layers');
  await expect(page.locator('.layer-row')).toHaveCount(1, { timeout: 60_000 });
  // Both readings at the size the view settles on: a sharp frame landing
  // between them would compare a soft canvas with a sharp one.
  const width = () => canvas(page).evaluate((c: HTMLCanvasElement) => c.width);
  await settle(page, 2500);
  const w0 = await width();
  expect(w0, 'the view should be a sharp frame, wider than the 1024 px preview').toBeGreaterThan(1075);
  const shown = await grain(page);
  await page.locator('.layer-row .icon-btn').first().click();
  await expect.poll(width, { timeout: 30_000 }).toBe(w0);
  await settle(page, 2500);
  expect(await width(), 'the view changed size between the two readings').toBe(w0);
  const hidden = await grain(page);

  const ratio = shown / hidden;
  recordMetrics(testInfo, { layer_grain_ratio: Math.round(ratio * 1000) / 1000 });
  expect(ratio, `grain with the layer shown ${shown.toFixed(2)}, hidden ${hidden.toFixed(2)}`).toBeLessThan(1.05);
  expect(ratio).toBeGreaterThan(0.95);
  expect(errors, errors.join('\n')).toEqual([]);
  fs.rmSync(file, { force: true });
  await ctx.close();
});
