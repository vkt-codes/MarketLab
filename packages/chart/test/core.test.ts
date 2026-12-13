import { describe, expect, it } from 'vitest';
import { aggregate, ChartModel, findGaps, MAX_SPACING, MINUTE, PriceScale as PS, TIMEFRAMES, niceStep, PriceScale, Series, TimeframeView, TimeScale, type Bar, type Trade } from '../src/core/index.ts';

const T0 = Date.UTC(2026, 11, 13, 12, 0);
const bar = (i: number, c = 100 + i): Bar => ({ t: T0 + i * MINUTE, o: c, h: c + 1, l: c - 1, c, v: 10 });
const history = (n: number) => Array.from({ length: n }, (_, i) => bar(i));
const trade = (seq: number, sec: number, p: number, q = 1): Trade => ({ seq, t: T0 + sec * 1000, p, q });

function shuffle<T>(a: T[], seed: number): T[] {
  const r = [...a];
  let s = seed;
  for (let i = r.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
}

describe('Series: live update rules', () => {
  it('builds bars from trades: open first, close last, high/low, volume', () => {
    const s = new Series({ interval: MINUTE });
    s.applyTrade(trade(1, 1, 10));
    s.applyTrade(trade(2, 20, 12));
    s.applyTrade(trade(3, 40, 9));
    s.applyTrade(trade(4, 59, 11));
    expect(s.all()).toEqual([{ t: T0, o: 10, h: 12, l: 9, c: 11, v: 4 }]);
  });

  it('ignores duplicates by seq and counts them', () => {
    const s = new Series({ interval: MINUTE });
    expect(s.applyTrade(trade(1, 1, 10))).toBe('applied');
    expect(s.applyTrade(trade(1, 1, 10))).toBe('duplicate');
    expect(s.last()?.v).toBe(1);
    expect(s.stats.duplicate).toBe(1);
  });

  it('treats trades already in history (seq <= lastSeq) as duplicates', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(history(3), 100);
    expect(s.applyTrade(trade(100, 130, 999))).toBe('duplicate');
    expect(s.applyTrade(trade(101, 130, 103))).toBe('applied');
  });

  it('result does not depend on arrival order (out-of-order trades)', () => {
    const trades: Trade[] = [];
    for (let i = 0; i < 300; i++) trades.push(trade(i + 1, i, 100 + Math.sin(i / 7) * 5, (i % 5) + 1));
    const ref = new Series({ interval: MINUTE });
    trades.forEach((t) => ref.applyTrade(t));
    for (const seed of [1, 7, 42, 1234]) {
      const s = new Series({ interval: MINUTE });
      shuffle(trades, seed).forEach((t) => s.applyTrade(t));
      expect(s.all()).toEqual(ref.all());
      expect(s.seqGaps()).toEqual([]);
    }
  });

  it('is order-independent also when trades share a timestamp (ties broken by seq)', () => {
    // Bursts: 5 trades per millisecond-identical timestamp, different prices.
    const trades: Trade[] = [];
    let seq = 0;
    for (let k = 0; k < 60; k++) for (let j = 0; j < 5; j++) trades.push({ seq: ++seq, t: T0 + k * 2000, p: 100 + ((seq * 7919) % 97) / 10, q: 1 });
    const ref = new Series({ interval: MINUTE });
    trades.forEach((t) => ref.applyTrade(t));
    for (const seed of [3, 11, 99, 2024]) {
      const s = new Series({ interval: MINUTE });
      shuffle(trades, seed).forEach((t) => s.applyTrade(t));
      expect(s.all()).toEqual(ref.all());
    }
    // Open is the first trade of the first timestamp, close the last trade of the last one.
    expect(ref.at(0)?.o).toBe(trades[0].p);
    expect(ref.at(0)?.c).toBe(trades[29 * 5 + 4].p);
  });

    it('marks late trades and reports seq gaps until filled', () => {
    const s = new Series({ interval: MINUTE });
    s.applyTrade(trade(1, 1, 10));
    s.applyTrade(trade(5, 5, 10));
    expect(s.seqGaps()).toEqual([{ from: 2, to: 4 }]);
    expect(s.confirmedSeq).toBe(1);
    expect(s.applyTrade(trade(3, 3, 10))).toBe('late');
    expect(s.seqGaps()).toEqual([{ from: 2, to: 2 }, { from: 4, to: 4 }]);
    s.mergeBars([], 5);
    expect(s.seqGaps()).toEqual([]);
    expect(s.confirmedSeq).toBe(5);
  });

  it('rejects invalid and stale trades without throwing', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(history(5));
    expect(s.applyTrade({ seq: 1, t: T0, p: Number.NaN, q: 1 })).toBe('invalid');
    expect(s.applyTrade({ seq: 2, t: T0, p: 10, q: -1 })).toBe('invalid');
    expect(s.applyTrade({ seq: 3.5, t: T0, p: 10, q: 1 })).toBe('invalid');
    expect(s.applyTrade(trade(4, -3600, 10))).toBe('stale');
    expect(s.length).toBe(5);
  });

  it('a trade inside a missing interval creates the bar there', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory([bar(0), bar(1), bar(5)]);
    s.applyTrade(trade(1, 3 * 60 + 5, 50));
    expect(s.all().map((b) => (b.t - T0) / MINUTE)).toEqual([0, 1, 3, 5]);
  });

  it('merge is idempotent, replaces corrected bars and counts revisions', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(history(5));
    expect(s.mergeBars(history(5))).toBe(0);
    const fixed = { ...bar(2), c: 50, l: 49, o: 50 };
    expect(s.mergeBars([fixed, bar(7)])).toBe(2);
    expect(s.at(2)).toEqual(fixed);
    expect(s.stats.revised).toBe(1);
    expect(s.revisedTime(fixed.t)).toBeDefined();
    expect(s.length).toBe(6);
  });

  it('a backfill catching up on the forming bar is not a correction; older bars are', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(history(5), 0);
    // The server's newest bar is ahead of ours (trades in flight): silent.
    expect(s.mergeBars([{ ...bar(4), c: 105, h: 106 }], 10)).toBe(1);
    expect(s.stats.revised).toBe(0);
    // A changed closed bar in the same kind of merge is a real correction.
    expect(s.mergeBars([{ ...bar(2), l: 90 }], 11)).toBe(1);
    expect(s.stats.revised).toBe(1);
  });

    it('a volume-only change is a silent fill, not a correction', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory([{ ...bar(0), v: 0 }]);
    expect(s.mergeBars([bar(0)])).toBe(1);
    expect(s.at(0)?.v).toBe(10);
    expect(s.stats.revised).toBe(0);
    expect(s.lastRevised).toEqual([]);
  });

  it('sanitizes history: drops broken bars, sorts, aligns, de-duplicates', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory([bar(2), { ...bar(1), h: 0 }, { ...bar(0), t: T0 + 5 }, bar(2, 7)]);
    expect(s.all()).toEqual([bar(0), bar(2, 7)]);
  });

  it('keeps memory bounded: bars, ticks and seq memory', () => {
    const s = new Series({ interval: 1000, maxBars: 100, maxTicks: 50, seqWindow: 200 });
    for (let i = 1; i <= 5000; i++) s.applyTrade({ seq: i, t: T0 + i * 1000, p: 100, q: 1 });
    expect(s.length).toBe(100);
    expect(s.ticksIn(0, Infinity).length).toBe(50);
    expect(s.applyTrade({ seq: 10, t: T0 + 4999_000, p: 1, q: 1 })).toBe('duplicate');
  });
});

