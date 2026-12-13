// Server-side 1-minute bar cache for one symbol: built from live prices and
// reconciled with official REST bars. History requests are served from here,
// so clients never cost upstream API credits.
import type { BarDto } from '../../shared/feed.ts';

export const MINUTE = 60_000;

export interface NumBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** Decimal string without exponent or trailing zeros (docs/architecture.md, rule 9). */
export function dec(v: number, maxDecimals = 8): string {
  if (!Number.isFinite(v)) throw new RangeError('not a finite number');
  const s = v.toFixed(maxDecimals);
  const t = s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
  return t === '-0' ? '0' : t;
}

export const barToDto = (b: NumBar): BarDto => ({ t: b.t, o: dec(b.o), h: dec(b.h), l: dec(b.l), c: dec(b.c), v: dec(Math.max(0, b.v)) });

export class BarBook {
  private bars: NumBar[] = [];
  private readonly max: number;

  constructor(max = 20_000) {
    this.max = max;
  }

  get length(): number {
    return this.bars.length;
  }

  last(): NumBar | undefined {
    return this.bars[this.bars.length - 1];
  }

  /** Apply one live price to the bar of its minute. */
  apply(t: number, p: number, q: number): void {
    const bt = Math.floor(t / MINUTE) * MINUTE;
    const i = this.index(bt);
    const b = this.bars[i];
    if (b && b.t === bt) {
      b.h = Math.max(b.h, p);
      b.l = Math.min(b.l, p);
      // Prices arrive in time order from one upstream connection; an older one does not move close.
      if (i === this.bars.length - 1) b.c = p;
      b.v += q;
    } else {
      this.bars.splice(i, 0, { t: bt, o: p, h: p, l: p, c: p, v: q });
      if (this.bars.length > this.max) this.bars.splice(0, this.bars.length - this.max);
    }
  }

  /**
   * Merge official bars. Returns the bars that changed (for a correction message).
   * The newest official bar may be incomplete, so a live bar newer than it is kept.
   */
  merge(incoming: readonly NumBar[]): NumBar[] {
    const changed: NumBar[] = [];
    for (const nb of incoming) {
      const i = this.index(nb.t);
      const cur = this.bars[i];
      if (cur && cur.t === nb.t) {
        if (cur.o !== nb.o || cur.h !== nb.h || cur.l !== nb.l || cur.c !== nb.c || cur.v !== nb.v) {
          this.bars[i] = { ...nb };
          changed.push(nb);
        }
      } else {
        this.bars.splice(i, 0, { ...nb });
        changed.push(nb);
      }
    }
    if (this.bars.length > this.max) this.bars.splice(0, this.bars.length - this.max);
    return changed;
  }

  slice(q: { from?: number; before?: number; limit: number }): { bars: BarDto[]; more: boolean } {
    let lo = 0;
    let hi = this.bars.length;
    if (q.from !== undefined) lo = this.index(q.from);
    if (q.before !== undefined) hi = this.index(q.before);
    if (hi <= lo) return { bars: [], more: lo > 0 };
    const start = q.from !== undefined ? lo : Math.max(lo, hi - q.limit);
    const end = Math.min(hi, start + q.limit);
    return { bars: this.bars.slice(start, end).map(barToDto), more: start > 0 };
  }

  private index(t: number): number {
    let lo = 0;
    let hi = this.bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.bars[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
}
