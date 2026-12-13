// Synthetic market for the demo stand: a seeded random walk per symbol.
// History is pre-generated as 1-minute bars; live trades arrive about once a second.
import { SIM_SYMBOLS, type BarDto, type SourceId } from '../../shared/feed.ts';
import type { FeedSource, HistorySlice, SourceCorrection, SourceTrade } from './source.ts';

type SymbolName = string;

export const MINUTE = 60_000;
/** 7 days of 1-minute history: enough for about 7 daily and 40 four-hour candles. */
export const HISTORY_MINUTES = 7 * 24 * 60;

export interface LiveTrade {
  symbol: SymbolName;
  seq: number;
  t: number;
  p: number;
  q: number;
}

interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** Small deterministic PRNG (mulberry32) so runs are reproducible. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round2 = (v: number) => Math.round(v * 100) / 100;
const round4 = (v: number) => Math.round(v * 10_000) / 10_000;

class SymbolMarket {
  readonly bars: Bar[] = [];
  seq = 0;
  price: number;
  private readonly rnd: () => number;
  private vol: number;
  haltUntil = 0;
  readonly name: SymbolName;

  constructor(name: SymbolName, seed: number, start: number, now: number) {
    this.name = name;
    this.rnd = prng(seed);
    this.price = 80 + seed * 37;
    this.vol = 0.0012;
    // Pre-generate history, with one trading halt a few hours ago (a real missing interval).
    const haltFrom = Math.floor((now - 5 * 3_600_000) / MINUTE) * MINUTE;
    const haltTo = haltFrom + 12 * MINUTE;
    // Up to and including the current minute: if the first live trade lands in the next
    // minute (stand created at hh:mm:59.99), the current one must not be left empty.
    for (let t = start; t <= Math.floor(now / MINUTE) * MINUTE; t += MINUTE) {
      if (t >= haltFrom && t < haltTo) continue;
      this.bars.push(this.genBar(t));
    }
  }

  private step(scale: number): number {
    // Volatility regime drifts slowly so the chart has calm and busy stretches.
    this.vol = Math.min(0.004, Math.max(0.0004, this.vol * (1 + (this.rnd() - 0.5) * 0.1)));
    const shock = (this.rnd() + this.rnd() + this.rnd() - 1.5) * this.vol * scale;
    this.price = Math.max(1, round2(this.price * (1 + shock)));
    return this.price;
  }

  private genBar(t: number): Bar {
    const o = this.price;
    let h = o;
    let l = o;
    let c = o;
    for (let i = 0; i < 6; i++) {
      c = this.step(0.6);
      h = Math.max(h, c);
      l = Math.min(l, c);
    }
    return { t, o, h, l, c, v: round4(20 + this.rnd() * 180) };
  }

  /** Produce one live trade at time `t`, updating the bar it belongs to. */
  trade(t: number): LiveTrade | null {
    if (t < this.haltUntil) return null;
    const p = this.step(0.35);
    const q = round4(0.1 + this.rnd() * 4);
    const bt = Math.floor(t / MINUTE) * MINUTE;
    const last = this.bars[this.bars.length - 1];
    if (last && last.t === bt) {
      last.h = Math.max(last.h, p);
      last.l = Math.min(last.l, p);
      last.c = p;
      last.v = round4(last.v + q);
    } else {
      this.bars.push({ t: bt, o: p, h: p, l: p, c: p, v: q });
    }
    this.seq++;
    return { symbol: this.name, seq: this.seq, t, p, q };
  }

  /** Simulate a corrected bad print: the exchange revises a recent closed bar. */
  correct(): Bar | null {
    const i = this.bars.length - 3;
    const b = this.bars[i];
    if (!b) return null;
    const fixed = { ...b, h: round2(Math.max(b.o, b.c) + (b.h - Math.max(b.o, b.c)) * 0.3), v: round4(b.v * 0.9) };
    this.bars[i] = fixed;
    return fixed;
  }
}

export const toDto = (b: Bar): BarDto => ({
  t: b.t,
  o: b.o.toFixed(2),
  h: b.h.toFixed(2),
  l: b.l.toFixed(2),
  c: b.c.toFixed(2),
  v: b.v.toFixed(4),
});

