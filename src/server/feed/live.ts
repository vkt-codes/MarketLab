// Live source: Twelve Data. ONE upstream WebSocket for all symbols (the plan allows only
// 3 connections per key), fanned out to any number of our clients by the stand.
// The API key stays on the server: browsers never talk to Twelve Data.
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { WebSocket } from 'ws';
import type { SourceId } from '../../shared/feed.ts';
import { BarBook, MINUTE, type NumBar } from './bar-book.ts';
import type { FeedSource, HistorySlice, SourceCorrection, SourceTrade } from './source.ts';

export interface TwelveDataOptions {
  apiKey: string | undefined;
  symbols: readonly string[];
  restBase?: string;
  wsBase?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Re-fetch official bars this often to correct live-built ones (ms). */
  reconcileMs?: number;
  /** How much 1-minute history to load at start (ms). Default 7 days. */
  historyMs?: number;
  heartbeatMs?: number;
  /** First retry delay after a failed start (ms); doubles each time. */
  retryBaseMs?: number;
}

// External payloads: validated before use; unknown extra fields are allowed (rule 6, explicit).
const RestBar = Type.Object(
  {
    datetime: Type.String({ maxLength: 32 }),
    open: Type.String({ maxLength: 64 }),
    high: Type.String({ maxLength: 64 }),
    low: Type.String({ maxLength: 64 }),
    close: Type.String({ maxLength: 64 }),
    volume: Type.Optional(Type.String({ maxLength: 64 })),
  },
  { additionalProperties: true },
);
const RestOk = Type.Object(
  { status: Type.Literal('ok'), values: Type.Array(RestBar, { maxItems: 5000 }) },
  { additionalProperties: true },
);
const RestError = Type.Object(
  { status: Type.Literal('error'), code: Type.Integer(), message: Type.String() },
  { additionalProperties: true },
);
const PriceEvent = Type.Object(
  { event: Type.Literal('price'), symbol: Type.String({ maxLength: 32 }), timestamp: Type.Number(), price: Type.Number() },
  { additionalProperties: true },
);

/** "2026-12-13 10:15:00" in UTC (we request timezone=UTC) -> epoch ms. */
export function parseUtc(dt: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(dt);
  if (!m) return Number.NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
}

export function restToBars(values: readonly { datetime: string; open: string; high: string; low: string; close: string; volume?: string }[]): NumBar[] {
  const out: NumBar[] = [];
  for (const v of values) {
    const b = { t: parseUtc(v.datetime), o: Number(v.open), h: Number(v.high), l: Number(v.low), c: Number(v.close), v: v.volume === undefined ? 0 : Number(v.volume) };
    if ([b.t, b.o, b.h, b.l, b.c, b.v].every(Number.isFinite) && b.h >= b.l) out.push(b);
  }
  return out.sort((a, b) => a.t - b.t);
}

export class TwelveDataSource implements FeedSource {
  readonly id: SourceId = 'live';
  readonly symbols: readonly string[];
  private readonly key: string | undefined;
  private readonly restBase: string;
  private readonly wsBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly reconcileMs: number;
  private readonly heartbeatMs: number;
  private readonly historyMs: number;
  private readonly retryBaseMs: number;
  private readonly books = new Map<string, BarBook>();
  private readonly seqs = new Map<string, number>();
  private tradeFns: ((t: SourceTrade) => void)[] = [];
  private corrFns: ((c: SourceCorrection) => void)[] = [];
  private ws: WebSocket | null = null;
  private lastMsgAt = 0;
  private reason: string | null = null;
  private keyRejected = false;
  private lastOpenReconcile = -Infinity;
  private stopped = false;
  private retry = 0;
  // One handle each: retries replace, never accumulate.
  private startTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private hbTimer: ReturnType<typeof setInterval> | undefined;
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;
  /** Upstream connections opened so far (a test checks there is only one at a time). */
  connectionsOpened = 0;
  invalidUpstream = 0;

