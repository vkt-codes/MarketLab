import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { parseUtc, restToBars } from './live.ts';
import { buildStand } from './stand.ts';

/** A fake Twelve Data: REST via an injected fetch, WebSocket via a local server. */
async function fakeTwelveData(opts: { restStatus?: 'ok' | 'bad-key'; minutes?: number; fail429First?: number; closeOnOpen?: boolean } = {}) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.on('listening', () => r()));
  const port = (wss.address() as AddressInfo).port;
  const upstream = { connections: 0, open: 0, headers: [] as string[], urls: [] as string[], subscribed: [] as string[], heartbeats: 0, sockets: [] as WebSocket[] };
  wss.on('connection', (ws, req) => {
    upstream.connections++;
    if (opts.closeOnOpen) {
      // An upstream that accepts and drops at once (e.g. over its connection limit).
      setTimeout(() => ws.close(), 5);
    }
    upstream.open++;
    upstream.headers.push(String(req.headers['x-td-apikey']));
    upstream.urls.push(req.url ?? '');
    upstream.sockets.push(ws);
    ws.on('close', () => upstream.open--);
    ws.on('message', (d: Buffer) => {
      const m = JSON.parse(d.toString()) as { action: string; params?: { symbols: string } };
      if (m.action === 'subscribe') {
        upstream.subscribed.push(m.params!.symbols);
        ws.send(JSON.stringify({ event: 'subscribe-status', status: 'ok', success: [], fails: [] }));
      }
      if (m.action === 'heartbeat') upstream.heartbeats++;
    });
  });
  const restCalls: string[] = [];
  const total = opts.minutes ?? 5;
  const base = Math.floor(Date.now() / 60_000) * 60_000 - (total + 5) * 60_000;
  const first = base;
  const fmt = (t: number) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
  const fetchImpl = ((url: string, init?: RequestInit) => {
    restCalls.push(url);
    const auth = (init?.headers as Record<string, string>).Authorization;
    if (opts.fail429First && restCalls.length <= opts.fail429First) {
      return Promise.resolve(Response.json({ status: 'error', code: 429, message: 'limit' }));
    }
    if (opts.restStatus === 'bad-key' || auth !== 'apikey test-key') {
      return Promise.resolve(Response.json({ status: 'error', code: 401, message: 'bad key' }));
    }
    // Like the real API: the newest `outputsize` bars up to end_date (inclusive), ascending.
    const q = new URL(url).searchParams;
    const size = Number(q.get('outputsize'));
    const endParam = q.get('end_date');
    const lastT = base + (total - 1) * 60_000;
    const end = endParam ? Date.parse(endParam.replace(' ', 'T') + 'Z') : lastT;
    const count = Math.max(0, Math.min(size, Math.floor((end - first) / 60_000) + 1));
    const from = end - (count - 1) * 60_000;
    const values = Array.from({ length: count }, (_, i) => ({
      datetime: fmt(from + i * 60_000), open: '100.5', high: '101.25', low: '99.75', close: '100.75', volume: '12.5',
    }));
    return Promise.resolve(Response.json({ meta: { symbol: 'BTC/USD' }, values, status: 'ok' }));
  }) as typeof fetch;
  const push = (event: object) => {
    for (const s of upstream.sockets) if (s.readyState === WebSocket.OPEN) s.send(JSON.stringify(event));
  };
  return { wss, upstream, restCalls, fetchImpl, push, base, url: `ws://127.0.0.1:${port}` };
}

type Fake = Awaited<ReturnType<typeof fakeTwelveData>>;
let fake: Fake | undefined;
let app: Awaited<ReturnType<typeof buildStand>> | undefined;

afterEach(async () => {
  await app?.close();
  for (const s of fake?.upstream.sockets ?? []) s.terminate();
  await new Promise((r) => fake ? fake.wss.close(r) : r(undefined));
  app = undefined;
  fake = undefined;
});

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function startLive(o: { restStatus?: 'ok' | 'bad-key'; key?: string; minutes?: number; fail429First?: number; closeOnOpen?: boolean } = {}) {
  fake = await fakeTwelveData(o);
  app = await buildStand({
    tickMs: 60_000,
    live: { apiKey: o.key ?? 'test-key', symbols: ['BTC/USD', 'ETH/USD'], wsBase: fake.url, fetchImpl: fake.fetchImpl, heartbeatMs: 50, retryBaseMs: 50 },
  });
  const http = await app.listen({ host: '127.0.0.1', port: 0 });
  return { http, ws: http.replace('http', 'ws') + '/ws' };
}

