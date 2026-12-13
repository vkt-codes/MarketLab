/**
 * Core data types. Plain data only: no DOM, no classes with hidden state,
 * so the same structures can be mirrored 1:1 in Dart/Flutter.
 *
 * Time is always a UTC epoch in milliseconds. Prices are plain numbers:
 * the library only visualizes; exact decimals stay in the application.
 */

/** One OHLCV bar. `t` is the bar open time, aligned to its interval. */
export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** A single trade from the live feed. `seq` is a per-symbol monotonic sequence number. */
export interface Trade {
  seq: number;
  t: number;
  p: number;
  q: number;
}

/**
 * A live update of a whole bar (kline feeds). It replaces the stored bar at its time.
 * `seq` is optional: when given, an older version of the same bar arriving after a newer
 * one is ignored instead of rolling the bar back.
 */
export interface BarUpdate extends Bar {
  seq?: number;
}

/** Why an incoming trade was not applied as-is. */
export type TradeVerdict =
  | 'applied' // in order, applied
  | 'late' // out of order, applied in its correct bar (result is order-independent)
  | 'duplicate' // seq already seen, ignored
  | 'invalid' // NaN, negative size, non-finite time: rejected
  | 'stale'; // older than the retained window, ignored

/** A hole in the bar sequence: bars that should exist but do not. */
export interface Gap {
  /** Open time of the first missing bar. */
  from: number;
  /** Open time of the first bar after the hole. */
  to: number;
  /** Number of missing bars. */
  missing: number;
}

/** A range of sequence numbers the feed skipped (lost messages). */
export interface SeqGap {
  from: number;
  to: number;
}

export interface FeedStats {
  applied: number;
  late: number;
  duplicate: number;
  invalid: number;
  stale: number;
  /** Bars changed by a history merge (server correction). */
  revised: number;
}

/** Bar intervals in ms. */
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

export type Timeframe = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';

export const TIMEFRAMES: Record<Timeframe, number> = {
  '1m': MINUTE,
  '5m': 5 * MINUTE,
  '15m': 15 * MINUTE,
  '1h': HOUR,
  // 4h and 1d buckets are aligned to UTC (00:00, 04:00, ...), as crypto venues do.
  '4h': 4 * HOUR,
  '1d': 24 * HOUR,
};

/** Bar open time for a timestamp: floor to the interval (UTC). */
export function alignTime(t: number, interval: number): number {
  return Math.floor(t / interval) * interval;
}

export function isValidBar(b: Bar): boolean {
  return (
    typeof b === 'object' &&
    b !== null &&
    Number.isFinite(b.t) &&
    Number.isFinite(b.o) &&
    Number.isFinite(b.h) &&
    Number.isFinite(b.l) &&
    Number.isFinite(b.c) &&
    Number.isFinite(b.v) &&
    b.v >= 0 &&
    b.h >= b.l &&
    b.h >= Math.max(b.o, b.c) &&
    b.l <= Math.min(b.o, b.c)
  );
}
