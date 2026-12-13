import { TimeframeView } from '../data/timeframe-view.ts';
import { findGaps } from '../math/aggregate.ts';
import { lowerBound } from '../math/search.ts';
import { decimalsFor, niceStep, PriceScale } from '../math/price-scale.ts';
import { Series, type Tick } from '../data/series.ts';
import { timeTicks, TimeScale, type TimeTick } from '../math/time-scale.ts';
import { alignTime, TIMEFRAMES, type Bar, type BarUpdate, type Gap, type Timeframe, type Trade, type TradeVerdict } from '../types.ts';

/** Decimal places a price really has (0..8), ignoring float noise. */
function decimalsOf(x: number): number {
  for (let d = 0; d < 8; d++) if (Math.abs(Number(x.toFixed(d)) - x) <= Math.abs(x) * 1e-12) return d;
  return 8;
}

/** How far ahead of `now` a timestamp may be (clock skew) before it is rejected. */
export const FUTURE_TOLERANCE = 2 * 60_000;
/** The largest device-clock error a server time may correct (a day). Beyond it the server time is ignored. */
export const MAX_CLOCK_SKEW = 24 * 3_600_000;
/** At most this many corrected bars are highlighted at once (frame cost stays bounded). */
export const MAX_HIGHLIGHTED = 1000;

export interface ModelOptions {
  /** Base interval of history and live bars (ms). Default 1 minute. */
  baseInterval?: number;
  timeframe?: Timeframe;
  /** No live event for this long = the feed is shown as stale (ms). Default 5000. */
  staleAfter?: number;
  /** How long a revised bar stays highlighted (ms). Default 4000. */
  revisedFor?: number;
  maxBars?: number;
}

/** Everything the renderer needs for one frame. Plain data, platform-independent. */
export interface Frame {
  width: number;
  height: number;
  /** Plot rectangle (candles); volume sits in its lower part. */
  plot: { x: number; y: number; w: number; h: number };
  volumeTop: number;
  spacing: number;
  /** `gapBefore`: bars are missing right before this one (lines break there); `newest`: the last bar of the series. */
  candles: { x: number; o: number; h: number; l: number; c: number; v: number; up: boolean; revised: number; gapBefore: boolean; newest: boolean }[];
  /** Missing intervals on screen: x between the two bars around the hole. */
  gaps: { x: number; missing: number; from: number; to: number }[];
  priceTicks: { y: number; value: number }[];
  /** Decimals of the axis tick step (in percent mode: of the percent ticks). */
  priceDecimals: number;
  /** Decimals the instrument's prices carry (from recent bars): for OHLC and the last price. */
  valueDecimals: number;
  /** Bar duration at the current timeframe (ms). */
  interval: number;
  timeTicks: { x: number; t: number; day: boolean }[];
  last: { y: number; price: number; up: boolean } | null;
  /** Milliseconds since the last live event, or null if there was none yet. */
  staleMs: number | null;
  stale: boolean;
  /** Lost live messages not yet covered by history. */
  lostUpdates: number;
  percent: boolean;
  anchor: { x: number; price: number } | null;
  crosshair: Crosshair | null;
  empty: boolean;
}

export interface Crosshair {
  x: number;
  y: number;
  price: number;
  bar: Bar | null;
  index: number;
  /** Intra-bar price path (feature B), in plot coordinates of a small inset. */
  path: IntraPath | null;
}

export interface IntraPath {
  /** Points as fractions: tx in [0,1] across the bar duration, py = price. */
  points: { tx: number; p: number }[];
  source: 'ticks' | 'bars' | 'none';
  hi: number;
  lo: number;
}

/**
 * Machine-readable description of what is on screen, for AI agents, tests and tooling.
 * Plain JSON: a summary of the visible data, never the raw series.
 */
