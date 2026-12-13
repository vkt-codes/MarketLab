import type { Frame } from '../core/state/model.ts';
import type { Bar } from '../core/types.ts';

export interface Theme {
  bg: string;
  text: string;
  muted: string;
  grid: string;
  up: string;
  down: string;
  volUp: string;
  volDown: string;
  crosshair: string;
  label: string;
  labelText: string;
  gap: string;
  stale: string;
  accent: string;
}

export const LIGHT: Theme = {
  bg: '#ffffff', text: '#1d2430', muted: '#6b7383', grid: '#eef0f3', up: '#12a37f', down: '#e0433a',
  volUp: 'rgba(18,163,127,.28)', volDown: 'rgba(224,67,58,.28)', crosshair: '#8a93a6', label: '#1d2430',
  labelText: '#ffffff', gap: '#b06d00', stale: '#8a93a6', accent: '#2f5bff',
};

export const DARK: Theme = {
  bg: '#0f141c', text: '#d9dee8', muted: '#8590a3', grid: '#1b2230', up: '#2bd19f', down: '#ff5d55',
  volUp: 'rgba(43,209,159,.25)', volDown: 'rgba(255,93,85,.25)', crosshair: '#6d7890', label: '#d9dee8',
  labelText: '#0f141c', gap: '#ffb84d', stale: '#6d7890', accent: '#7c9bff',
};

/** User-visible strings drawn on the canvas. `{n}` is replaced with a number. */
export interface Labels {
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  gap: string;
  stale: string;
  lost: string;
  pathTicks: string;
  pathBars: string;
  pathNone: string;
  anchor: string;
  empty: string;
}

export const EN: Labels = {
  open: 'O', high: 'H', low: 'L', close: 'C', volume: 'V',
  gap: '{n} missing', stale: 'No updates for {n}s', lost: 'Updates lost: {n}, refilling',
  pathTicks: 'Inside this bar (trades)', pathBars: 'Inside this bar (1m bars)', pathNone: 'No intra-bar data',
  anchor: '0% here', empty: 'No data',
};

export type SeriesType = 'candles' | 'line' | 'area';

export interface RenderOptions {
  /** How the series is drawn; the data and the core are the same for all types. */
  series?: SeriesType;
  theme: Theme;
  labels: Labels;
  locale: string;
  dir: 'ltr' | 'rtl';
  timeZone?: string;
}

const FONT = '12px system-ui, -apple-system, "Segoe UI", "Noto Sans", "Noto Sans Arabic", sans-serif';

/**
 * Canvas 2D renderer. Two layers: the base layer (candles, axes) is redrawn only when
 * data or the view changes; the overlay (crosshair, legend, intra-bar path) is cheap and
 * redrawn on every pointer move.
 */
export class CanvasRenderer {
  readonly root: HTMLDivElement;
  /**
   * Screen readers cannot see the canvas badges. Feed-health changes (stale, lost messages) are
   * announced here, once per change, not every second. A sibling of the root: the root's
   * role="img" makes everything inside it presentational.
   */
  private readonly live: HTMLDivElement;
  private liveKey = '';
  private readonly base: HTMLCanvasElement;
  private readonly over: HTMLCanvasElement;
  private readonly bctx: CanvasRenderingContext2D;
  private readonly octx: CanvasRenderingContext2D;
  private dpr = 1;
  private w = 0;
  private h = 0;
  opts: RenderOptions;
  private fmtTime!: Intl.DateTimeFormat;
  private fmtDay!: Intl.DateTimeFormat;
  private fmtDayUtc!: Intl.DateTimeFormat;
  private fmtFull!: Intl.DateTimeFormat;
  private fmtNum = new Map<number, Intl.NumberFormat>();