describe('Series: whole-bar updates (kline feeds)', () => {
  it('replaces the bar at its time; identical update is a duplicate; older bar is late', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(history(5));
    expect(s.applyBar({ ...bar(5), c: 110, h: 111 })).toBe('applied');
    expect(s.length).toBe(6);
    expect(s.applyBar({ ...bar(5), c: 110, h: 111 })).toBe('duplicate');
    expect(s.applyBar({ ...bar(5), c: 112, h: 113 })).toBe('applied');
    expect(s.last()?.c).toBe(112);
    expect(s.applyBar({ ...bar(2), c: 50, l: 49, o: 50 })).toBe('late');
    expect(s.at(2)?.c).toBe(50);
  });

  it('with seq, an older version of the same bar never rolls it back', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(history(3));
    expect(s.applyBar({ ...bar(3), c: 104, v: 30, seq: 2 })).toBe('applied');
    expect(s.applyBar({ ...bar(3), c: 103, v: 10, seq: 1 })).toBe('stale');
    expect(s.applyBar({ ...bar(3), c: 104, v: 30, seq: 2 })).toBe('duplicate');
    expect(s.last()).toMatchObject({ c: 104, v: 30 });
  });

  it('rejects broken bars and bars before the history start', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(history(3));
    expect(s.applyBar({ ...bar(4), h: 0 })).toBe('invalid');
    expect(s.applyBar({ ...bar(4), seq: 1.5 })).toBe('invalid');
    expect(s.applyBar(bar(-10))).toBe('stale');
    expect(s.length).toBe(3);
  });

  it('aggregates into higher timeframes like trades do', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(history(15), 0);
    const v = new TimeframeView(s, 15 * MINUTE);
    v.get();
    s.applyBar({ ...bar(15), h: 200 });
    expect(v.get()).toEqual(aggregate(s.all(), 15 * MINUTE));
  });
});

describe('Timeframe aggregation', () => {
  it('aggregates OHLCV correctly', () => {
    const b = history(10);
    const out = aggregate(b, 5 * MINUTE);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ t: T0, o: 100, h: 105, l: 99, c: 104, v: 50 });
  });

  it('incremental view equals a full rebuild after live and late updates', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(history(60), 0);
    const view = new TimeframeView(s, 15 * MINUTE);
    view.get();
    let seq = 1;
    for (let i = 0; i < 400; i++) s.applyTrade(trade(seq++, 3600 + i * 3, 100 + (i % 17)));
    view.get();
    s.applyTrade(trade(seq + 50, 3600 + 10, 300));
    s.mergeBars([{ ...bar(3), h: 500 }]);
    expect(view.get()).toEqual(aggregate(s.all(), 15 * MINUTE));
  });

  it('4h and 1d buckets are aligned to UTC', () => {
    const day = Date.UTC(2026, 11, 13);
    const base = Array.from({ length: 2 * 1440 }, (_, i) => ({ t: day - 1440 * MINUTE + i * MINUTE, o: 1, h: 2, l: 0.5, c: 1.5, v: 1 }));
    const d1 = aggregate(base, TIMEFRAMES['1d']);
    expect(d1.map((b) => b.t)).toEqual([day - 86_400_000, day]);
    expect(d1[0].v).toBe(1440);
    const h4 = aggregate(base, TIMEFRAMES['4h']);
    expect(h4).toHaveLength(12);
    expect(new Date(h4[1].t).getUTCHours()).toBe(4);
  });

    it('finds missing intervals', () => {
    const g = findGaps([bar(0), bar(1), bar(4)], MINUTE);
    expect(g).toEqual([{ from: T0 + 2 * MINUTE, to: T0 + 4 * MINUTE, missing: 2 }]);
  });
});

