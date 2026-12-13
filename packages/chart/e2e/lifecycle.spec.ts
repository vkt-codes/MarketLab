import { expect, test } from '@playwright/test';

/**
 * Track every listener, timer, animation frame and observer the page creates,
 * so we can prove destroy() leaves nothing behind.
 */
const probe = () => {
  const w = window as unknown as Record<string, unknown>;
  const live = { listeners: new Set<object>(), intervals: new Set<number>(), frames: new Set<number>(), observers: new Set<object>() };
  w.__probe = live;
  // Originals are kept to be called with .call(this, ...), so unbinding is intended here.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const add = EventTarget.prototype.addEventListener;
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const remove = EventTarget.prototype.removeEventListener;
  const keyOf = (t: EventTarget, type: string, fn: unknown) => ({ t, type, fn });
  const all: { t: EventTarget; type: string; fn: unknown; entry: object }[] = [];
  EventTarget.prototype.addEventListener = function (type: string, fn: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) {
    const entry = keyOf(this, type, fn);
    const signal = typeof o === 'object' ? o.signal : undefined;
    // Window/document listeners come from the test runner itself; the chart only listens on its own nodes.
    if (!(this instanceof AbortSignal) && !(this instanceof Window) && !(this instanceof Document)) {
      live.listeners.add(entry);
      all.push({ t: this, type, fn, entry });
      signal?.addEventListener('abort', () => live.listeners.delete(entry));
    }
    return add.call(this, type, fn, o);
  };
  EventTarget.prototype.removeEventListener = function (type: string, fn: EventListenerOrEventListenerObject | null, o?: boolean | EventListenerOptions) {
    for (const a of all) if (a.t === this && a.type === type && a.fn === fn) live.listeners.delete(a.entry);
    return remove.call(this, type, fn, o);
  };
  const si = window.setInterval.bind(window);
  const ci = window.clearInterval.bind(window);
  window.setInterval = ((fn: TimerHandler, ms?: number) => { const id = si(fn, ms); live.intervals.add(id); return id; }) as typeof setInterval;
  window.clearInterval = ((id?: number) => { if (id !== undefined) live.intervals.delete(id); ci(id); }) as typeof clearInterval;
  const raf = window.requestAnimationFrame.bind(window);
  const caf = window.cancelAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => { const id = raf((t) => { live.frames.delete(id); cb(t); }); live.frames.add(id); return id; };
  window.cancelAnimationFrame = (id) => { live.frames.delete(id); caf(id); };
  const RO = window.ResizeObserver;
  window.ResizeObserver = class extends RO {
    constructor(cb: ResizeObserverCallback) { super(cb); live.observers.add(this); }
    override disconnect() { live.observers.delete(this); super.disconnect(); }
  };
};

const counts = () => {
  const p = (window as unknown as { __probe: Record<string, Set<unknown>> }).__probe;
  return { listeners: p.listeners.size, intervals: p.intervals.size, frames: p.frames.size, observers: p.observers.size };
};

test('plain <script> embed works and destroy() leaves nothing behind', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(probe);
  await page.goto('/embed.html?e2e');
  await expect(page.locator('#c canvas')).toHaveCount(2);

  const before = await page.evaluate(counts);
  expect(before.listeners).toBeGreaterThan(0);
  expect(before.intervals).toBe(1);
  expect(before.observers).toBe(1);

  // Interact so internal state (hover, frames) is active at destroy time.
  const box = (await page.locator('#c').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -300);

  await page.evaluate(() => (window as unknown as { __chart: { destroy(): void } }).__chart.destroy());
  const after = await page.evaluate(counts);
  expect(after).toEqual({ listeners: 0, intervals: 0, frames: 0, observers: 0 });
  await expect(page.locator('#c').locator('*')).toHaveCount(0);

  // Using a destroyed chart is an explicit error, not a silent no-op.
  const msg = await page.evaluate(() => {
    try {
      (window as unknown as { __chart: { setTimeframe(t: string): void } }).__chart.setTimeframe('5m');
      return 'no error';
    } catch (e) {
      return (e as Error).message;
    }
  });
  expect(msg).toBe('chart is destroyed');
  expect(errors).toEqual([]);
});

