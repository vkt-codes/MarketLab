import { alignTime, type Bar, type Gap } from '../types.ts';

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
