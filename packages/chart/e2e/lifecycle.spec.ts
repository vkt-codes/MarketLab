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
  await page.goto('/embed.html');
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
  await page.goto('/embed.html');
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
  expect(leaks.attrLength).toBeLessThan(400);
});