test('raw data is not exposed on window or in the DOM', async ({ page }) => {
  await page.goto('/embed.html?e2e');
  await expect(page.locator('#c canvas')).toHaveCount(2);
  const leaks = await page.evaluate(() => {
    const own = Object.keys(window).filter((k) => !k.startsWith('__'));
    const suspicious = own.filter((k) => {
      try {
        const v = (window as unknown as Record<string, unknown>)[k];
        return Array.isArray(v) && v.length > 50;
      } catch {
        return false;
      }
    });
    const attrs = [...document.querySelectorAll('#c *')].flatMap((e) => [...e.attributes].map((a) => a.value)).join(' ');
    return { suspicious, attrLength: attrs.length };
  });
  expect(leaks.suspicious).toEqual([]);
  // Fixed styles and ARIA attributes of the root, the canvases and the status region (about
  // 420 characters): a series in attributes would be thousands.
  expect(leaks.attrLength).toBeLessThan(600);
});

test('public API from a plain script: kline updates, series types, verdicts and stats', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/embed.html?e2e');
  await expect(page.locator('#c canvas')).toHaveCount(2);
  const r = await page.evaluate(() => {
    type C = {
      pushBars(u: object[]): string[];
      pushTrades(t: object[]): string[];
      setSeries(o: object): void;
      setTimeframe(t: string): void;
      stats(): { applied: number; duplicate: number; late: number; invalid: number; bars: number };
      describe(): { timeframe: string; range: { bars: number } | null; summary: { high: number } | null; feed: { stale: boolean } };
    };
    const chart = (window as unknown as { __chart: C }).__chart;
    const MIN = 60_000;
    const now = Math.floor(Date.now() / MIN) * MIN;
    const bar = { t: now, o: 100, h: 101, l: 99, c: 100.5, v: 5 };
    const verdicts = chart.pushBars([
      bar,
      bar, // duplicate
      { ...bar, c: 100.8, h: 101.2 }, // update of the same bar
      { ...bar, t: now - 5 * MIN, c: 98, o: 98, l: 97, h: 99 }, // late: an older bar
      { ...bar, h: 1 }, // invalid: high below low
    ]);
    chart.setSeries({ type: 'area', volume: false });
    chart.setSeries({ type: 'line' });
    chart.setTimeframe('4h');
    const trade = chart.pushTrades([{ seq: 1, t: now + 1000, p: 100.9, q: 1 }]);
    return { verdicts, trade, stats: chart.stats(), view: chart.describe() };
  });
  expect(r.verdicts).toEqual(['applied', 'duplicate', 'applied', 'late', 'invalid']);
  expect(r.trade).toEqual(['applied']);
  expect(r.stats).toMatchObject({ duplicate: 1, late: 1, invalid: 1 });
  // describe(): what an AI agent or a test harness reads instead of pixels.
  expect(r.view.timeframe).toBe('4h');
  expect(r.view.range?.bars).toBeGreaterThan(0);
  expect(r.view.summary?.high).toBeGreaterThan(0);
  expect(r.view.feed.stale).toBe(false);
  expect(errors).toEqual([]);
});