export class Market {
  private readonly symbols = new Map<SymbolName, SymbolMarket>();

  constructor(now = Date.now()) {
    const start = Math.floor(now / MINUTE) * MINUTE - HISTORY_MINUTES * MINUTE;
    SIM_SYMBOLS.forEach((s, i) => this.symbols.set(s, new SymbolMarket(s, i + 1, start, now)));
  }

  private get(symbol: SymbolName): SymbolMarket {
    const m = this.symbols.get(symbol);
    if (!m) throw new RangeError('unknown symbol');
    return m;
  }

  has(symbol: SymbolName): boolean {
    return this.symbols.has(symbol);
  }

  /** One tick of the market clock: at most one trade per symbol. */
  tick(t: number): LiveTrade[] {
    const out: LiveTrade[] = [];
    for (const m of this.symbols.values()) {
      const tr = m.trade(t);
      if (tr) out.push(tr);
    }
    return out;
  }

  seq(symbol: SymbolName): number {
    return this.get(symbol).seq;
  }

  /** Snapshot of bars plus the sequence they already include (atomic: single thread). */
  history(symbol: SymbolName, q: { from?: number; before?: number; limit: number }) {
    const m = this.get(symbol);
    let bars = m.bars;
    if (q.from !== undefined) bars = bars.filter((b) => b.t >= q.from!);
    if (q.before !== undefined) bars = bars.filter((b) => b.t < q.before!);
    const more = bars.length > q.limit || (bars.length > 0 && bars[0].t > m.bars[0].t);
    const slice = q.from !== undefined ? bars.slice(0, q.limit) : bars.slice(-q.limit);
    return { bars: slice.map(toDto), lastSeq: m.seq, more };
  }

  /** Stop trading for `ms` (creates a real gap in the data); one symbol or all. */
  halt(ms: number, now: number, symbol?: SymbolName): void {
    for (const m of this.symbols.values()) if (!symbol || m.name === symbol) m.haltUntil = now + ms;
  }

  correction(symbol: SymbolName) {
    const m = this.get(symbol);
    const b = m.correct();
    return b ? { bars: [toDto(b)], lastSeq: m.seq } : null;
  }
}

/** Simulation source: the synthetic market on its own clock, plus sim-only faults. */
export class SimSource implements FeedSource {
  readonly id: SourceId = 'sim';
  readonly symbols: readonly string[] = SIM_SYMBOLS;
  private readonly market: Market;
  private readonly tickMs: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private tradeFns: ((t: SourceTrade) => void)[] = [];
  private corrFns: ((c: SourceCorrection) => void)[] = [];

  constructor(o: { tickMs?: number; now?: () => number } = {}) {
    this.now = o.now ?? Date.now;
    this.market = new Market(this.now());
    this.tickMs = o.tickMs ?? 1000;
  }

  unavailableReason(): string | null {
    return null;
  }

  alive(): boolean {
    return true;
  }

  onTrade(fn: (t: SourceTrade) => void): void {
    this.tradeFns.push(fn);
  }

  onCorrection(fn: (c: SourceCorrection) => void): void {
    this.corrFns.push(fn);
  }

  seq(symbol: string): number {
    return this.market.has(symbol) ? this.market.seq(symbol) : 0;
  }

  history(symbol: string, q: { from?: number; before?: number; limit: number }): Promise<HistorySlice> {
    return Promise.resolve(this.market.history(symbol, q));
  }

  start(): void {
    this.timer = setInterval(() => {
      for (const tr of this.market.tick(this.now())) for (const fn of this.tradeFns) fn(tr);
    }, this.tickMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Sim-only fault: trading in one symbol stops, so its bars are genuinely missing. */
  halt(ms: number, symbol?: string): void {
    this.market.halt(ms, this.now(), symbol);
  }

  /** Sim-only fault: the "exchange" corrects a recent bar of every symbol. */
  correct(): void {
    for (const s of this.symbols) {
      const fix = this.market.correction(s);
      if (fix) for (const fn of this.corrFns) fn({ symbol: s, ...fix });
    }
  }
}
