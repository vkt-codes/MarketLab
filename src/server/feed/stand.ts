// Demo stand: two data sources (Twelve Data live, synthetic simulation) behind one
// contract. History over HTTP, trades over WebSocket, and a fault panel that sits
// between the stand and the browser, so faults work on both sources.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import swagger from '@fastify/swagger';
import { Value } from 'typebox/value';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  ClientMsgSchema,
  HistoryQuerySchema,
  HistoryResponseSchema,
  SourcesResponseSchema,
  SymbolSchema,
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
  /** Max client messages per second per connection before it is closed. */
  maxMessagesPerSec?: number;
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
  windowStart: number;
  inWindow: number;
}

const MAX_BUFFERED = 1024 * 1024;
const HALT_MS = 2 * 60_000 + 5000;
/** After a halt ends, the symbol cannot be halted again for twice its length: at most a third of the time halted. */
const HALT_COOLDOWN_MS = 2 * HALT_MS;
/** A correction rewrites shared history for every viewer: at most one every 30 s. */
const CORRECTION_COOLDOWN_MS = 30_000;

/** Same host as the page, or listed in ALLOWED_ORIGINS (comma-separated origins). */
export function allowedOrigin(origin: string, host: string | undefined, allowList: string | undefined): boolean {
  try {
    const o = new URL(origin);
    if (host && o.host === host) return true;
    return (allowList ?? '').split(',').map((x) => x.trim()).filter(Boolean).includes(o.origin);
  } catch {
    return false;
  }
}

/** Live symbols from the environment, keeping only well-formed ones (a bad one would fail the health check). */
export function parseSymbols(raw: string | undefined): string[] {
  const list = (raw ?? 'BTC/USD,ETH/USD').split(',').map((x) => x.trim()).filter(Boolean);
  const ok = list.filter((x) => Value.Check(SymbolSchema, x));
  if (ok.length !== list.length) console.warn(`Ignoring malformed TWELVEDATA_SYMBOLS entries: ${list.filter((x) => !ok.includes(x)).join(', ')}`);
  return ok.length ? ok : ['BTC/USD', 'ETH/USD'];
}

export async function buildStand(opts: StandOptions = {}) {
  const now = opts.now ?? Date.now;
  /** Identifies this server start; clients compare it to notice a restart (seq numbers reset). */
  const boot = randomUUID();
  const rnd = opts.random ?? Math.random;
  const sim = new SimSource({ tickMs: opts.tickMs, now });
  const live = new TwelveDataSource({
    apiKey: process.env.TWELVEDATA_API_KEY,
    symbols: parseSymbols(process.env.TWELVEDATA_SYMBOLS),
    now,
    ...opts.live,
  });
  const sources: Record<SourceId, FeedSource> = { live, sim };
  const clients = new Set<Client>();
  const maxClients = opts.maxClients ?? 200;
  const maxRate = opts.maxMessagesPerSec ?? 20;
  const haltedUntil = new Map<string, number>();
  let lastCorrectionAt = -Infinity;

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
    // This raw listener runs outside Fastify's error handling: anything thrown here would crash
    // the process. So no URL parsing (a request target such as `//a:b/../ws` makes `new URL`
    // throw), a plain path comparison, and a catch-all that only drops this one socket.
    try {
      onUpgrade(req, socket, head);
    } catch {
      socket.destroy();
    }
  });
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if ((req.url ?? '').split('?')[0] !== '/ws') {
      socket.destroy();
      return;
    }
    // Browsers send Origin: only pages served from this same host may open sockets, so other
    // sites cannot use their visitors to fill our slots. Non-browser clients send no Origin.
    const origin = req.headers.origin;
    if (origin && !allowedOrigin(origin, req.headers.host, process.env.ALLOWED_ORIGINS)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    // Over capacity: refuse at the HTTP level, before a WebSocket exists. (Closing an accepted
    // socket left a window where a malformed frame raised an unhandled error and crashed us.)
    if (clients.size >= maxClients) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 10\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  };

  const raw = (c: Client, m: ServerMsg) => {
    if (c.socket.readyState !== c.socket.OPEN) return;
    // Backpressure: a client that stops reading would grow our send queue without bound.
    if (c.socket.bufferedAmount > MAX_BUFFERED) {
      c.socket.terminate();
      return;
    }
    c.socket.send(JSON.stringify(m));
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
      case 'halt': {
        // Sim-only. It stops the symbol this connection watches (the market is shared, so
        // other viewers of that symbol see the halt too). After a halt the symbol rests for twice
        // the halt's length, so cycling symbols cannot keep them halted most of the time.
        if (c.source !== 'sim' || !c.symbol) break;
        const until = haltedUntil.get(c.symbol) ?? 0;
        if (now() < until + HALT_COOLDOWN_MS) {
          error(c, 'cooldown', 'this symbol was halted recently', null);
          break;
        }
        haltedUntil.set(c.symbol, now() + HALT_MS);
        sim.halt(HALT_MS, c.symbol);
        break;
      }
      case 'correction':
        // Shared market: at most one correction every 30 seconds for everyone.
        if (now() - lastCorrectionAt < CORRECTION_COOLDOWN_MS) {
          error(c, 'cooldown', 'a correction was made recently', null);
          break;
        }
        lastCorrectionAt = now();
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
    // Error listener first, before anything can make the socket emit.
    socket.on('error', () => socket.terminate());
    if (clients.size >= maxClients) {
      socket.close(1013, 'too many connections, try again later');
      return;
    }
    const c: Client = {
      socket, source: null, symbol: null, invalid: [], held: [],
      chaos: { duplicates: false, reorder: false, drop: false }, silentUntil: 0, lastActionAt: 0,
      windowStart: 0, inWindow: 0,
    };
    clients.add(c);
    socket.on('close', () => clients.delete(c));
    socket.on('message', (data: RawData, isBinary: boolean) => {
      // Flood guard: a fixed one-second window per connection.
      const tNow = now();
      if (tNow - c.windowStart >= 1000) {
        c.windowStart = tNow;
        c.inWindow = 0;
      }
      if (++c.inWindow > maxRate) {
        socket.close(WS_CLOSE.tooManyInvalidMessages, 'too many messages');
        return;
      }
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
      raw(c, { type: 'subscribed', source: msg.source, symbol: msg.symbol, seq: src.seq(msg.symbol), boot, t: now() });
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