export interface ViewDescription {
  timeframe: Timeframe;
  /** Bar interval in ms. */
  interval: number;
  /** Visible time range (open time of the first and last visible bar), or null if empty. */
  range: { from: number; to: number; bars: number } | null;
  /** Over the visible bars: first open, highest high, lowest low, last close, volume. */
  summary: { open: number; high: number; low: number; close: number; change: number; changePct: number; volume: number } | null;
  /** The newest bar of the series (may be off screen). */
  last: Bar | null;
  /** The bar under the crosshair, if any. */
  hovered: Bar | null;
  /** Missing intervals on screen. */
  gaps: Gap[];
  feed: { stale: boolean; msSinceLastEvent: number | null; lostUpdates: number; confirmedSeq: number };
  /** Bar time the percent scale is anchored at, or null. */
  percentAnchor: number | null;
  /** True when the newest bar is on screen (new bars scroll the view). */
  atLiveEdge: boolean;
}

export interface Layout {
  width: number;
  height: number;
  /** Space reserved for the price axis (right) and time axis (bottom). */
  axisRight: number;
  axisBottom: number;
}

/**
 * Chart state machine. Owns the data, the scales and the interaction state, and
 * produces a Frame. It never touches the platform: time comes in as `now`.
 */
export class ChartModel {
  readonly series: Series;
  readonly time = new TimeScale();
  readonly price = new PriceScale();
  private view: TimeframeView;
  private tf: Timeframe;
  private layoutBox: Layout = { width: 0, height: 0, axisRight: 64, axisBottom: 28 };
  private pointer: { x: number; y: number } | null = null;
  private lastEventAt: number | null = null;
  /** Server clock minus device clock, learned from heartbeat(serverTime). */
  private clockSkew = 0;
  /** The bar the percent scale starts from, at the current timeframe. */
  private anchorT: number | null = null;
  /** The time the user chose. Kept as is, so 1m -> 1h -> 1m returns to the same 1m bar. */
  private anchorRaw: number | null = null;
  private readonly staleAfter: number;
  private readonly revisedFor: number;
  private lastBarT: number | null = null;
  /** Base bar time -> when it was corrected by history (feature A highlight). */
  private revised = new Map<number, number>();
  /** Volume pane on/off (it is also off automatically when the data has no volume). */
  showVolume = true;

  private readonly maxBars: number;

  constructor(opts: ModelOptions = {}) {
    this.maxBars = opts.maxBars ?? 50_000;
    this.series = new Series({ interval: opts.baseInterval ?? TIMEFRAMES['1m'], maxBars: this.maxBars });
    this.tf = opts.timeframe ?? '1m';
    this.view = new TimeframeView(this.series, Math.max(TIMEFRAMES[this.tf], this.series.interval));
    this.staleAfter = opts.staleAfter ?? 5000;
    this.revisedFor = opts.revisedFor ?? 4000;
  }

  get timeframe(): Timeframe {
    return this.tf;
  }

  bars(): readonly Bar[] {
    return this.view.get();
  }

  setLayout(l: Layout): void {
    this.layoutBox = { ...l };
    this.time.width = Math.max(0, l.width - l.axisRight);
    this.price.top = 8;
    this.price.height = Math.max(0, l.height - l.axisBottom - 8);
    // A narrower plot (e.g. a phone rotated) lowers the max spacing: keep within it.
    this.time.spacing = Math.min(this.time.spacing, this.time.effectiveMax());
    this.time.clamp(this.bars().length - 1);
  }

  /**
   * `now` starts the feed clock: if no live event follows within `staleAfter`, the chart
   * shows "No updates" (a socket that never connects must not look healthy). Without `now`,
   * the clock starts at the first live event.
   */
  setHistory(bars: readonly Bar[], lastSeq?: number, now?: number): number {
    const n = this.series.setHistory(this.notFuture(bars, now), lastSeq);
    this.anchorT = null;
    this.anchorRaw = null;
    this.revised.clear();
    this.lastEventAt = now ?? null;
    this.time.rightOffset = 3;
    this.syncAppend(true);
    return n;
  }

