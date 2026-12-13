// Demo stand: two data sources (Twelve Data live, synthetic simulation) behind one
// contract. History over HTTP, trades over WebSocket, and a fault panel that sits
// between the stand and the browser, so faults work on both sources.
import swagger from '@fastify/swagger';
import { Value } from 'typebox/value';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  ClientMsgSchema,
  HistoryQuerySchema,
  HistoryResponseSchema,
  SourcesResponseSchema,
  type ChaosAction,
  type ChaosState,
  type ServerMsg,
  type SourceId,
} from '../../shared/feed.ts';
import { NoQuery } from '../../shared/schema.ts';
import { WS_CLOSE, WS_LIMITS } from '../../shared/ws-policy.ts';
import { createApp, registerDocsUi } from '../app.ts';
import { ClientError } from '../errors.ts';
import { dec } from './bar-book.ts';
import { TwelveDataSource, type TwelveDataOptions } from './live.ts';
import { SimSource } from './market.ts';
import type { FeedSource } from './source.ts';

export interface StandOptions {
  /** Simulation clock period in ms (1000 = about one trade per second per symbol). */
  tickMs?: number;
  /** Heartbeat period to clients in ms. */
  heartbeatMs?: number;
  now?: () => number;
  random?: () => number;
  live?: Partial<TwelveDataOptions>;
  /** Max simultaneous browser connections (public demo protection). */
  maxClients?: number;
}

interface Client {
  socket: WebSocket;
  source: SourceId | null;
  symbol: string | null;
  invalid: number[];
  /** Held back while "reorder" is on, released shuffled. */
  held: ServerMsg[];
  /** Faults are per connection: one visitor never breaks the stream for others. */
  chaos: ChaosState;
  silentUntil: number;
  lastActionAt: number;
}