describe('Time scale', () => {
  const ts = () => Object.assign(new TimeScale(), { width: 800, spacing: 10, rightOffset: 0 });

  it('zoom keeps the bar under the cursor in place', () => {
    const s = ts();
    const before = s.index(300, 999);
    s.zoom(2, 300, 999);
    expect(s.spacing).toBe(20);
    expect(s.index(300, 999)).toBeCloseTo(before, 9);
  });

  it('zoom is clamped and ignores garbage', () => {
    const s = ts();
    s.zoom(1000, 400, 999);
    expect(s.spacing).toBe(MAX_SPACING);
    s.zoom(Number.NaN, 400, 999);
    s.zoom(0, 400, 999);
    expect(s.spacing).toBe(MAX_SPACING);
  });

  it('zoom out stops where all data fits the width', () => {
    const s = ts();
    s.spacing = 60;
    for (let i = 0; i < 50; i++) s.zoom(0.5, 400, 19); // 20 bars only
    expect(s.spacing).toBeCloseTo(800 / (20 + 3), 6);
    expect(s.visible(19)).toEqual({ from: 0, to: 19 });
    // Already below the floor (e.g. fewer bars after a switch): zoom out does not jump.
    s.spacing = 10;
    s.zoom(0.5, 400, 19);
    expect(s.spacing).toBe(10);
    // With lots of data the floor is the global minimum.
    for (let i = 0; i < 50; i++) s.zoom(0.5, 400, 9999);
    expect(s.spacing).toBe(2);
  });

  it('zooming in still works after hitting the floor', () => {
    const s = ts();
    s.spacing = 60;
    for (let i = 0; i < 20; i++) s.zoom(0.5, 400, 19);
    const floor = s.spacing;
    s.zoom(1.5, 400, 19);
    expect(s.spacing).toBeCloseTo(floor * 1.5, 6);
  });

    it('appending while looking at the past does not move the view', () => {
    const s = ts();
    s.pan(500, 999);
    const x = s.x(900, 999);
    s.onAppend(1, 1000);
    expect(s.x(900, 1000)).toBeCloseTo(x, 9);
  });

  it('appending at the live edge scrolls with the data', () => {
    const s = ts();
    const x = s.x(999, 999);
    s.onAppend(1, 1000);
    expect(s.x(1000, 1000)).toBeCloseTo(x, 9);
  });

  it('cannot pan everything off screen', () => {
    const s = ts();
    s.pan(1e9, 999);
    expect(s.visible(999)).not.toBeNull();
    s.pan(-1e9, 999);
    expect(s.visible(999)).not.toBeNull();
  });

  it('visible range for empty data is null', () => {
    expect(ts().visible(-1)).toBeNull();
  });
});

describe('Price scale', () => {
  it('maps price to y and back', () => {
    const p = Object.assign(new PriceScale(), { height: 400 });
    p.fit(history(10), 0, 9);
    expect(p.price(p.y(103.7))).toBeCloseTo(103.7, 9);
    expect(p.y(p.max)).toBeLessThan(p.y(p.min));
  });

  it('flat data does not divide by zero', () => {
    const p = Object.assign(new PriceScale(), { height: 400 });
    p.fit([{ t: 0, o: 5, h: 5, l: 5, c: 5, v: 0 }], 0, 0);
    expect(Number.isFinite(p.y(5))).toBe(true);
    expect(p.ticks().length).toBeGreaterThan(0);
  });

  it('percent mode is anchored at the chosen price', () => {
    const p = Object.assign(new PriceScale(), { height: 400, anchor: 100 });
    p.fit(history(20), 0, 19);
    expect(p.display(110)).toBeCloseTo(10, 9);
    for (const t of p.ticks()) expect(p.display(t.price)).toBeCloseTo(t.value, 6);
  });

  it('nice steps', () => {
    expect([0.13, 1.7, 4, 7, 130].map(niceStep)).toEqual([0.2, 2, 5, 10, 200]);
  });
});