  mergeBars(bars: readonly Bar[], lastSeq: number | undefined, now: number): number {
    // A view showing "all bars fit" keeps showing all of them when older history arrives.
    const wasFitted = this.time.isFitted(this.bars().length - 1);
    const n = this.series.mergeBars(this.notFuture(bars, now), lastSeq);
    if (wasFitted && n > 0) this.time.fit(this.bars().length - 1);
    if (this.revisedFor > 0) {
      for (const t of this.series.lastRevised) {
        this.revised.delete(t);
        this.revised.set(t, now);
      }
      // Only the newest corrections are highlighted, so a huge correcting backfill cannot make
      // every frame walk all of them (they are still counted in stats.revised).
      for (const t of this.revised.keys()) {
        if (this.revised.size <= MAX_HIGHLIGHTED) break;
        this.revised.delete(t);
      }
    }
    this.syncAppend();
    return n;
  }

  /** History bars from the future (bad data) would become the newest bar forever: drop them. */
  private notFuture(bars: readonly Bar[], now: number | undefined): readonly Bar[] {
    if (now === undefined) return bars;
    const limit = now + this.clockSkew + FUTURE_TOLERANCE;
    const future = (b: Bar | null): boolean => typeof b === 'object' && b !== null && b.t > limit;
    return bars.some(future) ? bars.filter((b) => !future(b)) : bars;
  }

  applyTrade(tr: Trade, now: number): TradeVerdict {
    // Plain-JS callers may pass null: the series gives the verdict, never a throw.
    if (typeof tr !== 'object' || tr === null) return this.series.applyTrade(tr);
    // A trade from the future (clock skew, bad data) would become the newest bar forever.
    if (tr.t > now + this.clockSkew + FUTURE_TOLERANCE) {
      this.series.stats.invalid++;
      return 'invalid';
    }
    const v = this.series.applyTrade(tr);
    // Only new data proves the feed is alive. Duplicates do not: a feed that only replays
    // (e.g. a restarted server with reset sequence numbers) must show as stale.
    if (v === 'applied' || v === 'late') this.lastEventAt = now;
    this.syncAppend();
    return v;
  }

  applyBar(u: BarUpdate, now: number): TradeVerdict {
    if (typeof u !== 'object' || u === null) return this.series.applyBar(u);
    if (u.t > now + this.clockSkew + FUTURE_TOLERANCE) {
      this.series.stats.invalid++;
      return 'invalid';
    }
    const v = this.series.applyBar(u);
    if (v === 'applied' || v === 'late') this.lastEventAt = now;
    this.syncAppend();
    return v;
  }

  /** Mark the feed as alive without data (heartbeat). */
  heartbeat(now: number, serverTime?: number): void {
    this.lastEventAt = now;
    // A device clock that runs behind would turn every live trade into "from the future".
    // The server's clock corrects it; an absurd value (bad data) is ignored.
    if (serverTime !== undefined && Number.isFinite(serverTime) && Math.abs(serverTime - now) <= MAX_CLOCK_SKEW) {
      this.clockSkew = serverTime - now;
    }
  }

  /** Keep the view stable when bars appear at the end (or follow the live edge). */
  private syncAppend(reset = false): void {
    const bars = this.bars();
    const last = bars[bars.length - 1];
    if (reset) {
      this.lastBarT = last ? last.t : null;
      this.time.clamp(bars.length - 1);
      return;
    }
    let appended = 0;
    if (last && this.lastBarT !== null && last.t > this.lastBarT) {
      // Count bars that are newer than the previous last bar.
      for (let i = bars.length - 1; i >= 0 && bars[i].t > this.lastBarT; i--) appended++;
    }
    // Bars inserted before the previous last bar shift nothing on screen (we measure from the end).
    this.time.onAppend(appended, bars.length - 1);
    this.lastBarT = last ? last.t : null;
  }

