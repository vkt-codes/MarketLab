import { decimalsFor, niceStep } from './core/math/price-scale.ts';
import { ChartModel, type Frame, type ViewDescription } from './core/state/model.ts';
import type { Bar, BarUpdate, FeedStats, Gap, SeqGap, Timeframe, Trade, TradeVerdict } from './core/types.ts';
import { attachInput } from './input/pointer.ts';
import { CanvasRenderer, DARK, EN, LIGHT, type Labels, type SeriesType, type Theme } from './render/canvas.ts';

export type { Bar, BarUpdate, FeedStats, Gap, Labels, SeqGap, SeriesType, Theme, Timeframe, Trade, TradeVerdict, ViewDescription };
export { DARK, EN, LIGHT };
export { TIMEFRAMES } from './core/types.ts';

/** How the one price series is drawn. Data, update rules and scales are the same. */
export interface SeriesOptions {
  type?: SeriesType;
  /** Show the volume pane (default true; hidden anyway when there is no volume). */
  volume?: boolean;
}

export interface ChartOptions {
  timeframe?: Timeframe;
  series?: SeriesOptions;
  /** 'light' | 'dark' or a full theme. */
  theme?: 'light' | 'dark' | Theme;
  /** BCP 47 locale for numbers and dates, e.g. 'en', 'ru', 'ar'. */
  locale?: string;
  dir?: 'ltr' | 'rtl';
  /** IANA time zone for the time axis. Default: the viewer's. */
  timeZone?: string;
  labels?: Partial<Labels>;
  /** Seconds without live events before the feed is shown as stale. Default 5. */
  staleAfterSec?: number;
  /** Follow the container size automatically (ResizeObserver). Default true. */
  autoSize?: boolean;
  /** Accessible name of the chart. */
  ariaLabel?: string;
}

export interface CrosshairInfo {
  bar: Bar | null;
  price: number;
}

export interface ChartEvents {
  crosshair: CrosshairInfo | null;
  /** Live messages were lost (seq jump). The app should backfill. */
  seqGap: SeqGap[];
  /** The user scrolled to the oldest bar. The app may load older history (mergeBars). */
  needOlder: { before: number };
  timeframe: Timeframe;
  anchor: number | null;
}

type Listener<T> = (v: T) => void;

export interface Chart {
  /** Replace all data. `lastSeq` = feed sequence already included in this history. */
  setHistory(bars: readonly Bar[], opts?: { lastSeq?: number }): number;
  /** Add or correct bars (backfill, older history). Idempotent. */
  mergeBars(bars: readonly Bar[], opts?: { lastSeq?: number }): number;
  /** Apply live trades. Duplicates and late trades are handled; returns one verdict per trade. */
  pushTrades(trades: readonly Trade[]): TradeVerdict[];
  /** Apply live whole-bar updates (kline feeds): each replaces the bar at its time. */
  pushBars(updates: readonly BarUpdate[]): TradeVerdict[];
  /**
   * Mark the feed alive without data (e.g. a server heartbeat). Pass the server's clock
   * (epoch ms) to correct a device clock that runs behind: otherwise live trades more than
   * 2 minutes ahead of the device clock are rejected as invalid.
   */
  heartbeat(serverTime?: number): void;
  setTimeframe(tf: Timeframe): void;
  getTimeframe(): Timeframe;
  /** Candles, line or area of closes; volume pane on or off. */
  setSeries(o: SeriesOptions): void;
  /** Percent mode anchored at a bar time; null = prices. */
  setPercentAnchor(t: number | null): void;
  /** Back to the live edge. */
  scrollToRealtime(): void;
  /** Manual size when autoSize is false. */
  resize(width: number, height: number): void;
  setOptions(opts: Pick<ChartOptions, 'theme' | 'locale' | 'dir' | 'labels' | 'timeZone' | 'ariaLabel'>): void;
  /** Feed statistics: applied, late, duplicate, invalid, stale, revised, seq gaps. */
  stats(): FeedStats & { bars: number; seqGaps: SeqGap[]; confirmedSeq: number };
  /** Missing intervals currently on screen. */
  gapsInView(): Gap[];
  /**
   * What is on screen as plain JSON (for AI agents, tests, tooling): timeframe, visible
   * range and OHLCV summary, newest and hovered bar, gaps, feed health, anchor.
   */
  describe(): ViewDescription;
  on<K extends keyof ChartEvents>(event: K, fn: Listener<ChartEvents[K]>): () => void;
  /** Remove every listener, timer, observer, animation frame and DOM node. */
  destroy(): void;
}

