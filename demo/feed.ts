// Connects the chart to the demo stand: history over HTTP, live trades over WebSocket.
// Every incoming message is validated before use; reconnects and lost messages are
// repaired by an idempotent history backfill (mergeBars), so the chart never needs a reload.
import { Value } from 'typebox/value';
import type { Bar, Chart } from '../packages/chart/src/index.ts';
import { HISTORY_MAX, HistoryResponseSchema, ServerMsgSchema, type BarDto, type ChaosAction, type ChaosState, type ClientMsg, type SourceId, type SymbolName } from '../src/shared/feed.ts';

export type FeedStatus = 'connecting' | 'live' | 'reconnecting' | 'offline';

const MIN = 60_000;

const toBar = (b: BarDto): Bar => ({ t: b.t, o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c), v: Number(b.v) });

export class FeedClient {
  private ws: WebSocket | null = null;
  private retry = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private gapTimer: ReturnType<typeof setTimeout> | undefined;
  private lastTradeT = 0;
  private stopped = false;
  /** The server start we are synced with; a different one means its sequence numbers began again. */
  private boot: string | null = null;
  /** The socket dropped after it was open: trades may have been missed meanwhile. */
  private missedWhileAway = false;
  private generation = 0;
  private readonly off: (() => void)[] = [];
  invalidMessages = 0;
  /** Faults requested for THIS connection; re-sent after every reconnect. */
  private chaos: ChaosState = { duplicates: false, reorder: false, drop: false };
  backfills = 0;
  /** Full reloads after a server restart. */
  resyncs = 0;
  reconnects = 0;
  private readonly chart: Chart;
  private symbol: SymbolName;
  private source: SourceId;
  private readonly onStatus: (s: FeedStatus) => void;

  constructor(chart: Chart, source: SourceId, symbol: SymbolName, onStatus: (s: FeedStatus) => void) {
    this.chart = chart;
    this.source = source;
    this.symbol = symbol;
    this.onStatus = onStatus;
    this.off.push(
      chart.on('seqGap', () => {
        // Wait a moment: with reordering, "lost" trades often arrive a bit later.
        clearTimeout(this.gapTimer);
        this.gapTimer = setTimeout(() => {
          if (this.chart.stats().seqGaps.length) void this.backfill();
        }, 2500);
      }),
      chart.on('needOlder', ({ before }) => void this.loadOlder(before)),
    );
  }

  async start(attempt = 0): Promise<void> {
    const gen = ++this.generation;
    // Monotonic: connecting -> reconnecting -> offline, no flapping between the last two.
    this.onStatus(attempt === 0 ? 'connecting' : attempt > 3 ? 'offline' : 'reconnecting');
    const h = await this.history({ limit: 1500 });
    if (gen !== this.generation) return;
    if (!h) {
      // The server is not answering yet (deploy, network): say so and try again.
      if (attempt >= 3) this.onStatus('offline');
      const delay = Math.min(15_000, 1000 * 2 ** attempt);
      this.retryTimer = setTimeout(() => {
        if (gen === this.generation && !this.stopped) void this.start(attempt + 1);
      }, delay);
      return;
    }
    this.chart.setHistory(h.bars.map(toBar), { lastSeq: h.lastSeq });
    this.lastTradeT = h.bars.length ? h.bars[h.bars.length - 1].t : 0;
    this.missedWhileAway = false;
    this.connect(gen);
  }

  async setSymbol(source: SourceId, symbol: SymbolName): Promise<void> {
    this.source = source;
    this.symbol = symbol;
    this.closeSocket();
    this.retry = 0;
    // Never show the previous symbol's bars under the new name while loading.
    this.chart.setHistory([], { lastSeq: 0 });
    await this.start();
  }

  private async history(q: { from?: number; before?: number; limit: number }) {
    const params = new URLSearchParams({ source: this.source, symbol: this.symbol, limit: String(q.limit) });
    if (q.from !== undefined) params.set('from', String(q.from));
    if (q.before !== undefined) params.set('before', String(q.before));
    try {
      const res = await fetch(`/api/history?${params}`);
      if (!res.ok) return null;
      const body: unknown = await res.json();
      if (!Value.Check(HistoryResponseSchema, body)) {
        this.invalidMessages++;
        return null;
      }
      return body;
    } catch {
      return null;
    }
  }

  /**
   * Full reload after a server restart (sequence numbers reset). Retried until it succeeds:
   * until then every trade of the new server would be dropped as a duplicate.
   */
  private async reload(attempt = 0): Promise<void> {
    const gen = this.generation;
    const h = await this.history({ limit: 1500 });
    if (gen !== this.generation) return;
    if (!h) {
      this.retryTimer = setTimeout(() => void this.reload(attempt + 1), Math.min(15_000, 1000 * 2 ** attempt));
      return;
    }
    this.resyncs++;
    this.chart.setHistory(h.bars.map(toBar), { lastSeq: h.lastSeq });
    this.lastTradeT = h.bars.length ? h.bars[h.bars.length - 1].t : 0;
  }