  setTimeframe(tf: Timeframe): void {
    if (tf === this.tf) return;
    const before = this.bars();
    const r = this.time.visible(before.length - 1);
    const rightT = r ? before[r.to].t : null;
    const following = this.time.following();
    const offset = this.time.rightOffset;
    // Build the view first: if it throws, timeframe and view stay consistent.
    const view = new TimeframeView(this.series, Math.max(TIMEFRAMES[tf], this.series.interval));
    this.tf = tf;
    this.view = view;
    // Keep the percent anchor on the bar that contains it at the new timeframe.
    if (this.anchorRaw !== null) this.anchorT = alignTime(this.anchorRaw, this.view.interval);
    const after = this.bars();
    if (following || rightT === null) {
      this.time.rightOffset = Math.max(offset, 0);
      this.fitIfSparse();
      this.time.clamp(after.length - 1);
    } else {
      // Keep the same moment at the right edge.
      let i = after.length - 1;
      while (i > 0 && after[i].t > rightT) i--;
      this.time.alignRight(i, after.length - 1);
    }
    this.syncAppend(true);
  }

  /** Few bars for the width (e.g. 1h right after load): widen them to use the space. */
  private fitIfSparse(): void {
    const n = this.bars().length;
    const w = this.time.width;
    if (n > 0 && w > 0 && n * this.time.spacing < w * 0.8) {
      // Same formula as the zoom-out floor, so zooming out returns exactly to this view.
      this.time.fit(n - 1);
    }
  }

  pan(dx: number): void {
    this.time.pan(dx, this.bars().length - 1);
  }

  zoom(factor: number, x: number): void {
    this.time.zoom(factor, x, this.bars().length - 1);
  }

  /** Back to the live edge. */
  reset(): void {
    this.time.rightOffset = 3;
    this.time.clamp(this.bars().length - 1);
  }

  setPointer(p: { x: number; y: number } | null): void {
    this.pointer = p;
  }

  /** Percent mode anchored at the bar under x (feature C). null = absolute prices. */
  anchorAtX(x: number | null): void {
    if (x === null) {
      this.anchorT = null;
      this.anchorRaw = null;
      return;
    }
    // A modifier-click on the price axis or in the empty space right of the last bar is not a bar.
    if (x < 0 || x > this.time.width) return;
    const bars = this.bars();
    // index(x(i)) === i: bar i covers (i - 0.5, i + 0.5), so plain rounding picks the bar under x.
    const i = Math.round(this.time.index(x, bars.length - 1));
    const b = bars[Math.max(0, Math.min(bars.length - 1, i))];
    this.anchorT = b ? b.t : null;
    this.anchorRaw = this.anchorT;
  }

  setAnchorTime(t: number | null): void {
    this.anchorRaw = t;
    this.anchorT = t === null ? null : alignTime(t, this.view.interval);
  }

  /** The anchor time as chosen (not re-aligned by timeframe switches), or null. */
  get anchorTime(): number | null {
    return this.anchorRaw;
  }

  /** Is the left edge of the data on screen (time to load older history)? */
  needsOlder(): boolean {
    // At the memory cap, older history would be trimmed right away: stop asking.
    if (this.series.length >= this.maxBars) return false;
    const r = this.time.visible(this.bars().length - 1);
    return !!r && r.from <= 2;
  }

