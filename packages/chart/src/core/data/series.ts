import { lowerBound } from '../math/search.ts';
import {
  alignTime,
  isValidBar,
  type Bar,
  type BarUpdate,
  type FeedStats,
  type SeqGap,
  type Trade,
  type TradeVerdict,
} from '../types.ts';

export interface SeriesOptions {
  /** Base bar interval in ms (all timeframes are aggregated from it). */
  interval: number;
  /** Max base bars kept in memory; the oldest are dropped. */
  maxBars?: number;
  /** Max recent trades kept for the intra-bar path. */
  maxTicks?: number;
  /** How many recent sequence numbers are remembered for de-duplication. */
  seqWindow?: number;
}

/** A trade point kept for the intra-bar path preview. */
export interface Tick {
  t: number;
  p: number;
}

interface StoredTick extends Tick {
  q: number;
  seq: number;
}

/** A usable sequence number, or undefined (null, NaN, fractions and the like are ignored). */
function validSeq(v: number | undefined): number | undefined {
  return Number.isSafeInteger(v) ? v : undefined;
}

/**
 * Base series: the single source of truth for one symbol.
 *
 * Update rules (explicit, order-independent):
 * - A trade is identified by `seq`. A seq seen before, or covered by history (`<= historySeq`), is a duplicate.
 * - A trade updates the bar its time belongs to: high/low/volume always; open only if it is the
 *   earliest trade of that bar, close only if it is the latest. So the final bar does not depend on
 *   the order trades arrived in.
 * - A trade before the history start, or before bars dropped by the memory limit, is `stale` (ignored, counted).
 * - A jump in `seq` is remembered as a seq gap until the missing trades arrive or history fills it.
 * - History merges are authoritative: a merged bar replaces the stored one. A price change counts as
 *   `revised` (shown to the user); a volume-only change is a silent fill.
 */
export class Series {
  readonly interval: number;
  private readonly maxBars: number;
  private readonly maxTicks: number;
  private readonly seqWindow: number;

  private bars: Bar[] = [];
  /** Time of the earliest / latest trade applied to bars[i]. Parallel to `bars`. */
  private firstT: number[] = [];
  private lastT: number[] = [];
  /** Seq of the trade that set open / close; breaks ties between equal timestamps. */
  private firstSeq: number[] = [];
  private lastSeq: number[] = [];

  /** Recent live trades, sorted by time (feature B, and replay after a backfill). */
  private ticks: StoredTick[] = [];
  /** Highest bar-update version seen per bar time (bounded, recent bars only). */
  private barSeq = new Map<number, number>();
  private seen = new Set<number>();
  private missing = new Set<number>();
  /** Changes whenever `missing` changes: seqGaps() sorts only then, not on every trade. */
  private missingRev = 0;
  private gapsCache: { rev: number; gaps: SeqGap[] } | null = null;
  private historySeq = -1;
  /** Bars before this time are unknown (before history start or trimmed): trades there are stale. */
  private floorT = -Infinity;
  private maxSeq = -1;

  private versionNo = 0;
  /** Change log: earliest bar time touched at each version (for incremental aggregation). */
  private changes: { v: number; t: number }[] = [];
  private revisedAt = new Map<number, number>();
  /** Bar times corrected by the most recent mergeBars() call. */
  lastRevised: number[] = [];

  readonly stats: FeedStats = { applied: 0, late: 0, duplicate: 0, invalid: 0, stale: 0, revised: 0 };

  constructor(opts: SeriesOptions) {
    if (!(opts.interval > 0)) throw new RangeError('interval must be > 0');
    this.interval = opts.interval;
    this.maxBars = opts.maxBars ?? 50_000;
    this.maxTicks = opts.maxTicks ?? 5_000;
    this.seqWindow = opts.seqWindow ?? 10_000;
  }

  get version(): number {
    return this.versionNo;
  }

  get length(): number {
    return this.bars.length;
  }

  /** Read-only view of the bars. Do not mutate. */
  all(): readonly Bar[] {
    return this.bars;
  }

  at(i: number): Bar | undefined {
    return this.bars[i];
  }

  last(): Bar | undefined {
    return this.bars[this.bars.length - 1];
  }

  /** Recent trades with t in [from, to). */
  ticksIn(from: number, to: number): Tick[] {
    const lo = lowerBound(this.ticks, from, (x) => x.t);
    const hi = lowerBound(this.ticks, to, (x) => x.t);
    return this.ticks.slice(lo, hi).map((k) => ({ t: k.t, p: k.p }));
  }

  /** When a bar was last revised by a history merge (for highlighting), or undefined. */
  revisedTime(barT: number): number | undefined {
    return this.revisedAt.get(barT);
  }

