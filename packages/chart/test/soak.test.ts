import { describe, expect, it } from 'vitest';
import { ChartModel, MINUTE, type Trade } from '../src/core/index.ts';

// A day of live trading (one trade per second) compressed into a test:
// every internal structure must stay within its bound, whatever the input.
describe('Soak: 24 h of live trades through the platform-free model', () => {
  it('stays bounded and fast with timeframe switches, gaps and duplicates', () => {
    const maxBars = 1000; // below 1440 minutes of a day: trimming must kick in
    const m = new ChartModel({ maxBars });
    m.setLayout({ width: 1200, height: 600, axisRight: 64, axisBottom: 28 });
    const t0 = Date.UTC(2026, 11, 13);
    m.setHistory([], 0);
    const tfs = ['1m', '5m', '15m', '1h'] as const;
    let seq = 0;
    let price = 100;
    const started = performance.now();
    let worstMs = 0;
    for (let s = 0; s < 86_400; s++) {
      price *= 1 + Math.sin(s / 97) * 0.0003;
      const tr: Trade = { seq: ++seq, t: t0 + s * 1000, p: price, q: 1 };
      const a = performance.now();
      m.applyTrade(tr, tr.t);
      if (s % 7 === 0) m.applyTrade(tr, tr.t); // duplicate
      if (s % 3600 === 0) m.setTimeframe(tfs[(s / 3600) % 4]);
      if (s % 60 === 0) m.frame(tr.t); // what the renderer would ask for
      worstMs = Math.max(worstMs, performance.now() - a);
    }
    const total = performance.now() - started;
    const series = m.series as unknown as { bars: unknown[]; firstT: unknown[]; lastT: unknown[]; ticks: unknown[]; seen: Set<number>; missing: Set<number>; changes: unknown[] };
    expect(series.bars.length).toBe(maxBars);
    expect(series.firstT.length).toBe(series.bars.length);
    expect(series.lastT.length).toBe(series.bars.length);
    expect(series.ticks.length).toBeLessThanOrEqual(5000);
    expect(series.seen.size).toBeLessThanOrEqual(15_000);
    expect(series.missing.size).toBe(0);
    expect(series.changes.length).toBeLessThanOrEqual(512);
    expect(m.stats().duplicate).toBe(Math.ceil(86_400 / 7));
    // 86 400 trades + 12 343 duplicates + 1 440 frames: generous ceiling for slow CI machines.
    expect(total).toBeLessThan(5000);
    console.log(`soak: ${total.toFixed(0)} ms total, worst single step ${worstMs.toFixed(2)} ms, bars ${series.bars.length}`);
    expect(m.bars().length).toBeGreaterThan(0);
    expect(m.bars()[0].t % MINUTE).toBe(0);
  });
});
