import { aggregate } from '../math/aggregate.ts';
import { lowerBound } from '../math/search.ts';
import { alignTime, type Bar } from '../types.ts';
import type { Series } from './series.ts';

/**
 * Cached view of a Series at one timeframe. Live updates only rebuild the
 * buckets from the earliest changed time, so a tick costs O(bucket), not O(history).
 */
export class TimeframeView {
  private bars: Bar[] = [];
  private seen = -1;
  private baseStart: number | undefined;
  /** Full rebuilds so far (tests use it to prove updates are incremental). */
  fullRebuilds = 0;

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
    } else if (changed === -Infinity || this.bars.length === 0 || (base[0] && base[0].t !== this.baseStart)) {
      // Full rebuild: unknown change, first build, or the base start moved (trim, older history).
      // Note: history rarely starts on a bucket boundary, so compare the base start itself,
      // not the first bucket time (that made every update a full rebuild).
      this.bars = aggregate(base, this.interval);
      this.fullRebuilds++;
    } else {
      const bucket = alignTime(changed, this.interval);
      const keep = lowerBound(this.bars, bucket, (b) => b.t);
      this.bars.length = keep;
      aggregate(base, this.interval, lowerBound(base, bucket, (b) => b.t), this.bars);
    }
    this.seen = this.series.version;
    this.baseStart = base[0]?.t;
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