  constructor(o: TwelveDataOptions) {
    this.key = o.apiKey?.trim() || undefined;
    this.symbols = o.symbols;
    this.restBase = o.restBase ?? 'https://api.twelvedata.com';
    this.wsBase = o.wsBase ?? 'wss://ws.twelvedata.com/v1/quotes/price';
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.now = o.now ?? Date.now;
    this.reconcileMs = o.reconcileMs ?? 5 * MINUTE;
    this.heartbeatMs = o.heartbeatMs ?? 10_000;
    this.historyMs = o.historyMs ?? 7 * 24 * 60 * MINUTE;
    this.retryBaseMs = o.retryBaseMs ?? 5000;
    for (const s of this.symbols) {
      this.books.set(s, new BarBook());
      this.seqs.set(s, 0);
    }
    if (!this.key) this.reason = 'TWELVEDATA_API_KEY is not set';
  }

  unavailableReason(): string | null {
    return this.reason;
  }

  alive(now: number): boolean {
    return this.ws?.readyState === WebSocket.OPEN && now - this.lastMsgAt < 15_000;
  }

  onTrade(fn: (t: SourceTrade) => void): void {
    this.tradeFns.push(fn);
  }

  onCorrection(fn: (c: SourceCorrection) => void): void {
    this.corrFns.push(fn);
  }

  seq(symbol: string): number {
    return this.seqs.get(symbol) ?? 0;
  }

  history(symbol: string, q: { from?: number; before?: number; limit: number }): Promise<HistorySlice> {
    const book = this.books.get(symbol);
    if (!book) return Promise.resolve({ bars: [], lastSeq: 0, more: false });
    return Promise.resolve({ ...book.slice(q), lastSeq: this.seq(symbol) });
  }

