import { lowerBound, type Series } from './series.ts';
import { alignTime, type Bar, type Gap } from './types.ts';

/**
 * Build bars of a larger interval from base bars.
 * open = first base open, close = last base close, high/low = extremes, volume = sum.
 */
export function aggregate(base: readonly Bar[], interval: number, from = 0, out: Bar[] = []): Bar[] {
  let cur: Bar | undefined;
  for (let i = from; i < base.length; i++) {
    const b = base[i];
    const t = alignTime(b.t, interval);
    if (cur && cur.t === t) {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v;
    } else {
      cur = { t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
      out.push(cur);
    }
  }
  return out;
}

/**
 * Cached view of a Series at one timeframe. Live updates only rebuild the
 * buckets from the earliest changed time, so a tick costs O(bucket), not O(history).
 */
export class TimeframeView {
  private bars: Bar[] = [];
  private seen = -1;

  private readonly series: Series;
  readonly interval: number;

  constructor(series: Series, interval: number) {
    this.series = series;
    this.interval = interval;
    if (interval < series.interval || interval % series.interval !== 0) {
      throw new RangeError('timeframe must be a multiple of the base interval');
    }
  }

  /** Bars at this timeframe, up to date with the series. */
  get(): readonly Bar[] {
    const changed = this.series.changedSince(this.seen);
    if (changed === null) return this.bars;
    const base = this.series.all();
    if (this.interval === this.series.interval) {
      this.bars = base as Bar[];
    } else if (changed === -Infinity || this.bars.length === 0 || (base[0] && base[0].t > this.bars[0].t)) {
      // Full rebuild: unknown change, first build, or old bars were trimmed from the base.
      this.bars = aggregate(base, this.interval);
    } else {
      const bucket = alignTime(changed, this.interval);
      const keep = lowerBound(this.bars, bucket, (b) => b.t);
      this.bars.length = keep;
      aggregate(base, this.interval, lowerBound(base, bucket, (b) => b.t), this.bars);
    }
    this.seen = this.series.version;
    return this.bars;
  }

  /** Base bars inside one bar of this timeframe (for the intra-bar path). */
  baseBarsOf(t: number): readonly Bar[] {
    const base = this.series.all();
    const lo = lowerBound(base, t, (b) => b.t);
    const hi = lowerBound(base, t + this.interval, (b) => b.t);
    return base.slice(lo, hi);
  }
}

/** Missing bars between consecutive bars in [fromIndex, toIndex]. */
export function findGaps(bars: readonly Bar[], interval: number, fromIndex = 0, toIndex = bars.length - 1): Gap[] {
  const gaps: Gap[] = [];
  const lo = Math.max(1, fromIndex);
  const hi = Math.min(bars.length - 1, toIndex);
  for (let i = lo; i <= hi; i++) {
    const missing = Math.round((bars[i].t - bars[i - 1].t) / interval) - 1;
    if (missing > 0) gaps.push({ from: bars[i - 1].t + interval, to: bars[i].t, missing });
  }
  return gaps;
}