  constructor(container: HTMLElement, opts: RenderOptions) {
    this.opts = opts;
    const doc = container.ownerDocument;
    this.root = doc.createElement('div');
    this.root.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;touch-action:pan-y;user-select:none;-webkit-user-select:none;outline:none';
    this.root.tabIndex = 0;
    this.root.setAttribute('role', 'img');
    this.base = doc.createElement('canvas');
    this.over = doc.createElement('canvas');
    for (const c of [this.base, this.over]) {
      c.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block';
      this.root.appendChild(c);
    }
    this.bctx = this.base.getContext('2d')!;
    this.octx = this.over.getContext('2d')!;
    this.live = doc.createElement('div');
    this.live.setAttribute('role', 'status');
    this.live.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap';
    // Options first: an invalid locale or time zone throws before anything joins the page.
    this.setOptions(opts);
    container.appendChild(this.root);
    container.appendChild(this.live);
  }

  setOptions(opts: RenderOptions): void {
    const tz = opts.timeZone;
    // Build the formatters before changing any state: a bad locale/time zone throws here.
    new Intl.DateTimeFormat(opts.locale, { timeZone: tz });
    this.opts = opts;
    this.fmtTime = new Intl.DateTimeFormat(opts.locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz });
    this.fmtDay = new Intl.DateTimeFormat(opts.locale, { day: 'numeric', month: 'short', timeZone: tz });
    this.fmtDayUtc = new Intl.DateTimeFormat(opts.locale, { day: 'numeric', month: 'short', timeZone: 'UTC' });
    this.fmtFull = new Intl.DateTimeFormat(opts.locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz });
    this.fmtNum.clear();
    this.root.dir = opts.dir;
  }

  /** Width needed by the price axis for the given frame (measured text). */
  axisWidth(sample: number, decimals: number): number {
    this.bctx.font = FONT;
    return Math.ceil(this.bctx.measureText(this.num(sample, decimals)).width) + 20;
  }

  /**
   * Width the price axis needs for what this frame actually shows: every tick label
   * (with the "%" suffix in percent mode, and prices from older history on screen) and the
   * last-price tag.
   */
  axisWidthFor(f: Frame): number {
    this.bctx.font = FONT;
    const sfx = f.percent ? '%' : '';
    let w = 0;
    for (const p of f.priceTicks) w = Math.max(w, this.bctx.measureText(this.num(p.value, f.priceDecimals) + sfx).width);
    if (f.last) w = Math.max(w, this.bctx.measureText(this.num(f.last.price, f.valueDecimals)).width);
    return Math.ceil(w) + 20;
  }

  resize(width: number, height: number, dpr: number): void {
    this.w = Math.max(0, Math.floor(width));
    this.h = Math.max(0, Math.floor(height));
    this.dpr = dpr > 0 ? dpr : 1;
    for (const c of [this.base, this.over]) {
      c.width = Math.round(this.w * this.dpr);
      c.height = Math.round(this.h * this.dpr);
    }
  }

  num(v: number, decimals: number): string {
    let f = this.fmtNum.get(decimals);
    if (!f) {
      f = new Intl.NumberFormat(this.opts.locale, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
      this.fmtNum.set(decimals, f);
    }
    return f.format(v);
  }

  private tr(s: string, n: number | string): string {
    return s.replace('{n}', typeof n === 'number' ? this.num(n, 0) : n);
  }

  drawBase(f: Frame): void {
    const ctx = this.bctx;
    const t = this.opts.theme;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.direction = this.opts.dir;
    ctx.font = FONT;
    ctx.fillStyle = t.bg;
    ctx.fillRect(0, 0, this.w, this.h);
    const { plot } = f;
    if (f.empty) {
      ctx.fillStyle = t.muted;
      ctx.textAlign = 'center';
      ctx.fillText(this.opts.labels.empty, plot.w / 2, plot.h / 2);
      return;
    }

    // Grid.
    ctx.strokeStyle = t.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const p of f.priceTicks) {
      const y = Math.round(p.y) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(plot.w, y);
    }
    for (const tt of f.timeTicks) {
      const x = Math.round(tt.x) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plot.h);
    }
    ctx.stroke();

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plot.w, plot.h);
    ctx.clip();

    // Gaps (feature A): a hatched band where bars are missing, with a count.
    let labelEnd = -Infinity;
    for (const g of f.gaps) {
      const x = Math.round(g.x);
      ctx.fillStyle = t.gap;
      ctx.globalAlpha = 0.12;
      ctx.fillRect(x - Math.max(3, f.spacing * 0.35), 0, Math.max(6, f.spacing * 0.7), plot.h);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = t.gap;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, plot.h);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = t.gap;
      ctx.textAlign = 'center';
      // Below the legend (which may wrap to three lines on narrow screens). Labels of gaps
      // close together would overlap: the band still marks each gap, the text is skipped.
      const label = this.tr(this.opts.labels.gap, g.missing);
      const half = ctx.measureText(label).width / 2;
      if (x - half > labelEnd + 6) {
        ctx.fillText(label, x, 66);
        labelEnd = x + half;
      }
    }

    // Volume.
    const bw = Math.max(1, Math.floor(f.spacing * 0.7));
    for (const c of f.candles) {
      if (c.v <= 0) continue;
      ctx.fillStyle = c.up ? t.volUp : t.volDown;
      ctx.fillRect(Math.round(c.x - bw / 2), Math.round(plot.h - c.v), bw, Math.ceil(c.v));
    }

    const stale = f.stale;
    const type = this.opts.series ?? 'candles';
    if (type !== 'candles' && f.candles.length > 0) {
      // Line / area of closes. The last point turns grey when the feed is stale.
      const first = f.candles[0];
      const lastC = f.candles[f.candles.length - 1];
      const color = t.accent;
      if (type === 'area') {
        // Any CSS colour works: transparency comes from globalAlpha, not from editing the string.
        ctx.fillStyle = t.accent;
        ctx.globalAlpha = 0.18;
        // One filled segment per run of bars without a gap.
        let start = first;
        ctx.beginPath();
        ctx.moveTo(first.x, f.volumeTop);
        f.candles.forEach((c, i) => {
          if (i > 0 && c.gapBefore) {
            ctx.lineTo(f.candles[i - 1].x, f.volumeTop);
            ctx.lineTo(start.x, f.volumeTop);
            ctx.moveTo(c.x, f.volumeTop);
            start = c;
          }
          ctx.lineTo(c.x, c.c);
        });
        ctx.lineTo(lastC.x, f.volumeTop);
        ctx.lineTo(start.x, f.volumeTop);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      // The line breaks at missing intervals instead of drawing across them.
      f.candles.forEach((c, i) => (i === 0 || c.gapBefore ? ctx.moveTo(c.x, c.c) : ctx.lineTo(c.x, c.c)));
      ctx.stroke();
      // Stale feed: only the newest segment greys out, like the newest candle.
      const n = f.candles.length;
      if (stale && lastC.newest && n > 1 && !lastC.gapBefore) {
        ctx.strokeStyle = t.stale;
        ctx.beginPath();
        ctx.moveTo(f.candles[n - 2].x, f.candles[n - 2].c);
        ctx.lineTo(lastC.x, lastC.c);
        ctx.stroke();
      }
      ctx.lineWidth = 1;
      for (const c of f.candles) {
        if (c.revised <= 0) continue;
        ctx.globalAlpha = c.revised;
        ctx.strokeStyle = t.accent;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(c.x, c.c, 6, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.lineWidth = 1;
      }
    }

    // Candles.
    for (let i = 0; i < f.candles.length && type === 'candles'; i++) {
      const c = f.candles[i];
      // Only the newest bar of the series greys out when stale, not the last one on screen.
      const color = c.newest && stale ? t.stale : c.up ? t.up : t.down;
      ctx.fillStyle = color;
      const x = Math.round(c.x);
      ctx.fillRect(x, Math.round(c.h), 1, Math.max(1, Math.round(c.l - c.h)));
      const top = Math.round(Math.min(c.o, c.c));
      const hgt = Math.max(1, Math.round(Math.abs(c.o - c.c)));
      ctx.fillRect(Math.round(c.x - bw / 2), top, bw, hgt);
      if (c.revised > 0) {
        // Feature A: a corrected bar is outlined, fading out.
        ctx.globalAlpha = c.revised;
        ctx.strokeStyle = t.accent;
        ctx.lineWidth = 2;
        ctx.strokeRect(Math.round(c.x - bw / 2) - 3, Math.round(c.h) - 3, bw + 6, Math.round(c.l - c.h) + 6);
        ctx.globalAlpha = 1;
        ctx.lineWidth = 1;
      }
    }

    // Percent anchor (feature C): a dashed line and a "0% here" tag at the top.
    if (f.anchor) {
      const ax = Math.round(f.anchor.x) + 0.5;
      ctx.strokeStyle = t.accent;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(ax, 0);
      ctx.lineTo(ax, plot.h);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.direction = this.opts.dir;
      const label = this.opts.labels.anchor;
      const w = ctx.measureText(label).width + 12;
      const lx = Math.min(Math.max(ax - w / 2, 2), plot.w - w - 2);
      ctx.fillStyle = t.accent;
      // Above the status badges (stale / lost), which stack up from the volume line.
      const badgeCount = (stale ? 1 : 0) + (f.lostUpdates > 0 ? 1 : 0);
      const ty = f.volumeTop - 26 - badgeCount * 24;
      ctx.fillRect(lx, ty, w, 18);
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, lx + w / 2, ty + 9);
      ctx.textBaseline = 'alphabetic';
      ctx.direction = 'ltr';
    }

    // Last price line.
    if (f.last) {
      ctx.strokeStyle = stale ? t.stale : f.last.up ? t.up : t.down;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(0, Math.round(f.last.y) + 0.5);
      ctx.lineTo(plot.w, Math.round(f.last.y) + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();

    // Axes.
    ctx.fillStyle = t.bg;
    ctx.fillRect(plot.w, 0, this.w - plot.w, this.h);
    ctx.fillRect(0, plot.h, this.w, this.h - plot.h);
    ctx.strokeStyle = t.grid;
    ctx.beginPath();
    ctx.moveTo(plot.w + 0.5, 0);
    ctx.lineTo(plot.w + 0.5, plot.h);
    ctx.moveTo(0, plot.h + 0.5);
    ctx.lineTo(plot.w, plot.h + 0.5);
    ctx.stroke();

    ctx.fillStyle = t.muted;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.direction = 'ltr';
    for (const p of f.priceTicks) {
      if (p.y < 6 || p.y > f.volumeTop - 6) continue;
      // Do not draw a tick label under the last-price tag.
      if (f.last && Math.abs(p.y - f.last.y) < 18) continue;
      ctx.fillText(this.num(p.value, f.priceDecimals) + (f.percent ? '%' : ''), plot.w + 8, p.y);
    }
    ctx.textAlign = 'center';
    // Dates may contain words (e.g. Arabic month names): use the locale's direction.
    ctx.direction = this.opts.dir;
    // A date label wherever the day changes in the display time zone. With ticks a day or more
    // apart (1d bars, aligned to UTC), every label is a date, formatted in UTC so a daily bar
    // is never labelled with the previous day west of UTC.
    const daily = f.timeTicks.length > 1 && f.timeTicks[1].t - f.timeTicks[0].t >= 86_400_000;
    let prevDay = '';
    for (const tt of f.timeTicks) {
      const day = (daily ? this.fmtDayUtc : this.fmtDay).format(tt.t);
      const isDay = daily || (prevDay !== '' && day !== prevDay);
      prevDay = day;
      // Skip labels that would be cut by the edges.
      if (tt.x < 24 || tt.x > plot.w - 24) continue;
      ctx.fillStyle = isDay ? t.text : t.muted;
      ctx.fillText(isDay ? day : this.fmtTime.format(tt.t), tt.x, plot.h + 14);
    }

    // Last price label on the axis.
    if (f.last) {
      const label = this.num(f.last.price, f.valueDecimals);
      this.tag(ctx, plot.w, f.last.y, label, stale ? t.stale : f.last.up ? t.up : t.down, '#fff');
    }

    // Status badges (feature A): stale feed and lost messages.
    ctx.direction = this.opts.dir;
    const badges: [string, string][] = [];
    if (stale && f.staleMs !== null) badges.push([this.tr(this.opts.labels.stale, Math.floor(f.staleMs / 1000)), t.stale]);
    if (f.lostUpdates > 0) badges.push([this.tr(this.opts.labels.lost, f.lostUpdates), t.gap]);
    const key = `${stale ? 1 : 0}|${f.lostUpdates > 0 ? 1 : 0}`;
    if (key !== this.liveKey) {
      this.liveKey = key;
      this.live.textContent = badges.map(([text]) => text).join('. ');
    }
    let by = f.volumeTop - 14;
    for (const [text, color] of badges) {
      this.badge(ctx, text, color, by, plot.w);
      by -= 24;
    }
    ctx.textBaseline = 'alphabetic';
  }

  drawOverlay(f: Frame): void {
    const ctx = this.octx;
    const t = this.opts.theme;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    ctx.font = FONT;
    const ch = f.crosshair;
    const { plot } = f;
    if (!ch || f.empty) {
      this.legend(ctx, f, null);
      return;
    }
    ctx.strokeStyle = t.crosshair;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(Math.round(ch.x) + 0.5, 0);
    ctx.lineTo(Math.round(ch.x) + 0.5, plot.h);
    ctx.moveTo(0, Math.round(ch.y) + 0.5);
    ctx.lineTo(plot.w, Math.round(ch.y) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.direction = 'ltr';
    ctx.textBaseline = 'middle';
    const pv = f.percent && f.anchor ? (ch.price / f.anchor.price - 1) * 100 : ch.price;
    this.tag(ctx, plot.w, ch.y, this.num(pv, f.priceDecimals) + (f.percent ? '%' : ''), t.label, t.labelText);
    if (ch.bar) {
      // Daily bars are UTC days, as on the axis: label them by their UTC date, not local time.
      const text = (f.interval >= 86_400_000 ? this.fmtDayUtc : this.fmtFull).format(ch.bar.t);
      const w = ctx.measureText(text).width + 12;
      const x = Math.max(0, Math.min(ch.x - w / 2, plot.w - w));
      ctx.fillStyle = t.label;
      ctx.fillRect(x, plot.h + 2, w, 20);
      ctx.fillStyle = t.labelText;
      ctx.textAlign = 'center';
      ctx.fillText(text, x + w / 2, plot.h + 12);
    }
    ctx.textBaseline = 'alphabetic';
    this.legend(ctx, f, ch.bar);
    if (ch.bar && ch.path) this.path(ctx, f, ch.x, ch.y);
  }

  /** OHLCV legend at the top start corner. */
  private legend(ctx: CanvasRenderingContext2D, f: Frame, bar: Bar | null): void {
    const t = this.opts.theme;
    const L = this.opts.labels;
    ctx.direction = this.opts.dir;
    ctx.textBaseline = 'top';
    const rtl = this.opts.dir === 'rtl';
    ctx.textAlign = rtl ? 'right' : 'left';
    const x0 = rtl ? f.plot.w - 8 : 8;
    if (!bar) return;
    // The instrument's precision, not the axis step (a percent axis or a wide range would round it).
    const d = f.valueDecimals;
    const up = bar.c >= bar.o;
    const chg = bar.o ? ((bar.c - bar.o) / bar.o) * 100 : 0;
    const parts: [string, string][] = [
      [`${L.open} ${this.num(bar.o, d)}`, t.text],
      [`${L.high} ${this.num(bar.h, d)}`, t.text],
      [`${L.low} ${this.num(bar.l, d)}`, t.text],
      [`${L.close} ${this.num(bar.c, d)}`, up ? t.up : t.down],
      [`${chg >= 0 ? '+' : ''}${this.num(chg, 2)}%`, up ? t.up : t.down],
      [`${L.volume} ${this.num(bar.v, 0)}`, t.muted],
    ];
    let x = x0;
    let y = 8;
    for (const [text, color] of parts) {
      const w = ctx.measureText(text).width + 10;
      if ((rtl ? x0 - (x - w) : x + w) > f.plot.w - 16) {
        x = x0;
        y += 16;
      }
      ctx.fillStyle = color;
      ctx.fillText(text, x, y);
      x += rtl ? -w : w;
    }
    ctx.textBaseline = 'alphabetic';
  }

  /** Feature B: inset with the price path inside the hovered bar. */
  private path(ctx: CanvasRenderingContext2D, f: Frame, cx: number, cy: number): void {
    const ch = f.crosshair!;
    const p = ch.path!;
    const t = this.opts.theme;
    const L = this.opts.labels;
    const W = Math.min(180, f.plot.w - 16);
    const H = p.points.length < 2 ? 26 : 92;
    if (W < 80 || f.plot.h < 132) return;
    let x = cx + 16;
    if (x + W > f.plot.w - 4) x = cx - 16 - W;
    x = Math.max(4, x);
    let y = cy - H - 16;
    if (y < 44) y = cy + 16;
    y = Math.min(y, f.plot.h - H - 4);

    ctx.fillStyle = t.bg;
    ctx.globalAlpha = 0.94;
    ctx.fillRect(x, y, W, H);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = t.grid;
    ctx.strokeRect(x + 0.5, y + 0.5, W - 1, H - 1);
    ctx.fillStyle = t.muted;
    ctx.direction = this.opts.dir;
    ctx.textBaseline = 'top';
    ctx.textAlign = this.opts.dir === 'rtl' ? 'right' : 'left';
    const title = p.source === 'ticks' ? L.pathTicks : p.source === 'bars' ? L.pathBars : L.pathNone;
    ctx.fillText(title, this.opts.dir === 'rtl' ? x + W - 8 : x + 8, y + 6, W - 16);
    ctx.textBaseline = 'alphabetic';
    if (p.points.length < 2) return;

    const px = x + 8;
    const py = y + 26;
    const pw = W - 16;
    const ph = H - 34;
    const span = p.hi - p.lo || 1;
    const Y = (v: number) => py + ((p.hi - v) / span) * ph;
    // High/low guides.
    ctx.strokeStyle = t.grid;
    ctx.beginPath();
    ctx.moveTo(px, Math.round(Y(p.hi)) + 0.5);
    ctx.lineTo(px + pw, Math.round(Y(p.hi)) + 0.5);
    ctx.moveTo(px, Math.round(Y(p.lo)) + 0.5);
    ctx.lineTo(px + pw, Math.round(Y(p.lo)) + 0.5);
    ctx.stroke();
    const up = p.points[p.points.length - 1].p >= p.points[0].p;
    ctx.strokeStyle = up ? t.up : t.down;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    p.points.forEach((pt, i) => {
      const X = px + Math.min(1, Math.max(0, pt.tx)) * pw;
      if (i === 0) ctx.moveTo(X, Y(pt.p));
      else ctx.lineTo(X, Y(pt.p));
    });
    ctx.stroke();
    ctx.lineWidth = 1;
  }

  private tag(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, bg: string, fg: string): void {
    ctx.font = FONT;
    const w = Math.max(0, Math.min(this.w - x, ctx.measureText(text).width + 14));
    ctx.fillStyle = bg;
    ctx.fillRect(x, Math.round(y - 10), w, 20);
    ctx.fillStyle = fg;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.direction = 'ltr';
    ctx.fillText(text, x + 7, y);
  }

  private badge(ctx: CanvasRenderingContext2D, text: string, color: string, y: number, plotW: number): void {
    const rtl = this.opts.dir === 'rtl';
    const w = ctx.measureText(text).width + 16;
    const x = rtl ? plotW - 8 - w : 8;
    ctx.fillStyle = this.opts.theme.bg;
    ctx.globalAlpha = 0.9;
    ctx.fillRect(x, y - 11, w, 22);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.strokeRect(x + 0.5, y - 10.5, w - 1, 21);
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.textAlign = rtl ? 'right' : 'left';
    ctx.fillText(text, rtl ? x + w - 8 : x + 8, y);
  }

  destroy(): void {
    this.root.remove();
    this.live.remove();
    // Release the backing stores right away (iOS keeps canvas memory until GC otherwise).
    for (const c of [this.base, this.over]) {
      c.width = 0;
      c.height = 0;
    }
  }
}