  /** Earliest bar time changed after version `v`; `-Infinity` if unknown (full rebuild needed). */
  changedSince(v: number): number | null {
    if (v >= this.versionNo) return null;
    const first = this.changes[0];
    if (!first || first.v > v + 1) return -Infinity;
    let min = Infinity;
    for (let i = this.changes.length - 1; i >= 0 && this.changes[i].v > v; i--) {
      min = Math.min(min, this.changes[i].t);
    }
    return min;
  }

  /** Sequence ranges known to be missing (lost live messages). */
  seqGaps(): SeqGap[] {
    if (this.gapsCache?.rev === this.missingRev) return this.gapsCache.gaps.map((g) => ({ ...g }));
    const sorted = [...this.missing].sort((a, b) => a - b);
    const out: SeqGap[] = [];
    for (const s of sorted) {
      const tail = out[out.length - 1];
      if (tail && tail.to === s - 1) tail.to = s;
      else out.push({ from: s, to: s });
    }
    this.gapsCache = { rev: this.missingRev, gaps: out.map((g) => ({ ...g })) };
    return out;
  }

  /** Number of sequence numbers known to be missing (lost live messages). O(1). */
  get missingCount(): number {
    return this.missing.size;
  }

  /** Changes whenever the set of missing sequence numbers changes. */
  get seqGapsRevision(): number {
    return this.missingRev;
  }

  /** Last sequence number known to be fully covered (history or contiguous live). */
  get confirmedSeq(): number {
    let s = this.maxSeq;
    for (const m of this.missing) s = Math.min(s, m - 1);
    return Math.max(s, this.historySeq);
  }

  /**
   * Replace everything with a history snapshot.
   * `lastSeq` is the feed sequence the snapshot already includes: older trades are duplicates.
   */
  setHistory(bars: readonly Bar[], lastSeqIn?: number): number {
    // null or NaN (e.g. from JSON) would mean phantom gaps or no gap tracking at all.
    const lastSeq = validSeq(lastSeqIn) ?? -1;
    const clean = sanitize(bars, this.interval).slice(-this.maxBars);
    this.bars = clean;
    this.firstT = clean.map((b) => b.t);
    this.lastT = clean.map((b) => b.t);
    this.firstSeq = clean.map(() => -Infinity);
    this.lastSeq = clean.map(() => -Infinity);
    this.ticks = [];
    this.barSeq.clear();
    this.seen.clear();
    this.missing.clear();
    this.missingRev++;
    this.revisedAt.clear();
    this.historySeq = lastSeq;
    this.maxSeq = lastSeq;
    this.floorT = clean.length ? clean[0].t : -Infinity;
    this.changes = [];
    this.bump(-Infinity);
    return clean.length;
  }

  /**
   * Merge bars into the series (backfill after reconnect, older history, server corrections).
   * Existing bars at the same time are replaced. Returns how many bars were added or changed.
   */
  mergeBars(bars: readonly Bar[], lastSeqIn?: number): number {
    const lastSeq = validSeq(lastSeqIn);
    const clean = sanitize(bars, this.interval);
    let changed = 0;
    let minT = Infinity;
    this.lastRevised = [];
    // A backfill (lastSeq given) may carry the still-forming bar slightly ahead of us
    // (trades in flight). Catching up on that bar is not a correction.
    const liveT = lastSeq !== undefined ? this.bars[this.bars.length - 1]?.t : undefined;
    const now = this.versionNo + 1;
    for (const b of clean) {
      const i = lowerBound(this.bars, b.t, (x) => x.t);
      const cur = this.bars[i];
      if (cur && cur.t === b.t) {
        // Live trades newer than the snapshot (seq > lastSeq) already reached this bar: the
        // snapshot does not include them, and they will never be re-delivered (they count as
        // seen). Replay them on top of the snapshot instead of losing them.
        const lo = lowerBound(this.ticks, b.t, (x) => x.t);
        const hi = lowerBound(this.ticks, b.t + this.interval, (x) => x.t);
        const after = lastSeq === undefined ? [] : this.ticks.slice(lo, hi).filter((k) => k.seq > lastSeq);
        const nb: Bar = { ...b };
        let lastTick: StoredTick | undefined;
        for (const k of after) {
          nb.h = Math.max(nb.h, k.p);
          nb.l = Math.min(nb.l, k.p);
          nb.v += k.q;
          if (!lastTick || k.t > lastTick.t || (k.t === lastTick.t && k.seq > lastTick.seq)) lastTick = k;
        }
        if (lastTick) nb.c = lastTick.p;
        if (sameBar(cur, nb)) continue;
        // A price change is a correction (highlighted); a volume-only change is a silent fill.
        const priceChanged = cur.o !== nb.o || cur.h !== nb.h || cur.l !== nb.l || cur.c !== nb.c;
        this.bars[i] = nb;
        this.firstT[i] = b.t;
        this.lastT[i] = lastTick ? lastTick.t : b.t;
        this.firstSeq[i] = -Infinity;
        this.lastSeq[i] = lastTick ? lastTick.seq : -Infinity;
        // Trades the corrected bar no longer contains (a removed bad print) must not be drawn
        // as its intra-bar path.
        for (let k = hi - 1; k >= lo; k--) if (this.ticks[k].p > nb.h || this.ticks[k].p < nb.l) this.ticks.splice(k, 1);
        if (priceChanged && !(liveT !== undefined && b.t >= liveT)) {
          this.revisedAt.set(b.t, now);
          if (this.revisedAt.size > 1000) this.revisedAt.delete(this.revisedAt.keys().next().value!);
          this.stats.revised++;
          this.lastRevised.push(b.t);
        }
      } else {
        this.bars.splice(i, 0, b);
        this.firstT.splice(i, 0, b.t);
        this.lastT.splice(i, 0, b.t);
        this.firstSeq.splice(i, 0, -Infinity);
        this.lastSeq.splice(i, 0, -Infinity);
      }
      changed++;
      minT = Math.min(minT, b.t);
    }
    if (lastSeq !== undefined && lastSeq > this.historySeq) {
      this.historySeq = lastSeq;
      for (const m of this.missing) if (m <= lastSeq) this.missing.delete(m);
      this.missingRev++;
      this.maxSeq = Math.max(this.maxSeq, lastSeq);
    }
    if (changed) {
      // Older history extends what is known.
      if (this.bars[0] && this.bars[0].t < this.floorT) this.floorT = this.bars[0].t;
      this.trim();
      this.bump(minT);
    }
    return changed;
  }

