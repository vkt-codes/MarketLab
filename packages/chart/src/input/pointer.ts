/**
 * Input layer: turns DOM pointer, touch, wheel and keyboard events into chart commands.
 * Every listener is registered with one AbortSignal, so detaching is a single call.
 *
 * Touch model (chosen to not fight the page):
 * - the element has `touch-action: pan-y`, so a vertical swipe still scrolls the page;
 * - a horizontal swipe pans the chart;
 * - two fingers pinch-zoom the chart, never the page;
 * - a long press (350 ms without moving) pins the crosshair: it stays after the finger
 *   lifts; dragging then moves it (and does not scroll the page); a short tap removes it.
 *
 * Some browsers (Samsung Internet with forced zoom, iOS Safari) ignore `touch-action`,
 * so the gestures the chart owns are also claimed with preventDefault on touch events.
 */
export interface InputHandlers {
  pan(dx: number): void;
  /** Returns false when the zoom did not change (at a limit): the page may then scroll. */
  zoom(factor: number, x: number): boolean;
  /** Returns false when the point is outside the plot (no crosshair there). */
  hover(p: { x: number; y: number } | null): boolean;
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
  /** Crosshair pinned by a long press (touch only). */
  let sticky = false;
  /** The long press fired during the current touch. */
  let pressedLong = false;
  let start = { x: 0, y: 0 };
  let last = { x: 0, y: 0 };
  let pinchDist = 0;
  let pinchMid = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const opts = { signal };

  const local = (e: { clientX: number; clientY: number }) => {
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  signal.addEventListener('abort', clearTimer);
  const unpin = () => {
    sticky = false;
    h.hover(null);
  };

  const twoFinger = () => {
    const [a, b] = [...pointers.values()];
    return { dist: Math.hypot(a.x - b.x, a.y - b.y), mid: (a.x + b.x) / 2 };
  };
  /** New pinch reference whenever the set of fingers changes (also with 3+ fingers). */
  const rebasePinch = () => {
    if (pointers.size >= 2) ({ dist: pinchDist, mid: pinchMid } = twoFinger());
  };

  el.addEventListener('pointerdown', (e) => {
    const p = local(e);
    pointers.set(e.pointerId, p);
    if (pointers.size >= 2) {
      clearTimer();
      mode = 'pinch';
      sticky = false;
      h.hover(null);
      rebasePinch();
      return;
    }
    start = p;
    last = p;
    pressedLong = false;
    if (e.pointerType === 'mouse') {
      if (e.button !== 0) return;
      mode = 'pan';
      el.setPointerCapture(e.pointerId);
      return;
    }
    if (sticky) {
      // Crosshair is pinned: this finger moves it.
      mode = 'cross';
      el.setPointerCapture(e.pointerId);
      return;
    }
    mode = 'pending';
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      if (mode !== 'pending') return;
      pressedLong = true;
      // Pin only if the press is on the plot; on an axis there is no crosshair to pin.
      sticky = h.hover(last);
      mode = sticky ? 'cross' : 'none';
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
    const wasCross = mode === 'cross';
    pointers.delete(e.pointerId);
    clearTimer();
    if (pointers.size === 1 && mode === 'pinch') {
      // One finger left after a pinch: continue as pan from its position.
      mode = 'pan';
      last = [...pointers.values()][0];
      return;
    }
    if (pointers.size > 0) {
      rebasePinch();
      return;
    }
    const p = local(e);
    const moved = Math.abs(p.x - start.x) > MOVE_SLOP || Math.abs(p.y - start.y) > MOVE_SLOP;
    mode = 'none';
    if (e.pointerType === 'mouse') {
      // Primary button only: Shift+right or middle click must not toggle the anchor.
      if (e.type === 'pointerup' && !moved && e.button === 0) h.pick(p.x, p.y, e.altKey || e.shiftKey);
      return;
    }
    if (e.type !== 'pointerup') {
      // Cancelled by the browser (e.g. it took over scrolling).
      if (!sticky) h.hover(null);
      return;
    }
    if (pressedLong) {
      // The long press pinned the crosshair: keep it, unless the finger ended off the plot.
      if (sticky && !h.hover(p)) unpin();
      return;
    }
    if (wasCross && sticky) {
      // A short tap on a pinned crosshair removes it; a drag leaves it where it was dropped,
      // unless it was dropped outside the plot (on an axis): then it is unpinned too,
      // so it cannot stay invisible and keep blocking page scroll.
      if (!moved || !h.hover(p)) unpin();
      return;
    }
    if (wasPending && !moved) h.pick(p.x, p.y, false);
    h.hover(null);
  };
  el.addEventListener('pointerup', end, opts);
  el.addEventListener('pointercancel', end, opts);
  el.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse' && mode !== 'pan') h.hover(null);
  }, opts);

  // Claim our gestures for browsers that ignore touch-action: pinch (2 fingers) and
  // any drag while the crosshair is pinned. A single-finger vertical swipe stays the page's.
  const claim = (e: TouchEvent) => {
    if (e.cancelable && (e.touches.length >= 2 || sticky || mode === 'pan')) e.preventDefault();
  };
  el.addEventListener('touchstart', claim, { signal, passive: false });
  el.addEventListener('touchmove', claim, { signal, passive: false });
  // iOS Safari page-zoom gestures.
  for (const type of ['gesturestart', 'gesturechange']) el.addEventListener(type, (e) => e.preventDefault(), { signal, passive: false });

  el.addEventListener('wheel', (e) => {
    const p = local(e);
    // Horizontal wheel / trackpad swipe pans; vertical zooms.
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      h.pan(-e.deltaX * unit);
      e.preventDefault();
    } else if (h.zoom(Math.exp((-e.deltaY * unit) / 500), p.x)) {
      // Only take the wheel while it zooms: at a zoom limit the page scrolls as usual.
      e.preventDefault();
    }
  }, { signal, passive: false });

  el.addEventListener('dblclick', () => h.reset(), opts);

  el.addEventListener('keydown', (e) => {
    // Ctrl/Cmd/Alt combinations belong to the browser (Ctrl +/- is page zoom).
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    if (k === 'ArrowLeft') h.pan(40);
    else if (k === 'ArrowRight') h.pan(-40);
    else if (k === '+' || k === '=') h.keyZoom(1.2);
    else if (k === '-' || k === '_') h.keyZoom(1 / 1.2);
    else if (k === 'End') h.reset();
    else if (k === 'Escape') {
      sticky = false;
      h.hover(null);
      h.reset();
    } else return;
    e.preventDefault();
  }, opts);
}
