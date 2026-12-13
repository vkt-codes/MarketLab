import { expect, test, type Page } from '@playwright/test';

/**
 * The jury's checklist "1. Data flow and chart mechanics", one test per item, against the
 * real demo page and stand (simulation source, symbol KITE). Correctness is checked against
 * the server: after faults, the chart's summary must equal the server's bars exactly.
 */
test.skip(({ isMobile }) => isMobile, 'desktop flow; touch is covered in demo.spec.ts');
test.describe.configure({ mode: 'serial' });

type View = {
  timeframe: string;
  interval: number;
  range: { from: number; to: number; bars: number } | null;
  summary: { open: number; high: number; low: number; close: number; volume: number } | null;
  last: { t: number; o: number; h: number; l: number; c: number; v: number } | null;
  hovered: { t: number; o: number; h: number; l: number; c: number } | null;
  gaps: { from: number; to: number; missing: number }[];
  feed: { stale: boolean; lostUpdates: number };
  atLiveEdge: boolean;
};

let page: Page;
const view = () => page.evaluate(() => (window as unknown as { __ml: { describe(): View } }).__ml.describe());
const stats = () => page.evaluate(() => (window as unknown as { __ml: { stats(): Record<string, number> } }).__ml.stats());
const feed = () => page.evaluate(() => (window as unknown as { __ml: { feed(): { backfills: number; reconnects: number } } }).__ml.feed());
const chartBox = async () => (await page.locator('#chart').boundingBox())!;
const live = () => expect(page.locator('#status')).toHaveAttribute('data-state', 'live', { timeout: 15_000 });

/** The server's truth for the same range, aggregated to the same interval. */
async function serverSummary(from: number, to: number, interval: number) {
  // Page through the server's 1-minute bars (2000 per request) up to the end of the range.
  const all: { t: number; o: string; h: string; l: string; c: string; v: string }[] = [];
  for (let cursor = from; ; ) {
    const res = await page.request.get(`/api/history?source=sim&symbol=KITE&from=${cursor}&limit=2000`);
    const page_ = (await res.json()) as { bars: typeof all };
    all.push(...page_.bars);
    const lastT = page_.bars[page_.bars.length - 1]?.t;
    if (page_.bars.length < 2000 || lastT === undefined || lastT >= to + interval) break;
    cursor = lastT + 60_000;
  }
  const body = { bars: all };
  const buckets = new Map<number, { o: number; h: number; l: number; c: number; v: number }>();
  for (const b of body.bars) {
    const t = Math.floor(b.t / interval) * interval;
    if (t < from || t > to) continue;
    const x = buckets.get(t);
    const n = { o: +b.o, h: +b.h, l: +b.l, c: +b.c, v: +b.v };
    if (!x) buckets.set(t, n);
    else buckets.set(t, { o: x.o, h: Math.max(x.h, n.h), l: Math.min(x.l, n.l), c: n.c, v: x.v + n.v });
  }
  const bars = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
  return {
    buckets,
    open: bars[0].o,
    high: Math.max(...bars.map((b) => b.h)),
    low: Math.min(...bars.map((b) => b.l)),
    close: bars[bars.length - 1].c,
    volume: bars.reduce((s, b) => s + b.v, 0),
    bars: bars.length,
  };
}

/**
 * Bar by bar: sweep the crosshair across the plot and compare every visible bar (OHLCV) with
 * the server's bar for the same time. Uses only describe(), like an external harness would.
 */
async function expectBarsMatchServer() {
  const v = await view();
  const s = await serverSummary(v.range!.from, v.range!.to, v.interval);
  const b = await chartBox();
  const plotW = b.width - 70; // price axis on the right
  const step = Math.max(2, plotW / v.range!.bars / 2);
  const seen = new Map<number, { o: number; h: number; l: number; c: number; v: number }>();
  for (let x = 2; x < plotW; x += step) {
    await page.mouse.move(b.x + x, b.y + b.height * 0.4);
    const h = (await view()).hovered as { t: number; o: number; h: number; l: number; c: number; v: number } | null;
    if (h) seen.set(h.t, h);
  }
  await page.mouse.move(b.x + b.width / 2, b.y - 40);
  expect(seen.size).toBeGreaterThanOrEqual(Math.floor(v.range!.bars * 0.95)); // the sweep hit (almost) every bar
  for (const [t, bar] of seen) {
    const ref = s.buckets.get(t);
    expect(ref, `server bar at ${new Date(t).toISOString()}`).toBeDefined();
    expect({ o: bar.o, h: bar.h, l: bar.l, c: bar.c }, new Date(t).toISOString()).toEqual({ o: ref!.o, h: ref!.h, l: ref!.l, c: ref!.c });
    expect(bar.v).toBeCloseTo(ref!.v, 6);
  }
}