  /**
   * Apply a whole-bar update (kline feeds). It replaces the bar at its time. Never throws.
   * - invalid OHLCV: `invalid`; before the known range: `stale`;
   * - same `seq` as already applied, or identical to the stored bar: `duplicate`;
   * - older `seq` than already applied for that bar: `stale` (no rollback);
   * - for a bar older than the newest one: `late` (applied in place).
   */
  applyBar(u: BarUpdate): TradeVerdict {
    if (!isValidBar(u) || (u.seq !== undefined && !Number.isSafeInteger(u.seq))) {
      this.stats.invalid++;
      return 'invalid';
    }
    const t = alignTime(u.t, this.interval);
    if (t < this.floorT) {
      this.stats.stale++;
      return 'stale';
    }
    if (u.seq !== undefined) {
      const seen = this.barSeq.get(t);
      if (seen !== undefined && u.seq <= seen) {
        if (u.seq === seen) this.stats.duplicate++;
        else this.stats.stale++;
        return u.seq === seen ? 'duplicate' : 'stale';
      }
      this.barSeq.set(t, u.seq);
      if (this.barSeq.size > 2000) {
        const keys = [...this.barSeq.keys()].sort((a, b) => a - b);
        for (const k of keys.slice(0, keys.length - 1000)) this.barSeq.delete(k);
      }
    }
    const bar: Bar = { t, o: u.o, h: u.h, l: u.l, c: u.c, v: u.v };
    const i = lowerBound(this.bars, t, (x) => x.t);
    const cur = this.bars[i];
    const newest = this.bars[this.bars.length - 1];
    if (cur && cur.t === t) {
      if (sameBar(cur, bar)) {
        this.stats.duplicate++;
        return 'duplicate';
      }
      this.bars[i] = bar;
      this.firstT[i] = t;
      this.lastT[i] = t;
      this.firstSeq[i] = -Infinity;
      this.lastSeq[i] = -Infinity;
    } else {
      this.bars.splice(i, 0, bar);
      this.firstT.splice(i, 0, t);
      this.lastT.splice(i, 0, t);
      this.firstSeq.splice(i, 0, -Infinity);
      this.lastSeq.splice(i, 0, -Infinity);
    }
    this.trim();
    this.bump(t);
    if (newest && t < newest.t) {
      this.stats.late++;
      return 'late';
    }
    this.stats.applied++;
    return 'applied';
  }