describe('ChartModel (platform-free, no DOM)', () => {
  const model = (n = 120) => {
    const m = new ChartModel();
    m.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    m.setHistory(history(n), 0);
    return m;
  };

  it('describe(): visible range, summary, gaps, feed health, as plain JSON copies', () => {
    const m = new ChartModel({ staleAfter: 5000 });
    m.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    m.setHistory([...history(50), ...history(60).slice(55)], 0);
    const d = m.describe(T0);
    expect(d.timeframe).toBe('1m');
    expect(d.range?.to).toBe(T0 + 59 * MINUTE);
    const r = d.range!;
    const vis = m.bars().filter((b) => b.t >= r.from && b.t <= r.to);
    expect(r.bars).toBe(vis.length);
    expect(d.summary).toMatchObject({ open: vis[0].o, close: vis[vis.length - 1].c, high: Math.max(...vis.map((b) => b.h)), low: Math.min(...vis.map((b) => b.l)) });
    expect(d.summary!.changePct).toBeCloseTo(((vis[vis.length - 1].c - vis[0].o) / vis[0].o) * 100, 9);
    expect(d.gaps).toEqual([{ from: T0 + 50 * MINUTE, to: T0 + 55 * MINUTE, missing: 5 }]);
    expect(d.feed).toMatchObject({ stale: false, msSinceLastEvent: null, lostUpdates: 0 });
    expect(d.atLiveEdge).toBe(true);
    // It is JSON-safe and does not hand out internal objects.
    expect(JSON.parse(JSON.stringify(d))).toEqual(d);
    d.last!.c = -1;
    expect(m.bars()[m.bars().length - 1].c).not.toBe(-1);
  });

  it('describe() on an empty chart', () => {
    const m = new ChartModel();
    m.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    expect(m.describe(T0)).toMatchObject({ range: null, summary: null, last: null, gaps: [] });
  });

    it('Frame is the whole renderer contract: plain, finite, JSON-safe data (what a Flutter painter would get)', () => {
    // Runs in Node: no window, document or canvas exist here.
    expect(typeof (globalThis as { document?: unknown }).document).toBe('undefined');
    const m = new ChartModel();
    m.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    m.setHistory([...history(50), ...history(60).slice(55)], 0);
    m.applyTrade(trade(1, 3600, 120), T0);
    m.setPointer({ x: 300, y: 150 });
    m.anchorAtX(200);
    const f = m.frame(T0 + 1000);
    expect(JSON.parse(JSON.stringify(f))).toEqual(f);
    const walk = (v: unknown, path: string): void => {
      if (v === null) return;
      if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}[${i}]`));
      if (typeof v === 'object') {
        expect(Object.getPrototypeOf(v), path).toBe(Object.prototype); // no class instances
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, `${path}.${k}`);
        return;
      }
      expect(['number', 'string', 'boolean'], path).toContain(typeof v);
      if (typeof v === 'number') expect(Number.isFinite(v), path).toBe(true);
    };
    walk(f, 'frame');
    expect(f.candles.length).toBeGreaterThan(0);
    expect(f.gaps.length).toBe(1);
    expect(f.crosshair?.bar).not.toBeNull();
    expect(f.anchor).not.toBeNull();
  });

    it('renders only the visible range: frame size and cost do not grow with history', () => {
    const build = (n: number) => {
      const m = new ChartModel({ maxBars: 60_000 });
      m.setLayout({ width: 1200, height: 600, axisRight: 64, axisBottom: 28 });
      const t0 = T0 - n * MINUTE;
      // A gap on screen and a percent anchor exercise every per-frame lookup.
      const bars = Array.from({ length: n }, (_, i) => ({ t: t0 + i * MINUTE, o: 100, h: 101, l: 99, c: 100 + Math.sin(i / 50), v: 1 }));
      bars.splice(n - 40, 3);
      m.setHistory(bars, 0);
      m.anchorAtX(600);
      return m;
    };
    const small = build(1_000);
    const big = build(50_000);
    const fs = small.frame(T0);
    const fb = big.frame(T0);
    // Only what fits on screen is in the frame, whatever the history length.
    const fits = Math.ceil(big.time.width / big.time.spacing) + 2;
    expect(fb.candles.length).toBeLessThanOrEqual(fits);
    expect(fb.candles.length).toBe(fs.candles.length);
    expect(fb.gaps).toHaveLength(1);
    expect(fb.anchor).not.toBeNull();
    // And building a frame costs the same for 1k and 50k bars of history.
    const time = (m: ChartModel) => {
      const a = performance.now();
      for (let i = 0; i < 200; i++) m.frame(T0 + i);
      return performance.now() - a;
    };
    time(small);
    time(big); // warm up
    const ts = time(small);
    const tb = time(big);
    expect(tb).toBeLessThan(ts * 3 + 5);
  });

    it('feature C: percent mode anchored at the clicked bar reads 0% there', () => {
    const m = model();
    const f0 = m.frame(T0);
    const c = f0.candles[f0.candles.length - 10];
    m.anchorAtX(c.x);
    const f = m.frame(T0);
    expect(f.percent).toBe(true);
    expect(f.anchor?.x).toBeCloseTo(c.x, 6);
    const anchorBar = m.bars().find((b) => b.t === m.anchorTime)!;
    expect(m.price.display(anchorBar.c)).toBeCloseTo(0, 9);
    m.anchorAtX(null);
    expect(m.frame(T0).percent).toBe(false);
  });

  it('feature A: gaps on screen and the stale flag come out in the frame', () => {
    const m = new ChartModel({ staleAfter: 5000 });
    m.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    m.setHistory([...history(50), ...history(60).slice(55)], 0);
    const now = T0 + 60 * MINUTE;
    m.applyTrade(trade(1, 60 * 60, 120), now);
    const fresh = m.frame(now + 1000);
    expect(fresh.gaps).toHaveLength(1);
    expect(fresh.gaps[0].missing).toBe(5);
    expect(fresh.stale).toBe(false);
    expect(m.frame(now + 6000).stale).toBe(true);
  });

  it('feature B: intra-bar path from base bars inside a 15m bar', () => {
    const m = model(120);
    m.setTimeframe('15m');
    const bar = m.bars()[2];
    const p = m.intraPath(bar);
    expect(p.source).toBe('bars');
    expect(p.points.length).toBe(16);
    expect(p.points[p.points.length - 1].p).toBe(bar.c);
  });

  it('1d with a week of data: zoom in, then zoom out returns exactly to the start (phone and desktop widths)', () => {
    for (const width of [412, 1280, 2560]) {
      const m = new ChartModel();
      m.setLayout({ width, height: 500, axisRight: 64, axisBottom: 28 });
      const t0 = Math.floor(T0 / MINUTE) * MINUTE - 7 * 1440 * MINUTE;
      m.setHistory(Array.from({ length: 7 * 1440 }, (_, i) => ({ t: t0 + i * MINUTE, o: 1, h: 2, l: 0.5, c: 1.5, v: 1 })), 0);
      m.setTimeframe('1d');
      const start = m.time.spacing;
      const startOffset = m.time.rightOffset;
      m.zoom(1.5, 200);
      // On a huge screen a week of daily bars already sits at the max size: nothing to zoom into.
      if (start < MAX_SPACING) expect(m.time.spacing, `zoom in at ${width}px`).toBeGreaterThan(start);
      else expect(m.time.spacing).toBe(MAX_SPACING);
      m.pan(-40);
      for (let i = 0; i < 10; i++) m.zoom(0.67, 200);
      expect(m.time.spacing, `zoom out at ${width}px`).toBeCloseTo(start, 6);
      // Same view as at the start, not shifted by where the zoom was anchored.
      expect(m.time.rightOffset).toBeCloseTo(startOffset, 6);
      expect(m.frame(T0).candles.length).toBe(m.bars().length);
    }
  });

    it('1d switched to with 2 days loaded keeps showing all bars as older history arrives', () => {
    const m = new ChartModel();
    m.setLayout({ width: 1280, height: 500, axisRight: 64, axisBottom: 28 });
    const now = Math.floor(T0 / MINUTE) * MINUTE;
    const mk = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ t: from + i * MINUTE, o: 1, h: 2, l: 0.5, c: 1.5, v: 1 }));
    m.setHistory(mk(now - 1500 * MINUTE, 1500), 0);
    m.setTimeframe('1d');
    m.mergeBars(mk(now - 7 * 1440 * MINUTE, 7 * 1440 - 1500), undefined, T0);
    expect(m.frame(T0).candles.length).toBe(m.bars().length);
    // A zoomed-in view is left alone when history arrives.
    m.zoom(2, 600);
    const s = m.time.spacing;
    m.mergeBars(mk(now - 8 * 1440 * MINUTE, 1440), undefined, T0);
    expect(m.time.spacing).toBe(s);
  });

    it('timeframe switch keeps the same moment at the right edge when looking at the past', () => {
    const m = model(600);
    m.pan(2000);
    const before = m.frame(T0);
    const rightT = m.bars()[Math.min(m.bars().length - 1, Math.round(m.time.index(before.plot.w, m.bars().length - 1)))].t;
    m.setTimeframe('5m');
    const after = m.frame(T0);
    const rightT2 = m.bars()[Math.min(m.bars().length - 1, Math.round(m.time.index(after.plot.w, m.bars().length - 1)))].t;
    expect(Math.abs(rightT2 - rightT)).toBeLessThanOrEqual(5 * MINUTE);
  });
});

describe('Review fixes (independent review, 2026-12-13)', () => {
  const mk = (from: number, n: number, step = MINUTE) => Array.from({ length: n }, (_, i) => ({ t: from + i * step, o: 100, h: 101, l: 99, c: 100.5, v: 1 }));

  it('price ticks: a float-noise range cannot hang the frame', () => {
    const p = Object.assign(new PS(), { height: 360 });
    p.fit([{ t: 0, o: 0.3, h: 0.1 + 0.2, l: 0.3, c: 0.3, v: 0 }], 0, 0);
    const ticks = p.ticks();
    expect(ticks.length).toBeGreaterThan(0);
    expect(ticks.length).toBeLessThan(20);
  });

  it('aggregation stays incremental when history does not start on a bucket boundary', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(mk(T0 + 7 * MINUTE, 200), 0); // starts at 12:07
    const v = new TimeframeView(s, 15 * MINUTE);
    v.get();
    expect(v.fullRebuilds).toBe(1);
    for (let i = 1; i <= 50; i++) {
      s.applyTrade({ seq: i, t: T0 + 207 * MINUTE + i * 1000, p: 100 + i / 100, q: 1 });
      v.get();
    }
    expect(v.fullRebuilds).toBe(1); // 50 updates, no full rebuild
    expect(v.get()).toEqual(aggregate(s.all(), 15 * MINUTE));
  });

  it('percent anchor survives a timeframe switch (snapped to the containing bar)', () => {
    const m = new ChartModel();
    m.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    m.setHistory(mk(T0, 300), 0);
    m.setAnchorTime(T0 + 37 * MINUTE);
    m.setTimeframe('15m');
    const f = m.frame(T0);
    expect(f.percent).toBe(true);
    expect(m.anchorTime).toBe(T0 + 37 * MINUTE); // the time the user chose is kept
    expect(m.describe(T0).percentAnchor).toBe(T0 + 30 * MINUTE); // the 15m bar containing it
    expect(m.price.display(f.anchor!.price)).toBeCloseTo(0, 9);
    // An anchor with no bar (inside a gap) is not shown as percent.
    const g = new ChartModel();
    g.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    g.setHistory([...mk(T0, 10), ...mk(T0 + 20 * MINUTE, 10)], 0);
    g.setAnchorTime(T0 + 15 * MINUTE);
    expect(g.frame(T0).percent).toBe(false);
    expect(g.describe(T0).percentAnchor).toBeNull();
  });

  it('revisedFor: 0 records nothing and does not animate forever', () => {
    const m = new ChartModel({ revisedFor: 0 });
    m.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    m.setHistory(mk(T0, 10), 0);
    m.mergeBars([{ ...mk(T0, 1)[0], c: 90, l: 89 }], undefined, T0);
    expect(m.animating(T0)).toBe(false);
  });

  it('lost-seq memory stays bounded under big jumps', () => {
    const s = new Series({ interval: MINUTE, seqWindow: 1000 });
    for (let i = 1; i <= 3000; i++) s.applyTrade({ seq: i * 100, t: T0 + i * 10, p: 100, q: 1 });
    const missing = (s as unknown as { missing: Set<number> }).missing;
    expect(missing.size).toBeLessThanOrEqual(2 * 1000);
  });

  it('visible range: a bar that only touches the edge is not "on screen"', () => {
    const ts = Object.assign(new TimeScale(), { width: 800, spacing: 10, rightOffset: 0 });
    expect(ts.visible(99)).toEqual({ from: 20, to: 99 });
    for (const i of [20, 99]) {
      const x = ts.x(i, 99);
      expect(x + 5).toBeGreaterThan(0);
      expect(x - 5).toBeLessThan(800);
    }
  });

  it('narrow plots keep at least three bars and the live edge', () => {
    const ts = Object.assign(new TimeScale(), { width: 280, spacing: 8, rightOffset: 3 });
    // Zoom in at the newest bar: it must stay on screen however far we zoom.
    for (let i = 0; i < 30; i++) ts.zoom(1.5, ts.x(999, 999), 999);
    expect(ts.spacing).toBeLessThanOrEqual(280 / 3);
    expect(ts.following()).toBe(true);
    const x = ts.x(999, 999);
    expect(x).toBeGreaterThan(0);
    expect(x).toBeLessThan(280);
  });

  it('duplicates do not count as a live feed; future timestamps are invalid', () => {
    const m = new ChartModel({ staleAfter: 5000 });
    m.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    const now = T0 + 11 * MINUTE;
    m.setHistory(mk(T0, 10), 100); // e.g. a client that saw seq 100 before the server restarted
    expect(m.applyTrade({ seq: 5, t: T0 + 10 * MINUTE, p: 100, q: 1 }, now)).toBe('duplicate');
    expect(m.frame(now + 6000).staleMs).toBeNull(); // a replay is not a live event
    expect(m.applyTrade({ seq: 101, t: T0 + 10 * MINUTE, p: 100, q: 1 }, now)).toBe('applied');
    expect(m.frame(now + 6000).stale).toBe(true);
    expect(m.applyTrade({ seq: 102, t: now + 60 * MINUTE, p: 100, q: 1 }, now)).toBe('invalid');
    expect(m.applyBar({ ...mk(now + 60 * MINUTE, 1)[0] }, now)).toBe('invalid');
  });

  it('at the memory cap the chart stops asking for older history', () => {
    const m = new ChartModel({ maxBars: 100 });
    m.setLayout({ width: 1200, height: 400, axisRight: 60, axisBottom: 28 });
    m.setHistory(mk(T0, 100), 0);
    m.setTimeframe('1h'); // everything on screen, left edge visible
    expect(m.needsOlder()).toBe(false);
  });
});

describe('Review round 2 fixes', () => {
  const mk = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ t: from + i * MINUTE, o: 100, h: 101, l: 99, c: 100.5, v: 1 }));
  const model = () => {
    const m = new ChartModel({ staleAfter: 5000 });
    m.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    return m;
  };

  it('pointer on the left half of a bar picks that bar, not its neighbour', () => {
    const m = model();
    m.setHistory(mk(T0, 200), 0);
    const f = m.frame(T0);
    const c = f.candles[f.candles.length - 5];
    m.setPointer({ x: c.x - f.spacing * 0.4, y: 100 }); // left half
    const left = m.frame(T0).crosshair!.bar!.t;
    m.setPointer({ x: c.x + f.spacing * 0.4, y: 100 }); // right half
    const right = m.frame(T0).crosshair!.bar!.t;
    expect(left).toBe(right);
  });

  it('a correction followed by an empty history does not animate forever', () => {
    const m = model();
    m.setHistory(mk(T0, 10), 0);
    m.mergeBars([{ ...mk(T0, 1)[0], c: 90, l: 89 }], undefined, T0);
    m.setHistory([], 0);
    expect(m.animating(T0)).toBe(false);
  });

  it('with no live event at all after history, the feed shows as stale', () => {
    const m = model();
    m.setHistory(mk(T0, 10), 0, T0);
    expect(m.frame(T0 + 1000).stale).toBe(false);
    expect(m.frame(T0 + 6000).stale).toBe(true);
  });

  it('a narrower plot (phone rotated) lowers the bar spacing to the new maximum', () => {
    const m = model();
    m.setLayout({ width: 1280, height: 400, axisRight: 60, axisBottom: 28 });
    m.setHistory(mk(T0, 5), 0);
    for (let i = 0; i < 20; i++) m.zoom(1.5, 600);
    m.setLayout({ width: 412, height: 400, axisRight: 60, axisBottom: 28 });
    expect(m.time.spacing).toBeLessThanOrEqual((412 - 60) / 3 + 1e-9);
    const before = m.time.spacing;
    m.zoom(1.5, 100);
    expect(m.time.spacing).toBeGreaterThanOrEqual(before - 1e-9); // zoom in never zooms out
  });

  it('an anchor bar with price 0 does not switch to percent mode', () => {
    const m = model();
    m.setHistory([...mk(T0, 5), { t: T0 + 5 * MINUTE, o: 0, h: 0, l: 0, c: 0, v: 1 }], 0);
    m.setAnchorTime(T0 + 5 * MINUTE);
    expect(m.frame(T0).percent).toBe(false);
  });
});

describe('Review round 2, smaller items', () => {
  const mk = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ t: from + i * MINUTE, o: 100, h: 101, l: 99, c: 100.5, v: 1 }));
  const model = () => {
    const m = new ChartModel({ staleAfter: 5000 });
    m.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    return m;
  };

  it('null and non-object input gives a verdict, never a throw', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(history(3), 0);
    expect(s.applyTrade(null as unknown as Trade)).toBe('invalid');
    expect(s.applyTrade(42 as unknown as Trade)).toBe('invalid');
    expect(s.applyBar(null as unknown as Bar)).toBe('invalid');
    expect(s.setHistory([null, bar(0), undefined, 'x'] as unknown as Bar[], 0)).toBe(1);
    expect(s.mergeBars([null, bar(1)] as unknown as Bar[])).toBe(1);
    expect(s.stats.invalid).toBe(3);
  });

  it('a device clock running behind is corrected by the server time from heartbeat', () => {
    const m = model();
    const serverNow = T0 + 10 * MINUTE;
    const deviceNow = serverNow - 5 * MINUTE; // device clock 5 minutes slow
    m.setHistory(mk(T0, 10), 0, deviceNow);
    expect(m.applyTrade({ seq: 1, t: serverNow, p: 100, q: 1 }, deviceNow)).toBe('invalid');
    m.heartbeat(deviceNow, serverNow);
    expect(m.applyTrade({ seq: 2, t: serverNow, p: 100, q: 1 }, deviceNow)).toBe('applied');
    // Still rejects what is in the future for the server too.
    expect(m.applyTrade({ seq: 3, t: serverNow + 10 * MINUTE, p: 100, q: 1 }, deviceNow)).toBe('invalid');
  });

  it('an absurd server time is ignored', () => {
    const m = model();
    const now = T0 + 10 * MINUTE;
    m.setHistory(mk(T0, 10), 0, now);
    m.heartbeat(now, now + 400 * 24 * 3_600_000);
    m.heartbeat(now, Number.NaN);
    expect(m.applyTrade({ seq: 1, t: now + 60 * MINUTE, p: 100, q: 1 }, now)).toBe('invalid');
  });

  it('lostUpdates counts every missing seq; seqGaps is cached but returns fresh copies', () => {
    const m = model();
    m.setHistory(mk(T0, 10), 10, T0);
    const now = T0 + 9 * MINUTE;
    for (const seq of [11, 15, 16, 20]) m.applyTrade({ seq, t: now, p: 100, q: 1 }, now);
    expect(m.frame(now).lostUpdates).toBe(3 + 3); // 12-14, 17-19
    const a = m.series.seqGaps();
    expect(a).toEqual([{ from: 12, to: 14 }, { from: 17, to: 19 }]);
    a[0].from = 999;
    expect(m.series.seqGaps()[0].from).toBe(12);
    const rev = m.series.seqGapsRevision;
    m.applyTrade({ seq: 21, t: now, p: 100, q: 1 }, now); // contiguous: nothing new is missing
    expect(m.series.seqGapsRevision).toBe(rev);
    m.applyTrade({ seq: 13, t: now, p: 100, q: 1 }, now); // a late one fills a hole
    expect(m.series.seqGapsRevision).not.toBe(rev);
    expect(m.series.seqGaps()).toEqual([{ from: 12, to: 12 }, { from: 14, to: 14 }, { from: 17, to: 19 }]);
    expect(m.frame(now).lostUpdates).toBe(5);
  });

  it('corrected 1m bars highlight the 15m bar that contains them, and fade', () => {
    const m = model();
    const at = T0 + 200 * MINUTE;
    m.setHistory(mk(T0, 120), 0, at);
    m.setTimeframe('15m');
    m.mergeBars([{ ...mk(T0 + 17 * MINUTE, 1)[0], c: 90, l: 89 }, { ...mk(T0 + 18 * MINUTE, 1)[0], c: 91, l: 89 }], undefined, at);
    const levels = m.frame(at).candles.map((c) => c.revised);
    expect(levels.filter((l) => l > 0)).toEqual([1]); // one 15m bar (15..29), at full strength
    expect(m.frame(at + 2000).candles.find((c) => c.revised > 0)?.revised).toBeCloseTo(0.5, 5);
    expect(m.frame(at + 5000).candles.every((c) => c.revised === 0)).toBe(true);
  });

  it('frame cost does not grow with the number of corrected bars', () => {
    const m = model();
    m.setHistory(mk(T0, 3000), 0, T0);
    const corrected = mk(T0, 3000).map((b) => ({ ...b, c: 99, l: 98 }));
    m.mergeBars(corrected, undefined, T0);
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) m.frame(T0 + 100);
    const per = (performance.now() - t0) / 50;
    expect(per).toBeLessThan(5); // was corrections x visible bars (3000 x ~300) per frame
  });
});

describe('Review round 3 fixes', () => {
  const mk = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ t: from + i * MINUTE, o: 100, h: 101, l: 99, c: 100.5, v: 1 }));
  const model = () => {
    const m = new ChartModel({ staleAfter: 5000 });
    m.setLayout({ width: 800, height: 400, axisRight: 60, axisBottom: 28 });
    return m;
  };

  it('the model gives null trades and bars a verdict too (pushTrades([null]) never throws)', () => {
    const m = model();
    m.setHistory(mk(T0, 5), 0, T0);
    expect(m.applyTrade(null as unknown as Trade, T0)).toBe('invalid');
    expect(m.applyBar(null as unknown as Bar, T0)).toBe('invalid');
  });

  it('a backfill snapshot older than live trades already applied keeps those trades (replayed)', () => {
    const s = new Series({ interval: MINUTE });
    const bt = T0 + 5 * MINUTE;
    s.setHistory(mk(T0, 5), 3);
    // Live trades 4 and 5 reach the forming bar; the server's snapshot was taken at seq 4.
    s.applyTrade({ seq: 4, t: bt + 1000, p: 100, q: 4 });
    s.applyTrade({ seq: 5, t: bt + 2000, p: 105, q: 1 });
    s.mergeBars([{ t: bt, o: 100, h: 100, l: 100, c: 100, v: 4 }], 4);
    const b = s.all().at(-1)!;
    expect(b).toMatchObject({ t: bt, o: 100, h: 105, l: 100, c: 105, v: 5 });
    // Trade 5 stays a duplicate if it is re-delivered: nothing is counted twice.
    expect(s.applyTrade({ seq: 5, t: bt + 2000, p: 105, q: 1 })).toBe('duplicate');
    expect(s.all().at(-1)!.v).toBe(5);
  });

  it('lastSeq null or NaN (e.g. from JSON) is ignored instead of breaking gap tracking', () => {
    const s = new Series({ interval: MINUTE });
    s.setHistory(mk(T0, 5), null as unknown as number);
    s.applyTrade({ seq: 5000, t: T0 + 4 * MINUTE, p: 100, q: 1 });
    expect(s.seqGaps()).toEqual([]);
    const s2 = new Series({ interval: MINUTE });
    s2.setHistory(mk(T0, 5), Number.NaN);
    s2.applyTrade({ seq: 10, t: T0 + 4 * MINUTE, p: 100, q: 1 });
    s2.applyTrade({ seq: 12, t: T0 + 4 * MINUTE, p: 100, q: 1 });
    expect(s2.seqGaps()).toEqual([{ from: 11, to: 11 }]);
    expect(Number.isFinite(s2.confirmedSeq)).toBe(true);
  });

  it('a corrected bar no longer draws the removed prints as its intra-bar path', () => {
    const s = new Series({ interval: MINUTE });
    const bt = T0 + 5 * MINUTE;
    s.setHistory(mk(T0, 5), 0);
    s.applyTrade({ seq: 1, t: bt + 1000, p: 100, q: 1 });
    s.applyTrade({ seq: 2, t: bt + 2000, p: 150, q: 1 }); // bad print
    s.applyTrade({ seq: 3, t: bt + 3000, p: 100.5, q: 1 });
    s.mergeBars([{ t: bt, o: 100, h: 101, l: 99, c: 100.5, v: 2 }]);
    expect(s.ticksIn(bt, bt + MINUTE).map((k) => k.p)).toEqual([100, 100.5]);
  });

  it('1m -> 1h -> 1m returns the percent anchor to the bar the user picked', () => {
    const m = model();
    m.setHistory(mk(T0, 180), 0, T0 + 180 * MINUTE);
    const picked = T0 + 97 * MINUTE;
    m.setAnchorTime(picked);
    m.setTimeframe('1h');
    expect(m.frame(T0).percent).toBe(true);
    m.setTimeframe('1m');
    expect(m.anchorTime).toBe(picked);
    expect(m.describe(T0).percentAnchor).toBe(picked);
  });

  it('a modifier-click on the price axis does not anchor the last bar', () => {
    const m = model();
    m.setHistory(mk(T0, 50), 0, T0);
    m.anchorAtX(800 - 30); // inside the 60 px axis
    expect(m.anchorTime).toBeNull();
  });

  it('history bars from the future are dropped (they would become the newest bar forever)', () => {
    const m = model();
    const now = T0 + 10 * MINUTE;
    expect(m.setHistory([...mk(T0, 5), { t: now + 365 * 24 * 60 * MINUTE, o: 1, h: 1, l: 1, c: 1, v: 1 }], 0, now)).toBe(5);
    expect(m.mergeBars([{ t: now + 60 * MINUTE, o: 1, h: 1, l: 1, c: 1, v: 1 }], undefined, now)).toBe(0);
  });

  it('at most MAX_HIGHLIGHTED corrections stay highlighted, so frame cost is bounded', () => {
    const m = model();
    const now = T0 + 5000 * MINUTE;
    m.setHistory(mk(T0, 5000), 0, now);
    m.mergeBars(mk(T0, 5000).map((b) => ({ ...b, c: 99, l: 98 })), undefined, now);
    expect(m.stats().revised).toBe(5000);
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) m.frame(now + 100);
    expect((performance.now() - t0) / 20).toBeLessThan(3);
  });

  it('OHLC and the last price use the instrument precision, not the axis step', () => {
    const m = model();
    m.setHistory(mk(T0, 50).map((b, i) => ({ ...b, o: 1.08357, h: 1.08401, l: 1.0831, c: 1.08357 + (i % 3) * 0.00001 })), 0, T0 + 50 * MINUTE);
    m.setAnchorTime(T0 + 10 * MINUTE);
    const f = m.frame(T0);
    expect(f.percent).toBe(true);
    expect(f.valueDecimals).toBe(5);
    expect(f.interval).toBe(MINUTE);
  });
});