describe('Twelve Data adapter', () => {
  it('parses REST datetimes as UTC and drops broken rows', () => {
    expect(parseUtc('2026-12-13 10:15:00')).toBe(Date.UTC(2026, 11, 13, 10, 15));
    const bars = restToBars([
      { datetime: '2026-12-13 10:16:00', open: '1', high: '2', low: '0.5', close: '1.5' },
      { datetime: '2026-12-13 10:15:00', open: '1', high: '2', low: '0.5', close: '1.5', volume: '3' },
      { datetime: 'garbage', open: '1', high: '2', low: '0.5', close: '1.5' },
      { datetime: '2026-12-13 10:17:00', open: 'x', high: '2', low: '0.5', close: '1.5' },
    ]);
    expect(bars.map((b) => [b.t, b.v])).toEqual([[Date.UTC(2026, 11, 13, 10, 15), 3], [Date.UTC(2026, 11, 13, 10, 16), 0]]);
  });

  it('ONE upstream connection serves many clients (fan-out)', async () => {
    const { ws: url } = await startLive();
    await until(() => fake!.upstream.subscribed.length === 1);
    const clients = await Promise.all(Array.from({ length: 10 }, async () => {
      const ws = new WebSocket(url);
      const got: { type: string; p?: string; t?: number }[] = [];
      ws.on('message', (d: Buffer) => got.push(JSON.parse(d.toString()) as { type: string }));
      await new Promise((r) => ws.on('open', r));
      ws.send(JSON.stringify({ type: 'subscribe', source: 'live', symbol: 'BTC/USD' }));
      await until(() => got.some((m) => m.type === 'subscribed'));
      return { ws, got };
    }));
    // Like the real feed: the timestamp is the start of the minute.
    const ts = Math.floor(Date.now() / 60_000) * 60;
    const before = Date.now();
    fake!.push({ event: 'price', symbol: 'BTC/USD', currency: 'USD', exchange: 'Coinbase', type: 'Digital Currency', timestamp: ts, price: 97123.45 });
    for (const c of clients) await until(() => c.got.some((m) => m.type === 'trade'));
    expect(fake!.upstream.connections).toBe(1);
    expect(fake!.upstream.subscribed).toEqual(['BTC/USD,ETH/USD']);
    const trade = clients[0].got.find((m) => m.type === 'trade')!;
    expect(trade.p).toBe('97123.45');
    // Receive time inside the reported minute, not the minute start.
    expect(trade.t).toBeGreaterThanOrEqual(before);
    expect(Math.floor(trade.t! / 60_000)).toBe(ts / 60);
    for (const c of clients) c.ws.close();
  });

  it('keeps the key out of the URL and sends heartbeats', async () => {
    await startLive();
    await until(() => fake!.upstream.heartbeats >= 2);
    expect(fake!.upstream.headers).toEqual(['test-key']);
    expect(fake!.upstream.urls.join()).not.toContain('test-key');
    expect(fake!.restCalls.join()).not.toContain('test-key');
  });

  it('serves history from its cache with decimal strings', async () => {
    const { http } = await startLive();
    await until(() => fake!.upstream.subscribed.length === 1);
    const calls = fake!.restCalls.length;
    const h = await (await fetch(`${http}/api/history?source=live&symbol=BTC/USD`)).json() as { bars: { t: number; h: string; v: string }[] };
    expect(h.bars[0]).toMatchObject({ t: fake!.base, h: '101.25', v: '12.5' });
    // Client history requests cost no upstream credits.
    await fetch(`${http}/api/history?source=live&symbol=BTC/USD`);
    expect(fake!.restCalls.length).toBe(calls);
  });

  it('loads 7 days of history in 5000-bar pages and keeps exactly 7 days', async () => {
    const { http } = await startLive({ minutes: 9 * 1440 });
    await until(() => fake!.upstream.subscribed.length === 1, 5000);
    // Startup history: newest page, then end_date paging (BTC + ETH, 3 pages each).
    const startup = fake!.restCalls.filter((u) => u.includes('outputsize=5000'));
    expect(startup).toHaveLength(6);
    expect(startup.filter((u) => u.includes('end_date'))).toHaveLength(4);
    const h = await (await fetch(`${http}/api/history?source=live&symbol=BTC/USD&from=0&limit=2000`)).json() as { bars: { t: number }[] };
    const sevenDaysAgo = Date.now() - 7 * 1440 * 60_000;
    expect(h.bars[0].t).toBeGreaterThanOrEqual(sevenDaysAgo - 60_000);
    expect(h.bars[0].t).toBeLessThan(sevenDaysAgo + 10 * 60_000);
  });

    it('reconnects to the upstream with a single connection at a time', async () => {
    await startLive();
    await until(() => fake!.upstream.subscribed.length === 1);
    for (const s of fake!.upstream.sockets) s.terminate();
    await until(() => fake!.upstream.subscribed.length === 2, 5000);
    expect(fake!.upstream.open).toBe(1);
  });

  it('a rejected key makes the live source unavailable, not the stand', async () => {
    const { http } = await startLive({ restStatus: 'bad-key' });
    await until(() => fake!.restCalls.length >= 2);
    const sources = await (await fetch(`${http}/api/sources`)).json() as { id: string; available: boolean; reason: string | null }[];
    expect(sources.find((s) => s.id === 'live')).toMatchObject({ available: false, reason: 'Twelve Data rejected the API key' });
    expect(sources.find((s) => s.id === 'sim')).toMatchObject({ available: true });
    expect((await fetch(`${http}/api/history?source=live&symbol=BTC/USD`)).status).toBe(409);
    expect(fake!.upstream.connections).toBe(0);
  });
});

