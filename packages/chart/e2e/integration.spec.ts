import { expect, test, type Page } from '@playwright/test';

/**
 * Checklist "2. API and integration": the library in the contexts a host app puts it in.
 * Everything here uses only the public API, as a test harness or an embedding app would.
 */

type Api = { createChart(el: HTMLElement, o?: object): { setHistory(b: object[], o?: object): number; describe(): { range: { bars: number } | null }; resize(w: number, h: number): void; destroy(): void } };

/** Count non-transparent pixels on the first canvas inside `root`. */
const ink = (page: Page, selector: string) =>
  page.evaluate((sel) => {
    const c = document.querySelector<HTMLCanvasElement>(sel)!;
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 16) if (d[i] > 0) n++;
    return n;
  }, selector);

test('plain JavaScript as an ES module, no bundler', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/embed.html?e2e');
  await page.evaluate(() => (window as unknown as { __chart: { destroy(): void } }).__chart.destroy());
  // A <script type="module"> importing the ESM build directly from the server.
  await page.evaluate(() => {
    const box = document.getElementById('c')!;
    const s = document.createElement('script');
    s.type = 'module';
    s.textContent = `
      import { createChart } from '/marketlab-chart.js';
      const chart = createChart(document.getElementById('c'));
      const t0 = Math.floor(Date.now() / 60000) * 60000 - 100 * 60000;
      chart.setHistory(Array.from({ length: 100 }, (_, i) => ({ t: t0 + i * 60000, o: 1, h: 2, l: 0.5, c: 1.5, v: 1 })));
      window.__esm = chart.describe();
    `;
    box.ownerDocument.body.appendChild(s);
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __esm?: { range: { bars: number } } }).__esm?.range?.bars ?? 0)).toBeGreaterThan(0);
  await expect.poll(() => ink(page, '#c canvas')).toBeGreaterThan(500); // drawn on the next frame
  expect(errors).toEqual([]);
});

test('inside an iframe: created from the parent page, follows the iframe size', async ({ page }) => {
  await page.goto('/embed.html?e2e');
  await page.evaluate(async () => {
    const f = document.createElement('iframe');
    f.id = 'frame';
    f.style.cssText = 'position:fixed;left:0;top:0;width:600px;height:300px;border:0';
    f.srcdoc = '<!doctype html><html><body style="margin:0"><div id="x" style="width:100vw;height:100vh"></div></body></html>';
    document.body.appendChild(f);
    await new Promise((r) => f.addEventListener('load', r));
    const api = (window as unknown as { MarketLabChart: Api }).MarketLabChart;
    const el = f.contentDocument!.getElementById('x')!;
    const chart = api.createChart(el);
    const t0 = Math.floor(Date.now() / 60000) * 60000 - 300 * 60000;
    chart.setHistory(Array.from({ length: 300 }, (_, i) => ({ t: t0 + i * 60000, o: 1, h: 2, l: 0.5, c: 1.5, v: 1 })));
    (window as unknown as { __frameChart: unknown }).__frameChart = chart;
  });
  const canvasSize = () =>
    page.evaluate(() => {
      const c = (document.getElementById('frame') as HTMLIFrameElement).contentDocument!.querySelector('canvas')!;
      return { w: c.width, h: c.height, cw: c.clientWidth };
    });
  await expect.poll(async () => (await canvasSize()).cw).toBe(600);
  const before = await page.evaluate(() => (window as unknown as { __frameChart: { describe(): { range: { bars: number } } } }).__frameChart.describe().range.bars);
  // The host resizes the iframe: the chart (which uses the iframe's own window) follows.
  await page.evaluate(() => ((document.getElementById('frame') as HTMLIFrameElement).style.width = '300px'));
  // The observer reports on the next frame: wait for the chart itself, not the CSS box.
  await expect.poll(async () => (await canvasSize()).w).toBe(Math.round(300 * (await page.evaluate(() => devicePixelRatio))));
  const after = await page.evaluate(() => (window as unknown as { __frameChart: { describe(): { range: { bars: number } } } }).__frameChart.describe().range.bars);
  expect(after).toBeLessThan(before);
});

test('inside a sandboxed cross-origin iframe (like a third-party embed)', async ({ page }) => {
  await page.goto('/embed.html?e2e');
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.evaluate(() => {
    const f = document.createElement('iframe');
    f.id = 'sbx';
    // allow-scripts without allow-same-origin: an opaque origin, no storage, no parent access.
    f.setAttribute('sandbox', 'allow-scripts');
    f.src = '/embed.html?e2e';
    f.style.cssText = 'width:500px;height:300px;border:0';
    document.body.appendChild(f);
  });
  const frame = page.frameLocator('#sbx');
  await expect(frame.locator('#c canvas')).toHaveCount(2);
  expect(errors).toEqual([]);
});