  /** Apply one live trade. Never throws; the verdict says what happened. */
  applyTrade(tr: Trade): TradeVerdict {
    // Untyped callers (plain JS, parsed JSON) can pass null or a non-object: a verdict, not a throw.
    if (typeof tr !== 'object' || tr === null) {
      this.stats.invalid++;
      return 'invalid';
    }
    if (!Number.isSafeInteger(tr.seq) || !Number.isFinite(tr.t) || !Number.isFinite(tr.p) || !(tr.p > 0) || !(tr.q >= 0)) {
      this.stats.invalid++;
      return 'invalid';
    }
    if (tr.seq <= this.historySeq || this.seen.has(tr.seq)) {
      this.stats.duplicate++;
      return 'duplicate';
    }
    const bt = alignTime(tr.t, this.interval);
    if (bt < this.floorT) {
      this.stats.stale++;
      return 'stale';
    }

    const late = tr.seq < this.maxSeq;
    this.rememberSeq(tr.seq);

    const i = lowerBound(this.bars, bt, (x) => x.t);
    let bar = this.bars[i];
    if (!bar || bar.t !== bt) {
      bar = { t: bt, o: tr.p, h: tr.p, l: tr.p, c: tr.p, v: 0 };
      this.bars.splice(i, 0, bar);
      this.firstT.splice(i, 0, tr.t);
      this.lastT.splice(i, 0, tr.t);
      this.firstSeq.splice(i, 0, tr.seq);
      this.lastSeq.splice(i, 0, tr.seq);
    } else {
      // Copy on write: frames may still hold the old object.
      bar = { ...bar };
      this.bars[i] = bar;
      // Earliest (time, then seq) sets open; latest sets close: same result in any arrival order,
      // also when several trades share a timestamp.
      if (tr.t < this.firstT[i] || (tr.t === this.firstT[i] && tr.seq < this.firstSeq[i])) {
        bar.o = tr.p;
        this.firstT[i] = tr.t;
        this.firstSeq[i] = tr.seq;
      }
      if (tr.t > this.lastT[i] || (tr.t === this.lastT[i] && tr.seq > this.lastSeq[i])) {
        bar.c = tr.p;
        this.lastT[i] = tr.t;
        this.lastSeq[i] = tr.seq;
      }
      bar.h = Math.max(bar.h, tr.p);
      bar.l = Math.min(bar.l, tr.p);
    }
    bar.v += tr.q;

    const k = lowerBound(this.ticks, tr.t + 1, (x) => x.t);
    this.ticks.splice(k, 0, { t: tr.t, p: tr.p, q: tr.q, seq: tr.seq });
    if (this.ticks.length > this.maxTicks) this.ticks.splice(0, this.ticks.length - this.maxTicks);

    this.trim();
    this.bump(bt);
    if (late) {
      this.stats.late++;
      return 'late';
    }
    this.stats.applied++;
    return 'applied';
  }

  private rememberSeq(seq: number): void {
    this.seen.add(seq);
    if (this.missing.delete(seq)) this.missingRev++;
    if (seq > this.maxSeq) {
      // Seqs older than the window can no longer be tracked: drop them now, not later,
      // so a run of jumps cannot grow the set to millions of entries.
      const floorNow = seq - this.seqWindow;
      if (this.missing.size > this.seqWindow) {
        for (const m of this.missing) if (m < floorNow) this.missing.delete(m);
        this.missingRev++;
      }
      const start = Math.max(this.maxSeq + 1, seq - this.seqWindow);
      if ((this.maxSeq >= 0 || this.historySeq >= 0) && start < seq) {
        for (let s = start; s < seq; s++) if (!this.seen.has(s)) this.missing.add(s);
        this.missingRev++;
      }
      this.maxSeq = seq;
    }
    if (this.seen.size > this.seqWindow * 1.5) {
      const floor = this.maxSeq - this.seqWindow;
      for (const s of this.seen) if (s < floor) this.seen.delete(s);
      for (const s of this.missing) if (s < floor) this.missing.delete(s);
      this.missingRev++;
      // Anything below the window counts as covered: re-delivery is treated as duplicate.
      this.historySeq = Math.max(this.historySeq, floor);
    }
  }

  private trim(): void {
    const extra = this.bars.length - this.maxBars;
    if (extra <= 0) return;
    this.bars.splice(0, extra);
    this.firstT.splice(0, extra);
    this.lastT.splice(0, extra);
    this.firstSeq.splice(0, extra);
    this.lastSeq.splice(0, extra);
    this.floorT = this.bars[0].t;
  }

  private bump(t: number): void {
    this.versionNo++;
    this.changes.push({ v: this.versionNo, t });
    if (this.changes.length > 512) this.changes.splice(0, this.changes.length - 512);
  }
}

function sameBar(a: Bar, b: Bar): boolean {
  return a.o === b.o && a.h === b.h && a.l === b.l && a.c === b.c && a.v === b.v;
}

/** Validate, align, sort and de-duplicate bars (last one wins for equal times). */
function sanitize(bars: readonly Bar[], interval: number): Bar[] {
  const byT = new Map<number, Bar>();
  for (const b of bars) {
    if (!isValidBar(b)) continue;
    const t = alignTime(b.t, interval);
    byT.set(t, { t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}