async function expectMatchesServer() {
  const v = await view();
  const s = await serverSummary(v.range!.from, v.range!.to, v.interval);
  expect(v.range!.bars).toBe(s.bars);
  expect(v.summary!.open).toBe(s.open);
  expect(v.summary!.high).toBe(s.high);
  expect(v.summary!.low).toBe(s.low);
  expect(v.summary!.close).toBe(s.close);
  expect(v.summary!.volume).toBeCloseTo(s.volume, 6);
}

/** Collect rAF gaps (ms) while `fn` runs. */
async function frames(fn: () => Promise<void>) {
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const gaps: number[] = [];
    let last = performance.now();
    const tick = (t: number) => { gaps.push(t - last); last = t; w.__raf = requestAnimationFrame(tick); };
    w.__gaps = gaps;
    w.__raf = requestAnimationFrame(tick);
  });
  await fn();
  return page.evaluate(() => {
    const w = window as unknown as { __gaps: number[]; __raf: number };
    cancelAnimationFrame(w.__raf);
    return w.__gaps.slice(2).sort((a, b) => a - b);
  });
}
const p95 = (a: number[]) => a[Math.floor(a.length * 0.95)];

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto('/?e2e');
  await live();
  await page.selectOption('#symbol', 'KITE');
  await live();
  await page.waitForTimeout(1500);
});
test.afterAll(async () => page.close());

test('1. history loads', async () => {
  const v = await view();
  const s = await stats();
  expect(s.bars).toBeGreaterThanOrEqual(1500); // initial page of 1-minute history
  expect(v.range!.bars).toBeGreaterThan(50);
  expect(Date.now() - v.last!.t).toBeLessThan(2 * 60_000); // up to the current minute
});

test('2. WebSocket updates without flicker or layout jumps', async () => {
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const mutations: number[] = [0];
    new MutationObserver((m) => (mutations[0] += m.length)).observe(document.getElementById('chart')!, { subtree: true, childList: true, attributes: true });
    w.__mut = mutations;
    w.__rect = JSON.stringify(document.getElementById('chart')!.getBoundingClientRect());
    const base = document.querySelector<HTMLCanvasElement>('#chart canvas')!;
    const ctx = base.getContext('2d')!;
    const inks: number[] = [];
    let n = 0;
    const sample = () => {
      if (n++ % 3 === 0) {
        const d = ctx.getImageData(0, 0, base.width, base.height).data;
        const bg = [d[0], d[1], d[2]];
        let ink = 0;
        for (let i = 0; i < d.length; i += 16) if (d[i] !== bg[0] || d[i + 1] !== bg[1] || d[i + 2] !== bg[2]) ink++;
        inks.push(ink);
      }
      w.__sampler = requestAnimationFrame(sample);
    };
    w.__inks = inks;
    w.__sampler = requestAnimationFrame(sample);
  });
  const before = (await stats()).applied;
  await page.waitForTimeout(8000);
  const r = await page.evaluate(() => {
    const w = window as unknown as { __mut: number[]; __rect: string; __inks: number[]; __sampler: number };
    cancelAnimationFrame(w.__sampler);
    return { mutations: w.__mut[0], rectSame: w.__rect === JSON.stringify(document.getElementById('chart')!.getBoundingClientRect()), minInk: Math.min(...w.__inks), samples: w.__inks.length };
  });
  expect((await stats()).applied - before).toBeGreaterThanOrEqual(5); // live updates arrived
  expect(r.samples).toBeGreaterThan(50);
  expect(r.minInk).toBeGreaterThan(500); // never a blank frame
  expect(r.mutations).toBe(0); // the DOM never changes: updates only repaint the canvas
  expect(r.rectSame).toBe(true); // no layout jump
});

test('7. smooth zoom keeps the bar under the cursor', async () => {
  const b = await chartBox();
  const x = b.x + b.width * 0.5;
  const y = b.y + b.height * 0.4;
  await page.mouse.move(x, y);
  const start = await view();
  const t0 = start.hovered!.t;
  const gaps = await frames(async () => {
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, -100);
      await page.waitForTimeout(80);
    }
  });
  const zoomed = await view();
  expect(zoomed.range!.bars).toBeLessThan(start.range!.bars);
  expect(zoomed.hovered!.t).toBe(t0); // anchored zoom
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 100);
  await page.waitForTimeout(300);
  expect((await view()).hovered!.t).toBe(t0);
  expect(p95(gaps)).toBeLessThan(34);
});

test('8. panning moves into the past and stays put while new bars arrive', async () => {
  const b = await chartBox();
  await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.8, b.y + b.height * 0.5, { steps: 10 });
  await page.mouse.up();
  const panned = await view();
  expect(panned.atLiveEdge).toBe(false);
  await page.waitForTimeout(3000); // new trades arrive meanwhile
  const later = await view();
  expect(later.range!.from).toBe(panned.range!.from);
  expect(later.range!.to).toBe(panned.range!.to);
  await page.mouse.dblclick(b.x + b.width * 0.5, b.y + b.height * 0.5);
  await page.waitForTimeout(300);
  expect((await view()).atLiveEdge).toBe(true);
});