test('API contract after the review: copies, errors after destroy, safe options, any colour', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/embed.html?e2e');
  await expect(page.locator('#c canvas')).toHaveCount(2);
  const box = (await page.locator('#c').boundingBox())!;
  await page.evaluate(() => {
    type C = { on(e: string, f: (v: unknown) => void): () => void };
    const w = window as unknown as { __chart: C; __hovered?: { bar: { c: number } | null } };
    w.__chart.on('crosshair', (v) => {
      const x = v as { bar: { c: number } | null } | null;
      if (x?.bar) x.bar.c = -999; // a listener tries to change the data
      w.__hovered = x ?? undefined;
    });
  });
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  const r = await page.evaluate(() => {
    type C = {
      describe(): { hovered: { c: number } | null };
      setOptions(o: object): void;
      setSeries(o: object): void;
      setTimeframe(t: string): void;
      on(e: string, f: (v: unknown) => void): () => void;
      stats(): unknown;
      getTimeframe(): string;
      destroy(): void;
    };
    const chart = (window as unknown as { __chart: C }).__chart;
    const hovered = chart.describe().hovered;
    let badTz = 'no error';
    try {
      chart.setOptions({ timeZone: 'Not/AZone' });
    } catch (e) {
      badTz = (e as Error).name;
    }
    // The chart still works after the rejected option.
    chart.setOptions({ theme: { ...{ bg: '#fff', text: '#111', muted: '#666', grid: '#eee', up: 'rgb(0,150,0)', down: 'rgb(200,0,0)', volUp: 'rgba(0,150,0,.3)', volDown: 'rgba(200,0,0,.3)', crosshair: '#888', label: '#111', labelText: '#fff', gap: 'orange', stale: 'gray', accent: 'rgb(47, 91, 255)' } } });
    chart.setSeries({ type: 'area' });
    let tfEvents = 0;
    chart.on('timeframe', () => tfEvents++);
    chart.setTimeframe('1m'); // same as current: no event
    chart.setTimeframe('5m');
    chart.destroy();
    const after: string[] = [];
    for (const call of [() => chart.stats(), () => chart.getTimeframe(), () => chart.on('anchor', () => {})]) {
      try {
        call();
        after.push('no error');
      } catch (e) {
        after.push((e as Error).message);
      }
    }
    return { hovered, badTz, tfEvents, after };
  });
  expect(r.hovered?.c).not.toBe(-999); // the listener got a copy
  expect(r.badTz).toBe('RangeError');
  expect(r.tfEvents).toBe(1);
  expect(r.after).toEqual(['chart is destroyed', 'chart is destroyed', 'chart is destroyed']);
  expect(errors).toEqual([]);
});

test('resizing never shows a blank frame', async ({ page }) => {
  await page.goto('/embed.html?e2e');
  await expect(page.locator('#c canvas')).toHaveCount(2);
  const blank = await page.evaluate(async () => {
    const box = document.getElementById('c')!;
    const base = box.querySelector('canvas')!;
    const ink = () => {
      const d = base.getContext('2d')!.getImageData(0, 0, base.width, base.height).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 64) if (d[i] > 0) n++;
      return n;
    };
    let blanks = 0;
    for (let i = 0; i < 20; i++) {
      box.style.width = `${300 + (i % 5) * 120}px`;
      // Check at the next frame, before anything else could repaint.
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      if (ink() === 0) blanks++;
    }
    return blanks;
  });
  expect(blank).toBe(0);
});

test('two charts synced through the anchor event do not recurse', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/embed.html?e2e');
  await expect(page.locator('#c canvas')).toHaveCount(2);
  const r = await page.evaluate(() => {
    type C = { setHistory(b: object[], o?: object): void; setPercentAnchor(t: number | null): void; on(e: string, f: (v: unknown) => void): () => void };
    const api = (window as unknown as { MarketLabChart: { createChart(el: HTMLElement, o?: object): C } }).MarketLabChart;
    const a = (window as unknown as { __chart: C }).__chart;
    const el = document.createElement('div');
    el.style.cssText = 'width:400px;height:200px';
    document.body.appendChild(el);
    const b = api.createChart(el, { staleAfterSec: Infinity });
    const MIN = 60000;
    const t0 = Math.floor(Date.now() / MIN) * MIN - 200 * MIN;
    b.setHistory(Array.from({ length: 200 }, (_, i) => ({ t: t0 + i * MIN, o: 1, h: 2, l: 0.5, c: 1.5, v: 1 })));
    let events = 0;
    a.on('anchor', (t) => { events++; b.setPercentAnchor(t as number | null); });
    b.on('anchor', (t) => { events++; a.setPercentAnchor(t as number | null); });
    a.setPercentAnchor(t0 + 50 * MIN);
    return events;
  });
  expect(r).toBe(2); // a -> b, then b's echo stops because nothing changed
  expect(errors).toEqual([]);
});
