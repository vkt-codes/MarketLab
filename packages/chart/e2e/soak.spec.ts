import { expect, test, type CDPSession, type Page } from '@playwright/test';

// Chromium only: uses the DevTools protocol for forced GC, heap size and DOM counters.
test.skip(({ browserName, isMobile }) => browserName !== 'chromium' || isMobile, 'Chromium desktop only');

async function measure(cdp: CDPSession) {
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  const heap = (await cdp.send('Runtime.getHeapUsage')) as { usedSize: number };
  const dom = (await cdp.send('Memory.getDOMCounters')) as { nodes: number; jsEventListeners: number };
  return { heapMB: heap.usedSize / 2 ** 20, nodes: dom.nodes, listeners: dom.jsEventListeners };
}

async function harness(page: Page) {
  await page.goto('/embed.html?e2e');
  await expect(page.locator('#c canvas')).toHaveCount(2);
  // Remove the page's own chart: start from a clean slate.
  await page.evaluate(() => (window as unknown as { __chart: { destroy(): void } }).__chart.destroy());
}

test('200 create → load → destroy cycles leave no nodes, listeners or heap behind', async ({ page }) => {
  await harness(page);
  const cdp = await page.context().newCDPSession(page);
  const cycle = (n: number) =>
    page.evaluate(async (count) => {
      const { createChart } = (window as unknown as { MarketLabChart: { createChart: (el: HTMLElement) => { setHistory(b: unknown[], o: object): void; pushTrades(t: unknown[]): void; setTimeframe(t: string): void; destroy(): void } } }).MarketLabChart;
      const box = document.getElementById('c')!;
      const MIN = 60_000;
      const t0 = Math.floor(Date.now() / MIN) * MIN - 2000 * MIN;
      for (let k = 0; k < count; k++) {
        const chart = createChart(box);
        chart.setHistory(Array.from({ length: 2000 }, (_, i) => ({ t: t0 + i * MIN, o: 100, h: 101, l: 99, c: 100.5, v: 10 })), { lastSeq: 0 });
        chart.pushTrades(Array.from({ length: 50 }, (_, i) => ({ seq: i + 1, t: Date.now(), p: 100 + i / 100, q: 1 })));
        chart.setTimeframe('15m');
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        chart.destroy();
      }
    }, n);
  await cycle(10); // warm up JIT and caches
  const before = await measure(cdp);
  await cycle(200);
  const after = await measure(cdp);
  console.log(`create/destroy x200: heap ${before.heapMB.toFixed(1)} → ${after.heapMB.toFixed(1)} MB, nodes ${before.nodes} → ${after.nodes}, listeners ${before.listeners} → ${after.listeners}`);
  expect(after.listeners).toBeLessThanOrEqual(before.listeners);
  expect(after.nodes).toBeLessThanOrEqual(before.nodes + 5);
  // 200 charts with 2000 bars each would be ~100 MB if they leaked; allow GC noise only.
  expect(after.heapMB - before.heapMB).toBeLessThan(3);
});

test('live stream under interaction: heap plateaus and frames stay smooth', async ({ page }) => {
  await harness(page);
  const cdp = await page.context().newCDPSession(page);
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const { createChart } = w.MarketLabChart as { createChart: (el: HTMLElement) => unknown };
    const chart = createChart(document.getElementById('c')!) as { setHistory(b: unknown[], o: object): void; pushTrades(t: unknown[]): void };
    const MIN = 60_000;
    const t0 = Math.floor(Date.now() / MIN) * MIN - 5000 * MIN;
    chart.setHistory(Array.from({ length: 5000 }, (_, i) => ({ t: t0 + i * MIN, o: 100, h: 101, l: 99, c: 100 + Math.sin(i / 30), v: 10 })), { lastSeq: 0 });
    let seq = 1;
    // 20 trades per second (20x the brief's rate), with real timestamps (future ones are rejected).
    w.__applied = 0;
    w.__feed = setInterval(() => {
      const v = (chart as unknown as { pushTrades(t: unknown[]): string[] }).pushTrades([{ seq: seq++, t: Date.now(), p: 100 + Math.sin(seq / 50), q: 1 }]);
      if (v[0] === 'applied') (w.__applied as number)++;
    }, 50);
    const gaps: number[] = [];
    let last = performance.now();
    const tick = (t: number) => {
      gaps.push(t - last);
      last = t;
      w.__raf = requestAnimationFrame(tick);
    };
    w.__raf = requestAnimationFrame(tick);
    w.__gaps = gaps;
  });
  const box = (await page.locator('#c').boundingBox())!;
  const interact = async (ms: number) => {
    const end = Date.now() + ms;
    let i = 0;
    while (Date.now() < end) {
      await page.mouse.move(box.x + 100 + ((i * 37) % (box.width - 200)), box.y + 100 + ((i * 53) % 200));
      if (i % 10 === 0) await page.mouse.wheel(0, i % 20 === 0 ? -200 : 200);
      i++;
      await page.waitForTimeout(16);
    }
  };
  await interact(3000);
  const warm = await measure(cdp);
  await page.evaluate(() => ((window as unknown as { __gaps: number[] }).__gaps.length = 0));
  await interact(12_000);
  const end = await measure(cdp);
  const gaps = await page.evaluate(() => (window as unknown as { __gaps: number[] }).__gaps.slice().sort((a, b) => a - b));
  const p = (q: number) => gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * q))];
  console.log(`stream 12 s (240 trades + hover/zoom): heap ${warm.heapMB.toFixed(1)} → ${end.heapMB.toFixed(1)} MB, frames ${gaps.length}, p50 ${p(0.5).toFixed(1)} ms, p95 ${p(0.95).toFixed(1)} ms, p99 ${p(0.99).toFixed(1)} ms`);
  const applied = await page.evaluate(() => (window as unknown as { __applied: number }).__applied);
  console.log(`trades applied during the run: ${applied}`);
  expect(applied).toBeGreaterThan(200); // the load really reached the chart
  expect(end.heapMB - warm.heapMB).toBeLessThan(3);
  expect(p(0.95)).toBeLessThan(34); // no dropped frames beyond an occasional one at 60 Hz
});
