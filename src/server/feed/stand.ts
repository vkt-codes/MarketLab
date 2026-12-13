// Demo stand: history over HTTP, live trades over WebSocket, and a fault panel
// (duplicates, reordering, drops, disconnects, silence, halts, corrections).
import swagger from '@fastify/swagger';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  ChaosActionSchema,
  ChaosStateSchema,
  ClientMsgSchema,
  HistoryQuerySchema,
  HistoryResponseSchema,
  type ChaosState,
  type ServerMsg,
  type SymbolName,
} from '../../shared/feed.ts';
import { NoQuery } from '../../shared/schema.ts';
import { WS_CLOSE, WS_LIMITS } from '../../shared/ws-policy.ts';
import { createApp, registerDocsUi } from '../app.ts';
import { Market, type LiveTrade } from './market.ts';

export interface StandOptions {
  /** Market clock period in ms (1000 = about one trade per second per symbol). */
  tickMs?: number;
  now?: () => number;
  random?: () => number;
}

interface Client {
  socket: WebSocket;
  symbol: SymbolName | null;
  invalid: number[];
  /** Held back while "reorder" is on, released shuffled. */
  held: ServerMsg[];
}

export async function buildStand(opts: StandOptions = {}) {
  const now = opts.now ?? Date.now;
  const rnd = opts.random ?? Math.random;
  const market = new Market(now());
  const chaos: ChaosState = { duplicates: false, reorder: false, drop: false };
  let silentUntil = 0;
  const clients = new Set<Client>();

  const app = createApp();
  await app.register(swagger, { openapi: { info: { title: 'MarketLab demo stand', version: '1.0.0' } } });
  await registerDocsUi(app);

  app.get('/api/history', {
    schema: { querystring: HistoryQuerySchema, response: { 200: HistoryResponseSchema } },
  }, (req) => {
    const { symbol, from, before } = req.query;
    // Default applied explicitly, only when the parameter is absent (rule 4).
    const limit = req.query.limit ?? 1500;
    return { symbol, ...market.history(symbol, { from, before, limit }) };
  });

  app.get('/api/chaos', {
    schema: { querystring: NoQuery(), response: { 200: ChaosStateSchema } },
  }, () => chaos);

  app.put('/api/chaos', {
    schema: { querystring: NoQuery(), body: ChaosStateSchema, response: { 200: ChaosStateSchema } },
  }, (req) => {
    Object.assign(chaos, req.body);
    if (!chaos.reorder) for (const c of clients) flush(c);
    return chaos;
  });

  app.post('/api/chaos/action', {
    schema: {
      querystring: NoQuery(),
      body: ChaosActionSchema,
      response: { 200: Type.Object({ ok: Type.Boolean() }, { additionalProperties: false }) },
    },
  }, (req) => {
    const t = now();
    switch (req.body.action) {
      case 'disconnect':
        for (const c of clients) c.socket.terminate();
        break;
      case 'silence':
        // The market keeps trading; the socket goes quiet, then resumes with a seq jump.
        silentUntil = t + 8000;
        break;
      case 'halt':
        // Trading stops: bars are genuinely missing (heartbeats continue).
        market.halt(2 * 60_000 + 5000, t);
        break;
      case 'correction':
        for (const c of clients) {
          if (!c.symbol) continue;
          const fix = market.correction(c.symbol);
          if (fix) send(c, { type: 'correction', symbol: c.symbol, ...fix });
        }
        break;
    }
    return { ok: true };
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
      if (chaos.drop && rnd() < 0.15) return;
      if (chaos.reorder) {
        c.held.push(m);
        if (chaos.duplicates && rnd() < 0.25) c.held.push(m);
        return;
      }
      raw(c, m);
      if (chaos.duplicates && rnd() < 0.25) raw(c, m);
      return;
    }
    raw(c, m);
  }

  const error = (c: Client, code: string, message: string, requestId: string | null) =>
    raw(c, { type: 'error', code, message, requestId });

  wss.on('connection', (socket) => {
    const c: Client = { socket, symbol: null, invalid: [], held: [] };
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
      if (!Value.Check(ClientMsgSchema, msg)) {
        const t = now();
        c.invalid = c.invalid.filter((x) => t - x < WS_LIMITS.invalidWindowMs);
        c.invalid.push(t);
        if (c.invalid.length >= WS_LIMITS.maxInvalidMessages) {
          socket.close(WS_CLOSE.tooManyInvalidMessages, 'too many invalid messages');
          return;
        }
        const rid = typeof msg === 'object' && msg && typeof (msg as { requestId?: unknown }).requestId === 'string'
          ? (msg as { requestId: string }).requestId.slice(0, 64)
          : null;
        error(c, 'invalid_message', 'message does not match the schema', rid);
        return;
      }
      c.symbol = msg.symbol;
      c.held = [];
      raw(c, { type: 'subscribed', symbol: msg.symbol, seq: market.seq(msg.symbol) });
    });
  });

  const tickMs = opts.tickMs ?? 1000;
  const timer = setInterval(() => {
    const t = now();
    const trades: LiveTrade[] = market.tick(t);
    const quiet = t < silentUntil;
    for (const c of clients) {
      if (!c.symbol) continue;
      if (!quiet) {
        for (const tr of trades) {
          if (tr.symbol !== c.symbol) continue;
          send(c, { type: 'trade', symbol: tr.symbol, seq: tr.seq, t: tr.t, p: tr.p.toFixed(2), q: tr.q.toFixed(4) });
        }
        raw(c, { type: 'hb', t });
      }
      // Release reordered trades in small shuffled batches.
      if (chaos.reorder && c.held.length >= 3) flush(c);
    }
  }, tickMs);

  app.addHook('preClose', (done) => {
    clearInterval(timer);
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
