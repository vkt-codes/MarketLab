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
  /** Mark the feed alive without data (e.g. a server heartbeat). */
  heartbeat(): void;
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
  setOptions(opts: Pick<ChartOptions, 'theme' | 'locale' | 'dir' | 'labels' | 'timeZone'>): void;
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
    for (const fn of listeners.get(k) ?? []) (fn as Listener<ChartEvents[K]>)(v);
  };

  let width = 0;
  let height = 0;
  let raf = 0;
  let baseDirty = true;
  let destroyed = false;
  let lastSeqGapKey = '';
  let olderAsked = -1;

  const layout = () => {
    const bars = model.bars();
    const lastBar = bars[bars.length - 1];
    const axisRight = Math.max(56, renderer.axisWidth(lastBar ? lastBar.h * 1.1 : 1000, 2));
    model.setLayout({ width, height, axisRight, axisBottom: 28 });
  };

  const draw = () => {
    raf = 0;
    if (destroyed || width <= 0 || height <= 0) return;
    const f: Frame = model.frame(Date.now());
    if (baseDirty) {
      renderer.drawBase(f);
      baseDirty = model.animating();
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

  const setSize = (w: number, h: number) => {
    width = Math.max(0, Math.floor(w));
    height = Math.max(0, Math.floor(h));
    renderer.resize(width, height, win.devicePixelRatio || 1);
    layout();
    schedule();
  };

  attachInput(renderer.root, {
    pan: (dx) => { model.pan(dx); afterView(); },
    zoom: (f, x) => { model.zoom(f, x); afterView(); },
    keyZoom: (f) => { model.zoom(f, model.time.width / 2); afterView(); },
    hover: (p) => {
      model.setPointer(p);
      const ch = model.frame(Date.now()).crosshair;
      emit('crosshair', ch ? { bar: ch.bar, price: ch.price } : null);
      schedule(false);
    },
    reset: () => { model.reset(); schedule(); },
    pick: (x, _y, mod) => {
      if (!mod) return;
      model.anchorAtX(model.anchorTime === null ? x : null);
      emit('anchor', model.anchorTime);
      schedule();
    },
  }, ac.signal);

  // Measure right away, so the chart has a size (and describe() a range) before the first
  // frame; the observer then follows every later change.
  const rect = container.getBoundingClientRect();
  setSize(rect.width, rect.height);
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
      const n = model.setHistory(bars, o?.lastSeq);
      olderAsked = -1;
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
      schedule();
      return out;
    },
    pushBars(updates) {
      alive();
      const now = Date.now();
      const out = updates.map((u) => model.applyBar(u, now));
      schedule();
      return out;
    },
    heartbeat() {
      alive();
      model.heartbeat(Date.now());
      schedule();
    },
    setTimeframe(tf) {
      alive();
      model.setTimeframe(tf);
      layout();
      afterView();
      emit('timeframe', tf);
    },
    getTimeframe: () => model.timeframe,
    setSeries(o) {
      alive();
      series = { type: o.type ?? series.type, volume: o.volume ?? series.volume };
      model.showVolume = series.volume;
      renderer.setOptions({ ...renderer.opts, series: series.type });
      schedule();
    },
    setPercentAnchor(t) {
      alive();
      model.setAnchorTime(t);
      emit('anchor', t);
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
      opts = { ...opts, ...o };
      renderer.setOptions({
        series: series.type,
        theme: resolveTheme(opts.theme),
        labels: { ...EN, ...opts.labels },
        locale: opts.locale ?? 'en',
        dir: opts.dir ?? 'ltr',
        timeZone: opts.timeZone,
      });
      layout();
      schedule();
    },
    stats: () => model.stats(),
    gapsInView: () => model.gapsInView(),
    describe: () => {
      alive();
      return model.describe(Date.now());
    },
    on(event, fn) {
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