describe('Twelve Data adapter resilience (independent review)', () => {
  it('a transient 429 at start is retried; live comes up without a restart', async () => {
    const { http } = await startLive({ fail429First: 1 });
    await until(() => fake!.upstream.subscribed.length === 1, 5000);
    const sources = await (await fetch(`${http}/api/sources`)).json() as { id: string; available: boolean }[];
    expect(sources.find((s) => s.id === 'live')?.available).toBe(true);
    // The symbol whose first request failed got its history on the retry.
    const h = await (await fetch(`${http}/api/history?source=live&symbol=BTC/USD`)).json() as { bars: unknown[] };
    expect(h.bars.length).toBeGreaterThan(0);
  });

  it('an upstream that accepts and drops at once is not hammered (backoff grows)', async () => {
    await startLive({ closeOnOpen: true });
    await until(() => fake!.upstream.connections >= 1, 5000);
    await new Promise((r) => setTimeout(r, 3000));
    // Without growing backoff this would be ~3 per second; with it: 1 s, 2 s, ... -> at most 3.
    expect(fake!.upstream.connections).toBeLessThanOrEqual(3);
  });

  it('prices with absurd timestamps are dropped', async () => {
    const { ws: url } = await startLive();
    await until(() => fake!.upstream.subscribed.length === 1);
    const ws = new WebSocket(url);
    const got: { type: string }[] = [];
    ws.on('message', (d: Buffer) => got.push(JSON.parse(d.toString()) as { type: string }));
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ type: 'subscribe', source: 'live', symbol: 'BTC/USD' }));
    await until(() => got.some((m) => m.type === 'subscribed'));
    fake!.push({ event: 'price', symbol: 'BTC/USD', timestamp: Math.floor(Date.now() / 1000) + 86_400, price: 1 }); // tomorrow
    fake!.push({ event: 'price', symbol: 'BTC/USD', timestamp: Math.floor(Date.now() / 60_000) * 60, price: 2 }); // fine
    await until(() => got.some((m) => m.type === 'trade'));
    expect(got.filter((m) => m.type === 'trade')).toHaveLength(1);
    ws.close();
  });
});