test('9. crosshair shows the bar under the pointer', async () => {
  const b = await chartBox();
  const overlayInk = () =>
    page.evaluate(() => {
      const c = document.querySelectorAll<HTMLCanvasElement>('#chart canvas')[1];
      const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 16) if (d[i] > 0) n++;
      return n;
    });
  await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.4);
  await page.waitForTimeout(150);
  const a = (await view()).hovered!;
  expect(a.l).toBeLessThanOrEqual(Math.min(a.o, a.c));
  expect(a.h).toBeGreaterThanOrEqual(Math.max(a.o, a.c));
  expect(await overlayInk()).toBeGreaterThan(0);
  await page.mouse.move(b.x + b.width * 0.6, b.y + b.height * 0.4);
  await page.waitForTimeout(150);
  expect((await view()).hovered!.t).toBeGreaterThan(a.t); // further right = later bar
  await page.mouse.move(b.x + b.width * 0.5, b.y - 40); // leave the chart
  await page.waitForTimeout(150);
  expect((await view()).hovered).toBeNull();
});

test('5. missing intervals are found and shown', async () => {
  // The simulated history has a 12-minute trading halt about 5 hours ago: scroll to it.
  await page.locator('#chart [role="img"]').focus();
  let v = await view();
  for (let i = 0; i < 200 && v.gaps.length === 0; i++) {
    await page.keyboard.press('ArrowLeft');
    if (i % 10 === 0) v = await view();
  }
  v = await view();
  expect(v.gaps.length).toBeGreaterThan(0);
  expect(v.gaps[0].missing).toBe(12);
  await page.locator('#chart').screenshot({ path: test.info().outputPath('gap.png') });
  await page.keyboard.press('End');
});

test('6. recovery: dropped messages and a reconnect are repaired from history', async () => {
  await page.locator('#stress summary').click();
  await page.check('#drop');
  await page.waitForTimeout(8000);
  await page.click('[data-action="disconnect"]');
  await expect(page.locator('#status')).not.toHaveAttribute('data-state', 'live', { timeout: 5000 });
  await live();
  await page.uncheck('#drop');
  await expect.poll(async () => (await view()).feed.lostUpdates, { timeout: 20_000 }).toBe(0);
  const f = await feed();
  expect(f.reconnects).toBeGreaterThanOrEqual(1);
  expect(f.backfills).toBeGreaterThanOrEqual(1);
});

test('3, 4. duplicates and out-of-order trades, with NO backfill: the chart alone gets it exactly right', async () => {
  // No drops and no reconnect here, so no history refill can repair mistakes: the bars of
  // this stretch are built by the chart from the live stream alone.
  const backfillsBefore = (await feed()).backfills;
  const s0 = await stats();
  for (const id of ['#duplicates', '#reorder']) await page.check(id);
  await page.waitForTimeout(15_000);
  for (const id of ['#duplicates', '#reorder']) await page.uncheck(id); // flushes held trades
  await page.waitForTimeout(1500);
  // Freeze the data: halt trading in KITE.
  await page.click('[data-action="halt"]');
  await page.waitForTimeout(3000);
  const s = await stats();
  expect(s.duplicate - s0.duplicate).toBeGreaterThan(0); // 3. duplicates arrived
  expect(s.late - s0.late).toBeGreaterThan(0); // 4. out-of-order trades arrived
  expect((await feed()).backfills).toBe(backfillsBefore); // nothing was refilled
  expect((await view()).feed.lostUpdates).toBe(0);
  await expectMatchesServer(); // the visible range summary equals the server (volume included)
  await expectBarsMatchServer(); // and so does every visible bar, one by one
});

test('10. timeframe switching: every timeframe equals the server aggregation', async () => {
  for (const tf of ['5m', '15m', '1h', '4h', '1d', '1m']) {
    await page.click(`button[data-tf="${tf}"]`);
    await page.waitForTimeout(tf === '1d' || tf === '4h' ? 3000 : 600);
    const v = await view();
    expect(v.timeframe).toBe(tf);
    await expectMatchesServer();
    if (tf === '15m' || tf === '1h' || tf === '1d') await expectBarsMatchServer();
  }
});

test('11. resizing keeps the canvas sharp and the view consistent', async () => {
  for (const [w, h] of [[900, 700], [412, 800], [1600, 900], [1280, 800]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(300);
    const r = await page.evaluate(() => {
      const c = document.querySelector<HTMLCanvasElement>('#chart canvas')!;
      return { cw: c.width, ch: c.height, w: c.clientWidth, h: c.clientHeight, dpr: devicePixelRatio, scroll: document.documentElement.scrollWidth <= innerWidth };
    });
    expect(r.cw).toBe(Math.round(r.w * r.dpr)); // backing store matches: no blur
    expect(r.ch).toBe(Math.round(r.h * r.dpr));
    expect(r.scroll).toBe(true);
    const v = await view();
    expect(v.range!.bars).toBeGreaterThan(0);
  }
  await expectMatchesServer();
});
