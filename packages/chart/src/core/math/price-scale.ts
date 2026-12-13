import type { Bar } from '../types.ts';

/**
 * Vertical scale. Auto-fits the visible bars; optionally shows percent change from an
 * anchor price chosen by the user (any bar, not just the first visible one).
 */
export class PriceScale {
  height = 0;
  top = 0;
  /** Fraction of height kept empty above and below the data. */
  margin = 0.1;
  min = 0;
  max = 1;
  /** Anchor price for percent mode, or null for absolute prices. */
  anchor: number | null = null;

  /** Fit [min, max] to the bars (and extra values such as the last price line). */
  fit(bars: readonly Bar[], from: number, to: number): void {
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = from; i <= to; i++) {
      const b = bars[i];
      if (!b) continue;
      if (b.l < lo) lo = b.l;
      if (b.h > hi) hi = b.h;
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return;
    // Flat, or different only by float noise (e.g. 0.3 vs 0.1 + 0.2): open a small window
    // around the value instead of dividing by (almost) zero.
    if (hi - lo <= Math.abs(hi) * 1e-9) {
      // Flat data: open a small window around the value instead of dividing by zero.
      const pad = Math.abs(hi) * 0.001 || 1;
      lo -= pad;
      hi += pad;
    }
    this.min = lo;
    this.max = hi;
  }

  y(price: number): number {
    const inner = this.height * (1 - 2 * this.margin);
    return this.top + this.height * this.margin + ((this.max - price) / (this.max - this.min)) * inner;
  }

  price(y: number): number {
    const inner = this.height * (1 - 2 * this.margin);
    return this.max - ((y - this.top - this.height * this.margin) / inner) * (this.max - this.min);
  }

  /** Value as shown on the axis: price, or percent from the anchor. */
  display(price: number): number {
    return this.anchor !== null && this.anchor !== 0 ? (price / this.anchor - 1) * 100 : price;
  }

  /** Axis ticks in display units, mapped back to prices for positioning. */
  ticks(minPx = 40): { price: number; value: number }[] {
    const count = Math.max(2, Math.floor(this.height / minPx));
    const pMin = this.price(this.top + this.height);
    const pMax = this.price(this.top);
    const a = this.display(pMin);
    const b = this.display(pMax);
    const step = niceStep((b - a) / count);
    if (!(step > 0)) return [];
    const out: { price: number; value: number }[] = [];
    // Bounded: a step below float resolution must not loop forever.
    const first = Math.ceil(a / step) * step;
    for (let k = 0, v = first; v <= b && k <= count + 2; k++, v = first + k * step) {
      const value = Number(v.toFixed(10));
      const price = this.anchor ? this.anchor * (1 + value / 100) : value;
      out.push({ price, value });
    }
    return out;
  }
}

/** 1, 2 or 5 times a power of ten, at least `raw`. */
export function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 0;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const f = raw / pow;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * pow;
}

/** Decimal places needed to show a step without noise. */
export function decimalsFor(step: number): number {
  if (!(step > 0)) return 2;
  return Math.max(0, Math.min(8, -Math.floor(Math.log10(step) + 1e-9)));
}