  /** Re-fetch recent bars: covers everything lost while disconnected or dropped. */
  private async backfill(attempt = 0): Promise<void> {
    const gen = this.generation;
    const from = Math.max(0, Math.floor(this.lastTradeT / MIN) * MIN - 3 * MIN);
    const h = await this.history({ from, limit: HISTORY_MAX });
    if (gen !== this.generation) return;
    if (!h) {
      // A failed request must not leave a silent hole: try again a little later.
      if (attempt < 5) this.gapTimer = setTimeout(() => void this.backfill(attempt + 1), 1000 * 2 ** attempt);
      return;
    }
    // (Server restarts are detected by the boot id on 'subscribed', not by comparing seqs here:
    // a trade arriving on the socket before this response would look like a restart.)
    // A full page does not reach the present (a tab asleep for more than a day): merging it
    // would leave a hole up to now. Start over from recent history instead.
    if (h.bars.length >= HISTORY_MAX) return void this.reload();
    this.backfills++;
    this.chart.mergeBars(h.bars.map(toBar), { lastSeq: h.lastSeq });
  }

  private async loadOlder(before: number): Promise<void> {
    const gen = this.generation;
    // Big pages: 4h and 1d need days of 1-minute bars to fill the screen.
    const h = await this.history({ before, limit: 2000 });
    if (!h || gen !== this.generation || !h.bars.length) return;
    this.chart.mergeBars(h.bars.map(toBar));
  }

  private connect(gen: number): void {
    if (this.stopped || gen !== this.generation) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.post({ type: 'chaos', ...this.chaos });
      this.post({ type: 'subscribe', source: this.source, symbol: this.symbol });
    };
    ws.onmessage = (e: MessageEvent<string>) => {
      let m: unknown;
      try {
        m = JSON.parse(e.data);
      } catch {
        this.invalidMessages++;
        return;
      }
      if (!Value.Check(ServerMsgSchema, m)) {
        this.invalidMessages++;
        return;
      }
      switch (m.type) {
        case 'subscribed': {
          const missed = this.missedWhileAway;
          this.missedWhileAway = false;
          this.retry = 0;
          // The server's clock: corrects a device clock that runs behind.
          this.chart.heartbeat(m.t);
          this.onStatus('live');
          // The server restarted (a deploy): its sequence numbers began again. Merging would
          // treat new trades as duplicates, so reload the history instead. The boot id catches
          // a restart even when the new sequence has already grown past ours (a long sleep).
          const restarted = this.boot !== null && m.boot !== this.boot;
          this.boot = m.boot;
          if (restarted || m.seq < this.chart.stats().confirmedSeq) void this.reload();
          // After a reconnect, anything traded meanwhile comes from history.
          else if (missed || m.seq > this.chart.stats().confirmedSeq) void this.backfill();
          break;
        }
        case 'trade':
          if (m.source !== this.source || m.symbol !== this.symbol) return;
          this.lastTradeT = Math.max(this.lastTradeT, m.t);
          this.chart.pushTrades([{ seq: m.seq, t: m.t, p: Number(m.p), q: Number(m.q) }]);
          break;
        case 'hb':
          this.chart.heartbeat(m.t);
          break;
        case 'correction':
          // A correction fixes bars only; it does not claim every earlier trade arrived.
          if (m.source === this.source && m.symbol === this.symbol) this.chart.mergeBars(m.bars.map(toBar));
          break;
        case 'error':
          this.invalidMessages++;
          break;
      }
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (this.stopped || gen !== this.generation) return;
      if (opened) {
        this.reconnects++;
        this.missedWhileAway = true;
      }
      this.onStatus(this.retry >= 5 ? 'offline' : 'reconnecting');
      // Exponential backoff with jitter: 0.5 s, 1 s, 2 s ... up to 8 s.
      const delay = Math.min(8000, 500 * 2 ** this.retry) * (0.8 + Math.random() * 0.4);
      this.retry++;
      this.retryTimer = setTimeout(() => this.connect(gen), delay);
    };
  }

  private post(m: ClientMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  setChaos(c: ChaosState): void {
    this.chaos = { ...c };
    this.post({ type: 'chaos', ...this.chaos });
  }

  action(a: ChaosAction): void {
    this.post({ type: 'action', action: a });
  }

  private closeSocket(): void {
    clearTimeout(this.retryTimer);
    clearTimeout(this.gapTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.close();
    }
  }

  destroy(): void {
    this.stopped = true;
    this.generation++;
    this.closeSocket();
    for (const f of this.off) f();
  }
}