  frame(now: number): Frame {
    const { width, height, axisRight, axisBottom } = this.layoutBox;
    const plot = { x: 0, y: 0, w: Math.max(0, width - axisRight), h: Math.max(0, height - axisBottom) };
    const bars = this.bars();
    const last = bars.length - 1;
    const r = this.time.visible(last);
    const staleMs = this.lastEventAt === null ? null : Math.max(0, now - this.lastEventAt);
    const base: Frame = {
      width, height, plot, volumeTop: plot.h, spacing: this.time.spacing,
      candles: [], gaps: [], priceTicks: [], priceDecimals: 2, valueDecimals: 2, interval: this.view.interval, timeTicks: [], last: null,
      staleMs, stale: staleMs !== null && staleMs > this.staleAfter,
      lostUpdates: this.series.missingCount,
      percent: false, anchor: null, crosshair: null, empty: !r,
    };
    if (!r) return base;

    // Binary search, not a scan: frame cost must not grow with the history length.
    const ai = this.anchorT === null ? -1 : lowerBound(bars, this.anchorT, (b) => b.t);
    const anchorBar = ai >= 0 && bars[ai]?.t === this.anchorT ? bars[ai] : undefined;
    this.price.anchor = anchorBar && anchorBar.c > 0 ? anchorBar.c : null;
    // Percent mode only when the anchor bar exists (not, say, in a gap).
    // Percent needs a positive anchor price (0 or negative has no meaningful % change).
    base.percent = !!anchorBar && anchorBar.c > 0;
    this.price.fit(bars, r.from, r.to);
    let maxV = 0;
    for (let i = r.from; i <= r.to; i++) maxV = Math.max(maxV, bars[i].v);
    // Volume takes the lower 20% of the plot, but only when there is volume to show
    // (some feeds, e.g. crypto prices from Twelve Data, have none).
    const volH = this.showVolume && maxV > 0 ? plot.h * 0.2 : 0;
    base.volumeTop = plot.h - volH;
    this.price.height = plot.h - volH - 8;
    const revised = this.revisedLevels(now);
    for (let i = r.from; i <= r.to; i++) {
      const b = bars[i];
      const rev = revised?.get(b.t) ?? 0;
      base.candles.push({
        x: this.time.x(i, last),
        o: this.price.y(b.o), h: this.price.y(b.h), l: this.price.y(b.l), c: this.price.y(b.c),
        v: maxV > 0 && volH > 0 ? (b.v / maxV) * volH : 0,
        up: b.c >= b.o,
        revised: rev,
        gapBefore: i > 0 && b.t - bars[i - 1].t > this.view.interval,
        newest: i === last,
      });
    }

    const interval = this.view.interval;
    for (const g of findGaps(bars, interval, r.from, r.to)) {
      const i = lowerBound(bars, g.to, (b) => b.t);
      if (i > 0) base.gaps.push({ x: this.time.x(i - 0.5, last), missing: g.missing, from: g.from, to: g.to });
    }

    const ticks = this.price.ticks();
    base.priceTicks = ticks.map((t) => ({ y: this.price.y(t.price), value: t.value }));
    const step = ticks.length > 1 ? Math.abs(ticks[1].value - ticks[0].value) : niceStep(this.price.max - this.price.min);
    base.priceDecimals = decimalsFor(step);
    // The instrument's own precision, not the tick step: 1.08357 must not print as 1.1.
    let vd = 0;
    for (let i = Math.max(0, last - 49); i <= last; i++) {
      const b = bars[i];
      vd = Math.max(vd, decimalsOf(b.o), decimalsOf(b.h), decimalsOf(b.l), decimalsOf(b.c));
    }
    base.valueDecimals = vd;
    base.timeTicks = timeTicks((i) => bars[i].t, r.from, r.to, interval, this.time.spacing).map((t: TimeTick) => ({
      x: this.time.x(t.index, last), t: t.t, day: t.day,
    }));

    const lb = bars[last];
    base.last = { y: this.price.y(lb.c), price: lb.c, up: lb.c >= lb.o };
    if (anchorBar) {
      base.anchor = { x: this.time.x(ai, last), price: anchorBar.c };
    }

    if (this.pointer && this.pointer.x >= 0 && this.pointer.x <= plot.w && this.pointer.y >= 0 && this.pointer.y <= plot.h) {
      const fi = Math.round(this.time.index(this.pointer.x, last));
      const bar = fi >= 0 && fi <= last ? bars[fi] : null;
      base.crosshair = {
        x: bar ? this.time.x(fi, last) : this.pointer.x,
        y: this.pointer.y,
        price: this.price.price(this.pointer.y),
        bar,
        index: fi,
        path: bar ? this.intraPath(bar) : null,
      };
    }
    return base;
  }