test('a WebView without ResizeObserver still renders, and manual resize() works', async ({ page }) => {
  await page.addInitScript(() => {
    delete (window as unknown as { ResizeObserver?: unknown }).ResizeObserver;
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/embed.html?e2e');
  await expect(page.locator('#c canvas')).toHaveCount(2);
  await expect.poll(() => ink(page, '#c canvas')).toBeGreaterThan(500);
  await page.evaluate(() => (window as unknown as { __chart: { resize(w: number, h: number): void } }).__chart.resize(320, 200));
  const w = await page.evaluate(() => document.querySelector<HTMLCanvasElement>('#c canvas')!.width);
  expect(w).toBe(Math.round(320 * (await page.evaluate(() => devicePixelRatio))));
  expect(errors).toEqual([]);
});

test('destroy() after the host already removed the container (SPA unmount order)', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/embed.html?e2e');
  const r = await page.evaluate(async () => {
    const chart = (window as unknown as { __chart: { destroy(): void } }).__chart;
    document.getElementById('c')!.remove(); // the framework removed the node first
    await new Promise((res) => requestAnimationFrame(res));
    chart.destroy();
    chart.destroy(); // twice is a no-op
    return document.querySelectorAll('canvas').length;
  });
  expect(r).toBe(0);
  expect(errors).toEqual([]);
});

test.describe('touch', () => {
  test.skip(({ isMobile }) => !isMobile, 'touch devices only');

  const pointer = (page: Page, events: { type: string; id: number; x: number; y: number }[], gapMs = 16) =>
    page.evaluate(async ([evs, gap]) => {
      const el = document.querySelector('#chart [role="img"]')!;
      for (const e of evs) {
        el.dispatchEvent(new PointerEvent(e.type, { pointerId: e.id, pointerType: 'touch', clientX: e.x, clientY: e.y, bubbles: true, isPrimary: e.id === 1 }));
        await new Promise((r) => setTimeout(r, gap));
      }
    }, [events, gapMs] as const);
  const view = (page: Page) => page.evaluate(() => (window as unknown as { __ml: { describe(): { range: { bars: number }; atLiveEdge: boolean } } }).__ml.describe());

  test('pinch zooms the chart (not the page), swipe pans', async ({ page }) => {
    await page.goto('/?e2e');
    await expect(page.locator('#status')).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
    const b = (await page.locator('#chart').boundingBox())!;
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    const start = (await view(page)).range.bars;

    // Two fingers move apart: zoom in.
    const spread: { type: string; id: number; x: number; y: number }[] = [
      { type: 'pointerdown', id: 1, x: cx - 20, y: cy },
      { type: 'pointerdown', id: 2, x: cx + 20, y: cy },
    ];
    for (let i = 1; i <= 8; i++) {
      spread.push({ type: 'pointermove', id: 1, x: cx - 20 - i * 10, y: cy }, { type: 'pointermove', id: 2, x: cx + 20 + i * 10, y: cy });
    }
    spread.push({ type: 'pointerup', id: 1, x: cx - 100, y: cy }, { type: 'pointerup', id: 2, x: cx + 100, y: cy });
    await pointer(page, spread);
    const zoomedIn = (await view(page)).range.bars;
    expect(zoomedIn).toBeLessThan(start);
    expect(await page.evaluate(() => window.visualViewport?.scale ?? 1)).toBe(1); // the page did not zoom

    // Two fingers move together: zoom out.
    const pinch: { type: string; id: number; x: number; y: number }[] = [
      { type: 'pointerdown', id: 1, x: cx - 100, y: cy },
      { type: 'pointerdown', id: 2, x: cx + 100, y: cy },
    ];
    for (let i = 1; i <= 8; i++) pinch.push({ type: 'pointermove', id: 1, x: cx - 100 + i * 10, y: cy }, { type: 'pointermove', id: 2, x: cx + 100 - i * 10, y: cy });
    pinch.push({ type: 'pointerup', id: 1, x: cx - 20, y: cy }, { type: 'pointerup', id: 2, x: cx + 20, y: cy });
    await pointer(page, pinch);
    expect((await view(page)).range.bars).toBeGreaterThan(zoomedIn);

    // One finger swipes right: pan into the past.
    const swipe: { type: string; id: number; x: number; y: number }[] = [{ type: 'pointerdown', id: 1, x: cx - 100, y: cy }];
    for (let i = 1; i <= 10; i++) swipe.push({ type: 'pointermove', id: 1, x: cx - 100 + i * 20, y: cy });
    swipe.push({ type: 'pointerup', id: 1, x: cx + 100, y: cy });
    await pointer(page, swipe);
    expect((await view(page)).atLiveEdge).toBe(false);
  });

  test('mobile layout: viewport meta, no sideways scroll, touch targets of at least 40 px', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#status')).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
    const r = await page.evaluate(() => ({
      meta: document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? '',
      scroll: document.documentElement.scrollWidth <= innerWidth,
      small: [...document.querySelectorAll<HTMLElement>('button, select, summary')]
        .filter((e) => e.offsetParent !== null)
        .map((e) => e.getBoundingClientRect())
        .filter((b) => b.height < 40).length,
      touchAction: getComputedStyle(document.querySelector('#chart [role="img"]')!).touchAction,
    }));
    expect(r.meta).toContain('width=device-width');
    expect(r.scroll).toBe(true);
    expect(r.small).toBe(0);
    expect(r.touchAction).toBe('pan-y');
  });
});