  async start(attempt = 0): Promise<void> {
    if (!this.key || this.stopped) return;
    // History first (7 days, paged: 3 REST calls per symbol), then the single live connection.
    // A symbol whose history failed (e.g. 429 while the next one succeeded) also triggers a retry.
    let failed = false;
    for (const s of this.symbols) if (!(await this.loadHistory(s))) failed = true;
    if (this.stopped) return;
    if (this.reason || failed) {
      // A rejected key is final. Anything else (429, network) is retried with backoff,
      // so a blip at deploy time does not leave live data off until the next restart.
      if (this.keyRejected) return;
      const delay = Math.min(5 * MINUTE, this.retryBaseMs * 2 ** attempt) * (0.8 + Math.random() * 0.4);
      clearTimeout(this.startTimer);
      this.startTimer = setTimeout(() => void this.start(attempt + 1), delay);
      return;
    }
    this.connect();
    this.reconcileTimer = setInterval(() => void this.reconcile(), this.reconcileMs);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.startTimer);
    clearTimeout(this.reconnectTimer);
    clearInterval(this.hbTimer);
    clearInterval(this.reconcileTimer);
    this.ws?.terminate();
    this.ws = null;
  }

  /**
   * Load `historyMs` of 1-minute bars, newest page first, 5000 bars per request (the API
   * maximum), paging back with end_date. 7 days = 3 requests per symbol.
   */
  /** Returns false when the first page failed (nothing loaded for this symbol). */
  private async loadHistory(symbol: string): Promise<boolean> {
    const book = this.books.get(symbol)!;
    const since = this.now() - this.historyMs;
    let end: number | undefined;
    for (let page = 0; page < 10 && !this.stopped; page++) {
      const bars = await this.fetchBars(symbol, 5000, end);
      if (!bars) return page > 0;
      if (bars.length === 0) return true;
      book.merge(bars.filter((b) => b.t >= since));
      const first = bars[0].t;
      if (first <= since || bars.length < 5000) return true;
      end = first - MINUTE;
    }
    return true;
  }

  /**
   * One REST call. Only `start()` turns errors into `reason` (source unavailable); during
   * normal operation (`soft`) a transient error does not take a working live source down.
   */
  private async fetchBars(symbol: string, size: number, endT?: number, soft = false): Promise<NumBar[] | null> {
    const params = new URLSearchParams({ symbol, interval: '1min', outputsize: String(size), timezone: 'UTC', order: 'asc', format: 'JSON' });
    if (endT !== undefined) params.set('end_date', new Date(endT).toISOString().slice(0, 19).replace('T', ' '));
    try {
      const res = await this.fetchImpl(`${this.restBase}/time_series?${params}`, {
        headers: { Authorization: `apikey ${this.key}` },
        // A hung upstream must not hang start() or pile up reconcile calls.
        signal: AbortSignal.timeout(15_000),
      });
      const body: unknown = await res.json();
      if (Value.Check(RestOk, body)) {
        this.reason = null;
        return restToBars(body.values);
      }
      if (Value.Check(RestError, body)) {
        if (body.code === 401) {
          this.keyRejected = true;
          this.reason = 'Twelve Data rejected the API key';
        } else if (!soft) {
          // Never echo request details: the message could include parameters.
          this.reason = `Twelve Data error ${body.code}`;
        }
        return null;
      }
      this.invalidUpstream++;
      return null;
    } catch {
      if (!soft) this.reason = 'Twelve Data is unreachable';
      return null;
    }
  }

  private connect(): void {
    if (this.stopped) return;
    // One connection for all symbols. The key goes in a header, not the URL (URLs end up in logs).
    const ws = new WebSocket(this.wsBase, { headers: { 'X-TD-APIKEY': this.key! } });
    this.ws = ws;
    this.connectionsOpened++;
    ws.on('open', () => {
      // retry is reset only when prices actually flow (see onMessage): an upstream that
      // accepts and immediately closes must not cause a reconnect every second.
      this.lastMsgAt = this.now();
      ws.send(JSON.stringify({ action: 'subscribe', params: { symbols: this.symbols.join(',') } }));
      clearInterval(this.hbTimer);
      this.hbTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ action: 'heartbeat' }));
      }, this.heartbeatMs);
      // Anything traded while we were away comes from REST (at most once a minute).
      if (this.now() - this.lastOpenReconcile > MINUTE) {
        this.lastOpenReconcile = this.now();
        void this.reconcile(120);
      }
    });
    ws.on('message', (data: Buffer) => this.onMessage(data));
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearInterval(this.hbTimer);
      if (this.ws === ws) this.ws = null;
      if (this.stopped) return;
      // Exponential backoff with jitter (many clients never storm us; we never storm them).
      const delay = Math.min(60_000, 1000 * 2 ** this.retry) * (0.8 + Math.random() * 0.4);
      this.retry++;
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private onMessage(data: Buffer): void {
    this.lastMsgAt = this.now();
    let m: unknown;
    try {
      m = JSON.parse(data.toString('utf8'));
    } catch {
      this.invalidUpstream++;
      return;
    }
    if (!Value.Check(PriceEvent, m)) return; // subscribe-status, heartbeat replies, etc.
    const book = this.books.get(m.symbol);
    if (!book || !Number.isFinite(m.price) || !(m.price > 0) || !Number.isFinite(m.timestamp)) {
      this.invalidUpstream++;
      return;
    }
    // The docs give a UNIX timestamp without the unit; the examples are in seconds.
    const ts = m.timestamp < 1e12 ? Math.round(m.timestamp * 1000) : Math.round(m.timestamp);
    // Observed on the real feed (2026-12-13): timestamps are aligned to the minute, so every
    // price in a minute has the same time. Inside that minute we use our receive time, which
    // keeps intra-bar order; if we received it outside that minute (delay), we keep theirs.
    const recv = this.now();
    // Sanity: a timestamp far from now (wrong unit, bad data) would freeze the newest bar.
    if (ts > recv + 2 * MINUTE || ts < recv - 60 * MINUTE) {
      this.invalidUpstream++;
      return;
    }
    this.retry = 0; // prices are flowing: the connection is healthy
    const t = recv >= ts && recv < ts + MINUTE ? recv : ts;
    book.apply(t, m.price, 0);
    const seq = this.seq(m.symbol) + 1;
    this.seqs.set(m.symbol, seq);
    for (const fn of this.tradeFns) fn({ symbol: m.symbol, seq, t, p: m.price, q: 0 });
  }

  /** Replace live-built bars with official ones (adds volume, fixes anything missed). */
  private async reconcile(size = 30): Promise<void> {
    for (const s of this.symbols) {
      const bars = await this.fetchBars(s, size, undefined, true);
      if (!bars || this.stopped) continue;
      const book = this.books.get(s)!;
      // The current minute's official bar is still forming: do not let it overwrite the live one.
      // Every closed minute is kept, including those of an outage (the live book has none).
      const current = Math.floor(this.now() / MINUTE) * MINUTE;
      const official = bars.filter((b) => b.t < current);
      const changed = book.merge(official);
      if (changed.length) {
        const { bars: dto } = book.slice({ from: changed[0].t, limit: 600 });
        for (const fn of this.corrFns) fn({ symbol: s, bars: dto.filter((b) => changed.some((c) => c.t === b.t)), lastSeq: this.seq(s) });
      }
    }
  }
}