const resolveTheme = (t: ChartOptions['theme']): Theme =>
  t === 'dark' ? DARK : t === 'light' || t === undefined ? LIGHT : t;

/**
 * Create a chart inside `container`. Raw data lives only in this closure:
 * nothing is put on window or in DOM attributes.
 */
export function createChart(container: HTMLElement, options: ChartOptions = {}): Chart {
  if (!container || typeof container.appendChild !== 'function') throw new TypeError('createChart: container must be an element');
  const win = container.ownerDocument.defaultView ?? window;
  const model = new ChartModel({ timeframe: options.timeframe, staleAfter: (options.staleAfterSec ?? 5) * 1000 });
  let opts = { ...options };
  let series: Required<SeriesOptions> = { type: opts.series?.type ?? 'candles', volume: opts.series?.volume ?? true };
  model.showVolume = series.volume;
  const renderer = new CanvasRenderer(container, {
    series: series.type,
    theme: resolveTheme(opts.theme),
    labels: { ...EN, ...opts.labels },
    locale: opts.locale ?? 'en',
    dir: opts.dir ?? 'ltr',
    timeZone: opts.timeZone,
  });
  renderer.root.setAttribute('aria-label', opts.ariaLabel ?? 'Price chart');

  const ac = new AbortController();
  const listeners = new Map<keyof ChartEvents, Set<Listener<never>>>();
  const emit = <K extends keyof ChartEvents>(k: K, v: ChartEvents[K]) => {
    for (const fn of listeners.get(k) ?? []) {
      if (destroyed) break; // a listener may destroy the chart
      // A throwing listener must not break input or rendering: report it asynchronously.
      try {
        (fn as Listener<ChartEvents[K]>)(v);
      } catch (err) {
        queueMicrotask(() => {
          throw err;
        });
      }
    }
  };

  let width = 0;
  let height = 0;
  let raf = 0;
  let baseDirty = true;
  let destroyed = false;
  let lastSeqGapRev = -1;
  let lastSeqGapKey = '';
  let olderAsked = -1;

  let axisRight = 56;
  /** Width the price axis needs for the current prices and their decimals. */
  const neededAxis = () => {
    const bars = model.bars();
    const lastBar = bars[bars.length - 1];
    if (!lastBar) return 56;
    const sample = Math.max(Math.abs(lastBar.h), Math.abs(lastBar.l)) * 1.1;
    const decimals = decimalsFor(niceStep(Math.max(Math.abs(lastBar.c) * 0.0005, 1e-8)));
    return Math.max(56, renderer.axisWidth(sample, decimals));
  };
  const layout = () => {
    axisRight = neededAxis();
    model.setLayout({ width, height, axisRight, axisBottom: 28 });
  };
  /**
   * Re-layout only when live prices need a wider axis (e.g. 9,999.99 -> 10,000.00).
   * Grow only: the axis may already be wider for labels on screen (see draw), and shrinking
   * on every trade would make the plot jump.
   */
  const relayoutIfNeeded = () => {
    if (neededAxis() > axisRight) layout();
    // Back at the live edge, give back width the older labels needed (with some slack, so it
    // does not flip back and forth).
    else if (lastNeed > 0 && lastNeed < axisRight - 8 && model.time.following()) {
      axisRight = Math.max(56, lastNeed);
      model.setLayout({ width, height, axisRight, axisBottom: 28 });
    }
  };
  /** Axis width the last drawn frame needed. */
  let lastNeed = 0;

  const draw = () => {
    raf = 0;
    if (destroyed || width <= 0 || height <= 0) return;
    let f: Frame = model.frame(Date.now());
    // The estimate above uses the last bar only. Labels actually on screen (older, pricier
    // history; the "%" suffix) may need more: widen before drawing. Only ever grows until
    // the next layout, so this cannot oscillate.
    const need = renderer.axisWidthFor(f);
    if (need > axisRight && need < width / 2) {
      axisRight = need;
      model.setLayout({ width, height, axisRight, axisBottom: 28 });
      f = model.frame(Date.now());
      baseDirty = true;
    }
    lastNeed = renderer.axisWidthFor(f);
    if (baseDirty) {
      renderer.drawBase(f);
      baseDirty = model.animating(Date.now());
    }
    renderer.drawOverlay(f);
    if (baseDirty) schedule(true);
  };

  /** Request one frame; repeated calls in the same frame are merged. */
  const schedule = (base = true) => {
    if (destroyed) return;
    if (base) baseDirty = true;
    if (!raf) raf = win.requestAnimationFrame(draw);
  };

  const afterView = () => {
    schedule();
    if (model.needsOlder()) {
      const first = model.series.at(0);
      if (first && first.t !== olderAsked) {
        olderAsked = first.t;
        emit('needOlder', { before: first.t });
      }
    }
  };

  let dpr = win.devicePixelRatio || 1;
  /**
   * Resizing the canvas clears it, so draw right away instead of waiting for the next
   * frame (that waiting showed one blank frame per resize). Same size: nothing to do.
   */
  const setSize = (w: number, h: number, force = false) => {
    const nw = Number.isFinite(w) ? Math.max(0, Math.floor(w)) : 0;
    const nh = Number.isFinite(h) ? Math.max(0, Math.floor(h)) : 0;
    const nd = win.devicePixelRatio || 1;
    if (!force && nw === width && nh === height && nd === dpr) return;
    width = nw;
    height = nh;
    dpr = nd;
    renderer.resize(width, height, dpr);
    layout();
    baseDirty = true;
    if (raf) win.cancelAnimationFrame(raf);
    draw();
  };

  attachInput(renderer.root, {
    pan: (dx) => { model.pan(dx); afterView(); },
    zoom: (f, x) => {
      const before = model.time.spacing;
      model.zoom(f, x);
      afterView();
      return model.time.spacing !== before;
    },
    keyZoom: (f) => { model.zoom(f, model.time.width / 2); afterView(); },
    hover: (p) => {
      model.setPointer(p);
      const ch = model.frame(Date.now()).crosshair;
      // A copy: listeners must not be able to change the chart's data.
      emit('crosshair', ch ? { bar: ch.bar ? { ...ch.bar } : null, price: ch.price } : null);
      schedule(false);
      return ch !== null;
    },
    reset: () => { model.reset(); schedule(); },
    pick: (x, _y, mod) => {
      if (!mod) return;
      const before = model.anchorTime;
      model.anchorAtX(model.anchorTime === null ? x : null);
      if (model.anchorTime !== before) emit('anchor', model.anchorTime);
      schedule();
    },
  }, ac.signal);

  // Measure right away, so the chart has a size (and describe() a range) before the first
  // frame; the observer then follows every later change.
  const rect = container.getBoundingClientRect();
  setSize(rect.width, rect.height, true);
  // Moving the window to a screen with another pixel density does not resize anything:
  // listen for the density itself, so the canvas stays sharp.
  const watchDpr = () => {
    if (destroyed || typeof win.matchMedia !== 'function') return;
    win.matchMedia(`(resolution: ${dpr}dppx)`).addEventListener('change', () => {
      setSize(width, height);
      watchDpr();
    }, { once: true, signal: ac.signal });
  };
  watchDpr();
  // Visible keyboard focus (the canvas root is focusable).
  renderer.root.addEventListener('focus', () => {
    let keyboard = true;
    try {
      keyboard = renderer.root.matches(':focus-visible');
    } catch {
      // Older Safari: no :focus-visible selector; show the ring.
    }
    if (keyboard) renderer.root.style.outline = `2px solid ${renderer.opts.theme.accent}`;
  }, { signal: ac.signal });
  renderer.root.addEventListener('blur', () => (renderer.root.style.outline = 'none'), { signal: ac.signal });
  let ro: ResizeObserver | undefined;
  if (opts.autoSize !== false && typeof win.ResizeObserver === 'function') {
    ro = new win.ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r) setSize(r.width, r.height);
    });
    ro.observe(container);
  }

  // Once a second: refresh the "no updates for Ns" badge. Only redraws when it changes.
  let staleShown = false;
  const staleTimer = win.setInterval(() => {
    const f = model.frame(Date.now());
    if (f.stale || staleShown) schedule();
    staleShown = f.stale;
  }, 1000);

  const checkSeqGaps = () => {
    // Cheap check first: the set of missing seqs changes rarely, trades arrive often.
    const rev = model.series.seqGapsRevision;
    if (rev === lastSeqGapRev) return;
    lastSeqGapRev = rev;
    const gaps = model.series.seqGaps();
    const key = gaps.map((g) => `${g.from}-${g.to}`).join(',');
    if (key !== lastSeqGapKey) {
      lastSeqGapKey = key;
      if (gaps.length) emit('seqGap', gaps);
    }
  };

  const alive = () => {
    if (destroyed) throw new Error('chart is destroyed');
  };

  return {
    setHistory(bars, o) {
      alive();
      const hadAnchor = model.anchorTime !== null;
      // The feed clock starts now: no live event within staleAfter means "No updates".
      const n = model.setHistory(bars, o?.lastSeq, Date.now());
      olderAsked = -1;
      lastSeqGapRev = -1;
      lastSeqGapKey = '';
      if (hadAnchor) emit('anchor', null); // new data, no anchor: tell the app
      layout();
      afterView();
      return n;
    },
    mergeBars(bars, o) {
      alive();
      const n = model.mergeBars(bars, o?.lastSeq, Date.now());
      checkSeqGaps();
      layout();
      afterView();
      return n;
    },
    pushTrades(trades) {
      alive();
      const now = Date.now();
      const out = trades.map((t) => model.applyTrade(t, now));
      checkSeqGaps();
      relayoutIfNeeded();
      schedule();
      return out;
    },
    pushBars(updates) {
      alive();
      const now = Date.now();
      const out = updates.map((u) => model.applyBar(u, now));
      checkSeqGaps();
      relayoutIfNeeded();
      schedule();
      return out;
    },
    heartbeat(serverTime) {
      alive();
      model.heartbeat(Date.now(), serverTime);
      schedule();
    },
    setTimeframe(tf) {
      alive();
      if (tf === model.timeframe) return;
      model.setTimeframe(tf);
      layout();
      afterView();
      emit('timeframe', tf);
    },
    getTimeframe: () => {
      alive();
      return model.timeframe;
    },
    setSeries(o) {
      alive();
      series = { type: o.type ?? series.type, volume: o.volume ?? series.volume };
      model.showVolume = series.volume;
      renderer.setOptions({ ...renderer.opts, series: series.type });
      schedule();
    },
    setPercentAnchor(t) {
      alive();
      const before = model.anchorTime;
      // undefined or NaN would never equal itself and make synced charts recurse: treat as "off".
      model.setAnchorTime(typeof t === 'number' && Number.isFinite(t) ? t : null);
      // No event when nothing changed: two charts synced through 'anchor' must not recurse.
      if (model.anchorTime !== before) emit('anchor', model.anchorTime);
      schedule();
    },
    scrollToRealtime() {
      alive();
      model.reset();
      schedule();
    },
    resize(w, h) {
      alive();
      setSize(w, h);
    },
    setOptions(o) {
      alive();
      // Labels merge with the ones set before: patching one label keeps the rest translated.
      const next = { ...opts, ...o, labels: { ...opts.labels, ...o.labels } };
      // Validated by the renderer before any state changes: a bad locale throws, nothing breaks.
      renderer.setOptions({
        series: series.type,
        theme: resolveTheme(next.theme),
        labels: { ...EN, ...next.labels },
        locale: next.locale ?? 'en',
        dir: next.dir ?? 'ltr',
        timeZone: next.timeZone,
      });
      opts = next;
      if (o.ariaLabel !== undefined) renderer.root.setAttribute('aria-label', o.ariaLabel);
      layout();
      schedule();
    },
    stats: () => {
      alive();
      return model.stats();
    },
    gapsInView: () => {
      alive();
      return model.gapsInView();
    },
    describe: () => {
      alive();
      return model.describe(Date.now());
    },
    on(event, fn) {
      alive();
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(fn);
      return () => set.delete(fn);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      ac.abort();
      ro?.disconnect();
      win.clearInterval(staleTimer);
      if (raf) win.cancelAnimationFrame(raf);
      raf = 0;
      listeners.clear();
      renderer.destroy();
    },
  };
}
