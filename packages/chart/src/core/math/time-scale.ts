/**
 * Index-based time scale (like trading terminals: bars are evenly spaced, gaps do not
 * stretch the axis). Positions are measured from the LAST bar, so prepending history
 * never moves what is on screen.
 *
 *   x(i) = width - (last + rightOffset - i + 0.5) * spacing
 *
 * `rightOffset` is in bars: 0 = last bar touches the right edge, > 0 = empty space on
 * the right, < 0 = the user scrolled into the past.
 */
export interface TimeScaleState {
  width: number;
  spacing: number;
  rightOffset: number;
}

export const MIN_SPACING = 2;
// Wide enough to zoom into a handful of bars (e.g. 1d with a week of data) on a large screen.
export const MAX_SPACING = 200;
/** Empty bars kept to the right of the last bar by default. */
export const RIGHT_PAD = 3;

export class TimeScale {
  width = 0;
  spacing = 8;
  rightOffset = 3;

  minSpacing = MIN_SPACING;
  maxSpacing = MAX_SPACING;

  /** Bar center x for index `i`, given the index of the last bar. */
  x(i: number, last: number): number {
    return this.width - (last + this.rightOffset - i + 0.5) * this.spacing;
  }

  /** Fractional bar index at x. */
  index(x: number, last: number): number {
    return last + this.rightOffset + 0.5 - (this.width - x) / this.spacing;
  }

  /** Integer index range that has any part on screen, clamped to existing bars. */
  visible(last: number): { from: number; to: number } | null {
    if (last < 0 || this.width <= 0) return null;
    // Bar i covers indices (i - 0.5, i + 0.5): keep bars with any part on screen, no more.
    // (A bar whose edge only touches the plot edge is not on screen.)
    const from = Math.max(0, Math.floor(this.index(0, last) - 0.5) + 1);
    const to = Math.min(last, Math.ceil(this.index(this.width, last) + 0.5) - 1);
    return from > to ? null : { from, to };
  }

  /** True when the newest bar is on screen: new bars should scroll the view. */
  following(): boolean {
    return this.rightOffset > -0.5;
  }

  /** Zoom by `factor` (> 1 = in) keeping the bar under `anchorX` in place. */
  /**
   * Smallest useful spacing: all bars (plus the empty bars on the right) fill the width.
   * Zooming out further only squeezes the data into a corner.
   */
  fitSpacing(last: number): number {
    const n = Math.max(1, last + 1) + RIGHT_PAD;
    return clamp(this.width / n, this.minSpacing, this.effectiveMax());
  }

  /** Max spacing for this width: at least three bars stay on screen on narrow plots. */
  effectiveMax(): number {
    return this.width > 0 ? Math.max(this.minSpacing, Math.min(this.maxSpacing, this.width / 3)) : this.maxSpacing;
  }

    /** True when the view is exactly "all bars fit" (the default for sparse data). */
  isFitted(last: number): boolean {
    return this.width > 0 && Math.abs(this.spacing - this.fitSpacing(last)) < 1e-6 && Math.abs(this.rightOffset - this.fittedOffset) < 1e-6;
  }

  /** Switch to the "all bars fit" view. */
  fit(last: number): void {
    this.spacing = this.fitSpacing(last);
    this.rightOffset = RIGHT_PAD;
    this.clamp(last);
    // Remember the offset after clamping, so isFitted() recognises this view.
    this.fittedOffset = this.rightOffset;
  }

  private fittedOffset = RIGHT_PAD;

  zoom(factor: number, anchorX: number, last: number): void {
    if (!(factor > 0) || !Number.isFinite(factor)) return;
    const idx = this.index(anchorX, last);
    if (factor < 1) {
      // Zoom out stops where everything fits. If we are already below that (the data
      // just grew smaller), stay put instead of jumping.
      const fit = this.width > 0 ? this.fitSpacing(last) : this.minSpacing;
      const floor = Math.min(fit, this.spacing);
      this.spacing = Math.max(this.spacing * factor, floor);
      // Fully zoomed out and everything fits: snap to the fitted view instead of leaving
      // the bars shifted wherever the cursor anchored the zoom.
      if (this.spacing === fit && (last + 1 + RIGHT_PAD) * fit <= this.width + 0.5) {
        this.rightOffset = RIGHT_PAD;
        this.clamp(last);
        return;
      }
    } else {
      this.spacing = Math.min(this.spacing * factor, this.effectiveMax());
    }
    this.rightOffset = (this.width - anchorX) / this.spacing - 0.5 - last + idx;
    this.clamp(last);
  }

  /** Move content by dx pixels (positive = drag right = look into the past). */
  pan(dx: number, last: number): void {
    if (!Number.isFinite(dx)) return;
    this.rightOffset -= dx / this.spacing;
    this.clamp(last);
  }

  /**
   * Bars were added after the current last bar. When the user is looking at the past,
   * shift the offset so the visible bars stay exactly where they are (no jumps).
   */
  onAppend(count: number, last: number): void {
    if (count > 0 && !this.following()) this.rightOffset -= count;
    this.clamp(last);
  }

  /** Put bar `i` at the right edge (used to keep the moment in view on timeframe switch). */
  alignRight(i: number, last: number, offset = 0): void {
    this.rightOffset = i - last + offset;
    this.clamp(last);
  }

  /** Keep at least two bars on screen; never scroll past the first or far past the last bar. */
  clamp(last: number): void {
    if (this.width <= 0) return;
    const perScreen = this.width / this.spacing;
    const max = perScreen - 2;
    const min = 1 - Math.max(last, 0);
    this.rightOffset = clamp(this.rightOffset, Math.min(min, max), max);
  }

  snapshot(): TimeScaleState {
    return { width: this.width, spacing: this.spacing, rightOffset: this.rightOffset };
  }
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

const STEPS = [
  60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 3_600_000, 2 * 3_600_000, 3 * 3_600_000,
  6 * 3_600_000, 12 * 3_600_000, 86_400_000, 2 * 86_400_000, 7 * 86_400_000, 30 * 86_400_000,
];

/** A label on the time axis. `day` marks a new UTC day (shown with a date). */
export interface TimeTick {
  index: number;
  t: number;
  day: boolean;
}

/**
 * Pick axis labels: the smallest step whose labels are at least `minPx` apart,
 * placed on bars whose time is a multiple of the step.
 */
export function timeTicks(
  times: (i: number) => number,
  from: number,
  to: number,
  interval: number,
  spacing: number,
  minPx = 90,
): TimeTick[] {
  const step = STEPS.find((s) => s >= interval && (s / interval) * spacing >= minPx) ?? STEPS[STEPS.length - 1];
  const out: TimeTick[] = [];
  let lastX = -Infinity;
  for (let i = from; i <= to; i++) {
    const t = times(i);
    if (t % step !== 0) continue;
    // With gaps, aligned bars may sit close together: keep labels apart.
    if ((i - lastX) * spacing < minPx * 0.8) continue;
    out.push({ index: i, t, day: t % 86_400_000 === 0 });
    lastX = i;
  }
  return out;
}