export async function buildStand(opts: StandOptions = {}) {
  const now = opts.now ?? Date.now;
  const rnd = opts.random ?? Math.random;
  const sim = new SimSource({ tickMs: opts.tickMs, now });
  const live = new TwelveDataSource({
    apiKey: process.env.TWELVEDATA_API_KEY,
    symbols: (process.env.TWELVEDATA_SYMBOLS ?? 'BTC/USD,ETH/USD').split(',').map((s) => s.trim()).filter(Boolean),
    now,
    ...opts.live,
  });
  const sources: Record<SourceId, FeedSource> = { live, sim };
  const clients = new Set<Client>();
  const maxClients = opts.maxClients ?? 200;

  const app = createApp();
  await app.register(swagger, { openapi: { info: { title: 'MarketLab demo stand', version: '1.0.0' } } });
  await registerDocsUi(app);

  const sourceFor = (id: SourceId, symbol: string): FeedSource => {
    const s = sources[id];
    const reason = s.unavailableReason();
    if (reason) throw new ClientError(409, 'SOURCE_UNAVAILABLE', reason);
    if (!s.symbols.includes(symbol)) throw new ClientError(404, 'UNKNOWN_SYMBOL', 'This source has no such symbol');
    return s;
  };

  app.get('/api/sources', {
    schema: { querystring: NoQuery(), response: { 200: SourcesResponseSchema } },
  }, () => [
    { id: 'live' as const, available: live.unavailableReason() === null, reason: live.unavailableReason(), symbols: [...live.symbols], actions: [] },
    { id: 'sim' as const, available: true, reason: null, symbols: [...sim.symbols], actions: ['halt', 'correction'] },
  ]);

  app.get('/api/history', {
    schema: { querystring: HistoryQuerySchema, response: { 200: HistoryResponseSchema } },
  }, async (req) => {
    const { source, symbol, from, before } = req.query;
    // Default applied explicitly, only when the parameter is absent (rule 4).
    const limit = req.query.limit ?? 1500;
    const slice = await sourceFor(source, symbol).history(symbol, { from, before, limit });
    return { source, symbol, ...slice };
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_LIMITS.maxMessageBytes });
  app.server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://x').pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });

  const raw = (c: Client, m: ServerMsg) => {
    if (c.socket.readyState === c.socket.OPEN) c.socket.send(JSON.stringify(m));
  };

  function flush(c: Client) {
    const held = c.held.splice(0);
    // Fisher-Yates: deliver the held trades in random order.
    for (let i = held.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [held[i], held[j]] = [held[j], held[i]];
    }
    for (const m of held) raw(c, m);
  }

  /** Outgoing pipeline with the enabled faults applied to live trades. */
  function send(c: Client, m: ServerMsg) {
    if (m.type === 'trade') {
      const chaos = c.chaos;
      if (now() < c.silentUntil) return;
      if (chaos.drop && rnd() < 0.15) return;
      if (chaos.reorder) {
        c.held.push(m);
        if (chaos.duplicates && rnd() < 0.25) c.held.push(m);
        if (c.held.length >= 3) flush(c);
        return;
      }
      raw(c, m);
      if (chaos.duplicates && rnd() < 0.25) raw(c, m);
      return;
    }
    raw(c, m);
  }

  function act(c: Client, action: ChaosAction) {
    switch (action) {
      case 'disconnect':
        c.socket.terminate();
        break;
      case 'silence':
        // The source keeps going; this socket goes quiet, then resumes with a seq jump.
        c.silentUntil = now() + 8000;
        break;
      case 'halt':
        // Sim-only. It stops the symbol this connection watches (the market is shared, so
        // other viewers of that symbol see the halt too).
        if (c.source === 'sim' && c.symbol) sim.halt(2 * 60_000 + 5000, c.symbol);
        break;
      case 'correction':
        sim.correct();
        break;
    }
  }

  // Fan-out: one upstream stream per source, delivered to every subscribed client.
  for (const s of Object.values(sources)) {
    s.onTrade((tr) => {
      const msg: ServerMsg = { type: 'trade', source: s.id, symbol: tr.symbol, seq: tr.seq, t: tr.t, p: dec(tr.p), q: dec(tr.q) };
      for (const c of clients) if (c.source === s.id && c.symbol === tr.symbol) send(c, msg);
    });
    s.onCorrection((fix) => {
      const msg: ServerMsg = { type: 'correction', source: s.id, ...fix };
      for (const c of clients) if (c.source === s.id && c.symbol === fix.symbol) raw(c, msg);
    });
  }

  const error = (c: Client, code: string, message: string, requestId: string | null) =>
    raw(c, { type: 'error', code, message, requestId });

  wss.on('connection', (socket) => {
    if (clients.size >= maxClients) {
      socket.close(1013, 'too many connections, try again later');
      return;
    }
    const c: Client = {
      socket, source: null, symbol: null, invalid: [], held: [],
      chaos: { duplicates: false, reorder: false, drop: false }, silentUntil: 0, lastActionAt: 0,
    };
    clients.add(c);
    // Without an error listener a protocol violation would crash the process.
    socket.on('error', () => socket.terminate());
    socket.on('close', () => clients.delete(c));
    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        socket.close(WS_CLOSE.binaryMessage, 'binary messages are not accepted');
        return;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(rawToString(data));
      } catch {
        socket.close(WS_CLOSE.invalidJson, 'invalid JSON');
        return;
      }
      const rid = typeof msg === 'object' && msg && typeof (msg as { requestId?: unknown }).requestId === 'string'
        ? (msg as { requestId: string }).requestId.slice(0, 64)
        : null;
      if (!Value.Check(ClientMsgSchema, msg)) {
        const t = now();
        c.invalid = c.invalid.filter((x) => t - x < WS_LIMITS.invalidWindowMs);
        c.invalid.push(t);
        if (c.invalid.length >= WS_LIMITS.maxInvalidMessages) {
          socket.close(WS_CLOSE.tooManyInvalidMessages, 'too many invalid messages');
          return;
        }
        error(c, 'invalid_message', 'message does not match the schema', rid);
        return;
      }
      if (msg.type === 'chaos') {
        c.chaos = { duplicates: msg.duplicates, reorder: msg.reorder, drop: msg.drop };
        if (!c.chaos.reorder) flush(c);
        return;
      }
      if (msg.type === 'action') {
        const t = now();
        // At most one action per second per connection.
        if (t - c.lastActionAt < 1000) {
          error(c, 'rate_limited', 'one action per second', rid);
          return;
        }
        c.lastActionAt = t;
        act(c, msg.action);
        return;
      }
      const src = sources[msg.source];
      const reason = src.unavailableReason();
      if (reason || !src.symbols.includes(msg.symbol)) {
        error(c, reason ? 'source_unavailable' : 'unknown_symbol', reason ?? 'this source has no such symbol', rid);
        return;
      }
      c.source = msg.source;
      c.symbol = msg.symbol;
      c.held = [];
      raw(c, { type: 'subscribed', source: msg.source, symbol: msg.symbol, seq: src.seq(msg.symbol) });
    });
  });

  // Heartbeats only while the source itself is alive: a dead upstream must look stale.
  const hb = setInterval(() => {
    const t = now();
    for (const c of clients) if (c.source && t >= c.silentUntil && sources[c.source].alive(t)) raw(c, { type: 'hb', t });
  }, opts.heartbeatMs ?? 1000);

  sim.start();
  void live.start();

  app.addHook('preClose', (done) => {
    clearInterval(hb);
    sim.stop();
    live.stop();
    for (const c of clients) c.socket.terminate();
    wss.close();
    done();
  });

  return app;
}

function rawToString(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}