  describe(now: number): ViewDescription {
    const bars = this.bars();
    const r = this.time.visible(bars.length - 1);
    const f = this.frame(now);
    const copy = (b: Bar | undefined | null): Bar | null => (b ? { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v } : null);
    let summary: ViewDescription['summary'] = null;
    if (r) {
      let high = -Infinity;
      let low = Infinity;
      let volume = 0;
      for (let i = r.from; i <= r.to; i++) {
        high = Math.max(high, bars[i].h);
        low = Math.min(low, bars[i].l);
        volume += bars[i].v;
      }
      const open = bars[r.from].o;
      const close = bars[r.to].c;
      summary = { open, high, low, close, change: close - open, changePct: open ? ((close - open) / open) * 100 : 0, volume };
    }
    const stats = this.stats();
    return {
      timeframe: this.tf,
      interval: this.view.interval,
      range: r ? { from: bars[r.from].t, to: bars[r.to].t, bars: r.to - r.from + 1 } : null,
      summary,
      last: copy(bars[bars.length - 1]),
      hovered: copy(f.crosshair?.bar),
      gaps: r ? findGaps(bars, this.view.interval, r.from, r.to) : [],
      feed: { stale: f.stale, msSinceLastEvent: f.staleMs, lostUpdates: f.lostUpdates, confirmedSeq: stats.confirmedSeq },
      percentAnchor: f.percent ? this.anchorT : null,
      atLiveEdge: this.time.following(),
    };
  }

  /**
   * Feature B: how price moved inside one bar. From recent trades when we have them,
   * otherwise from the base bars inside a higher-timeframe bar.
   */
  intraPath(bar: Bar): IntraPath {
    const dur = this.view.interval;
    const ticks: Tick[] = this.series.ticksIn(bar.t, bar.t + dur);
    if (ticks.length >= 2) {
      return {
        points: ticks.map((k) => ({ tx: (k.t - bar.t) / dur, p: k.p })),
        source: 'ticks', hi: bar.h, lo: bar.l,
      };
    }
    if (dur > this.series.interval) {
      const inner = this.view.baseBarsOf(bar.t);
      if (inner.length >= 2) {
        const step = this.series.interval / dur;
        const points = [{ tx: 0, p: inner[0].o }];
        for (const b of inner) points.push({ tx: (b.t - bar.t) / dur + step, p: b.c });
        return { points, source: 'bars', hi: bar.h, lo: bar.l };
      }
    }
    return { points: [], source: 'none', hi: bar.h, lo: bar.l };
  }

  /**
   * Highlight level per bar start at the current timeframe: 1 right after a correction,
   * fading to 0 over `revisedFor`. One pass over the corrections, then O(1) per bar,
   * so a large backfill of corrected bars does not cost (corrections x visible bars).
   */
  private revisedLevels(now: number): Map<number, number> | null {
    if (this.revised.size === 0 || this.revisedFor <= 0) return null;
    const out = new Map<number, number>();
    for (const [bt, at] of this.revised) {
      const age = now - at;
      if (age > this.revisedFor) {
        this.revised.delete(bt);
        continue;
      }
      const t = alignTime(bt, this.view.interval);
      out.set(t, Math.max(out.get(t) ?? 0, 1 - age / this.revisedFor));
    }
    return out;
  }

  /** True while some highlight is fading (the renderer keeps animating). */
  animating(now: number): boolean {
    // Prune here too: frame() may return early (no bars) and never reach revisedLevels().
    for (const [bt, at] of this.revised) if (now - at > this.revisedFor) this.revised.delete(bt);
    return this.revised.size > 0;
  }

  stats() {
    return { ...this.series.stats, bars: this.series.length, seqGaps: this.series.seqGaps(), confirmedSeq: this.series.confirmedSeq };
  }

  gapsInView(): Gap[] {
    const bars = this.bars();
    const r = this.time.visible(bars.length - 1);
    return r ? findGaps(bars, this.view.interval, r.from, r.to) : [];
  }
}
