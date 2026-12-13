/**
 * Input layer: turns DOM pointer, wheel and keyboard events into chart commands.
 * Every listener is registered with one AbortSignal, so detaching is a single call.
 *
 * Touch model (chosen to not fight the page):
 * - the element has `touch-action: pan-y`, so a vertical swipe still scrolls the page;
 * - a horizontal swipe pans the chart;
 * - two fingers pinch-zoom around their midpoint;
 * - a long press (350 ms without moving) shows the crosshair; drag to inspect, lift to hide.
 */
export interface InputHandlers {
  pan(dx: number): void;
  zoom(factor: number, x: number): void;
  hover(p: { x: number; y: number } | null): void;
  reset(): void;
  /** Click or tap at a point (used for the percent anchor). */
  pick(x: number, y: number, withModifier: boolean): void;
  keyZoom(factor: number): void;
}

const LONG_PRESS_MS = 350;
const MOVE_SLOP = 6;

export function attachInput(el: HTMLElement, h: InputHandlers, signal: AbortSignal): void {
  const pointers = new Map<number, { x: number; y: number }>();
  let mode: 'none' | 'pan' | 'cross' | 'pinch' | 'pending' = 'none';
  let start = { x: 0, y: 0 };
  let last = { x: 0, y: 0 };
  let pinchDist = 0;
  let pinchMid = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const opts = { signal };

  const local = (e: PointerEvent | WheelEvent | MouseEvent) => {
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  signal.addEventListener('abort', clearTimer);

  const twoFinger = () => {
    const [a, b] = [...pointers.values()];
    return { dist: Math.hypot(a.x - b.x, a.y - b.y), mid: (a.x + b.x) / 2 };
  };

  el.addEventListener('pointerdown', (e) => {
    const p = local(e);
    pointers.set(e.pointerId, p);
    if (pointers.size === 2) {
      clearTimer();
      mode = 'pinch';
      h.hover(null);
      ({ dist: pinchDist, mid: pinchMid } = twoFinger());
      return;
    }
    if (pointers.size > 2) return;
    start = p;
    last = p;
    if (e.pointerType === 'mouse') {
      if (e.button !== 0) return;
      mode = 'pan';
      el.setPointerCapture(e.pointerId);
      return;
    }
    mode = 'pending';
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      if (mode !== 'pending') return;
      mode = 'cross';
      h.hover(last);
    }, LONG_PRESS_MS);
  }, opts);

  el.addEventListener('pointermove', (e) => {
    const p = local(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, p);
    if (mode === 'pinch' && pointers.size >= 2) {
      const { dist, mid } = twoFinger();
      if (pinchDist > 0 && dist > 0) h.zoom(dist / pinchDist, mid);
      h.pan(mid - pinchMid);
      pinchDist = dist;
      pinchMid = mid;
      return;
    }
    if (mode === 'pending') {
      if (Math.abs(p.x - start.x) > MOVE_SLOP || Math.abs(p.y - start.y) > MOVE_SLOP) {
        clearTimer();
        // Mostly horizontal = pan the chart; vertical is left to the page (touch-action: pan-y).
        mode = Math.abs(p.x - start.x) >= Math.abs(p.y - start.y) ? 'pan' : 'none';
        if (mode === 'pan') el.setPointerCapture(e.pointerId);
      }
    }
    if (mode === 'pan') {
      h.pan(p.x - last.x);
      last = p;
      return;
    }
    last = p;
    if (mode === 'cross' || e.pointerType === 'mouse') h.hover(p);
  }, opts);

  const end = (e: PointerEvent) => {
    const wasPending = mode === 'pending';
    pointers.delete(e.pointerId);
    clearTimer();
    if (pointers.size === 1 && mode === 'pinch') {
      // One finger left after a pinch: continue as pan from its position.
      mode = 'pan';
      last = [...pointers.values()][0];
      return;
    }
    if (pointers.size > 0) return;
    if (e.type === 'pointerup') {
      const p = local(e);
      const moved = Math.abs(p.x - start.x) > MOVE_SLOP || Math.abs(p.y - start.y) > MOVE_SLOP;
      if (!moved && (wasPending || e.pointerType === 'mouse')) h.pick(p.x, p.y, e.altKey || e.shiftKey);
    }
    if (mode === 'cross' || e.pointerType !== 'mouse') h.hover(null);
    mode = 'none';
  };
  el.addEventListener('pointerup', end, opts);
  el.addEventListener('pointercancel', end, opts);
  el.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse' && mode !== 'pan') h.hover(null);
  }, opts);

  el.addEventListener('wheel', (e) => {
    const p = local(e);
    // Horizontal wheel / trackpad swipe pans; vertical zooms.
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      h.pan(-e.deltaX);
    } else {
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      h.zoom(Math.exp((-e.deltaY * unit) / 500), p.x);
    }
    e.preventDefault();
  }, { signal, passive: false });

  el.addEventListener('dblclick', () => h.reset(), opts);

  el.addEventListener('keydown', (e) => {
    const k = e.key;
    if (k === 'ArrowLeft') h.pan(40);
    else if (k === 'ArrowRight') h.pan(-40);
    else if (k === '+' || k === '=') h.keyZoom(1.2);
    else if (k === '-' || k === '_') h.keyZoom(1 / 1.2);
    else if (k === 'End' || k === 'Escape') h.reset();
    else return;
    e.preventDefault();
  }, opts);
}
