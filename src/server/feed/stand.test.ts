import { Value } from 'typebox/value';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { HistoryResponseSchema, ServerMsgSchema, type ServerMsg } from '../../shared/feed.ts';
import { allowedOrigin, buildStand, parseSymbols } from './stand.ts';

type Stand = Awaited<ReturnType<typeof buildStand>>;
let app: Stand | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(tickMs = 20) {
  app = await buildStand({ tickMs, live: { apiKey: undefined } });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  return { http: url, ws: url.replace('http', 'ws') + '/ws' };
}

function connect(url: string) {
  const ws = new WebSocket(url);
  const msgs: ServerMsg[] = [];
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  ws.on('message', (d: Buffer) => {
    const m: unknown = JSON.parse(d.toString());
    if (!Value.Check(ServerMsgSchema, m)) throw new Error('server sent an invalid message');
    msgs.push(m);
  });
  const open = new Promise<void>((r) => ws.on('open', () => r()));
  return { ws, msgs, open, closed };
}

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('synthetic market', () => {
  it('created in the last moment of a minute, it leaves no empty current minute', async () => {
    const { Market } = await import('./market.ts');
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    const created = minute + 59_999;
    const m = new Market(created);
    m.tick(created + 20); // first live trade lands in the next minute
    const h = m.history('NOVA', { from: minute - 5 * 60_000, limit: 100 });
    const ts = h.bars.map((b) => b.t);
    expect(ts.slice(-3)).toEqual([minute - 60_000, minute, minute + 60_000]);
  });
});

describe('demo stand', () => {
  it('serves history with a gap, decimal strings and lastSeq', async () => {
    const { http } = await start();
    const res = await fetch(`${http}/api/history?source=sim&symbol=NOVA&limit=2000`);
    const body: unknown = await res.json();
    expect(Value.Check(HistoryResponseSchema, body)).toBe(true);
    const h = body as { bars: { t: number; o: string }[]; more: boolean };
    expect(h.bars.length).toBe(2000);
    expect(h.more).toBe(true);
    expect(typeof h.bars[0].o).toBe('string');
    const from = Date.now() - 6 * 3_600_000;
    const recent = await (await fetch(`${http}/api/history?source=sim&symbol=NOVA&from=${from}&limit=2000`)).json() as { bars: { t: number }[] };
    // The generator puts one 12-minute trading halt about 5 hours ago.
    const gaps = recent.bars.filter((b, i) => i > 0 && b.t - recent.bars[i - 1].t > 60_000);
    expect(gaps).toHaveLength(1);
    expect(gaps[0].t - recent.bars[recent.bars.indexOf(gaps[0]) - 1].t).toBe(13 * 60_000);
  });

  it('subscribed carries the server clock and a boot id that changes on every start', async () => {
    const boots: string[] = [];
    for (let i = 0; i < 2; i++) {
      const { ws: url } = await start();
      const c = connect(url);
      await c.open;
      c.ws.send(JSON.stringify({ type: 'subscribe', source: 'sim', symbol: 'NOVA' }));
      await until(() => c.msgs.some((m) => m.type === 'subscribed'));
      const sub = c.msgs.find((m) => m.type === 'subscribed')!;
      if (sub.type !== 'subscribed') throw new Error('unreachable');
      expect(Math.abs(sub.t - Date.now())).toBeLessThan(5000);
      // Same server, second subscription: same boot id.
      c.ws.send(JSON.stringify({ type: 'subscribe', source: 'sim', symbol: 'ORBT' }));
      await until(() => c.msgs.filter((m) => m.type === 'subscribed').length === 2);
      const again = c.msgs.filter((m) => m.type === 'subscribed')[1];
      expect(again.type === 'subscribed' && again.boot).toBe(sub.boot);
      boots.push(sub.boot);
      c.ws.close();
      await app!.close();
      app = undefined;
    }
    expect(boots[0]).not.toBe(boots[1]);
  });

  it('a malformed upgrade request target drops that socket and does not crash the stand', async () => {
    const { http } = await start();
    const { connect: tcp } = await import('node:net');
    const u = new URL(http);
    for (const target of ['//a:b/../ws', '//', '/ws/../x', '/%zz']) {
      await new Promise<void>((resolve) => {
        const s = tcp(Number(u.port), u.hostname, () => {
          s.write(`GET ${target} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
        });
        s.on('close', () => resolve());
        s.on('error', () => resolve());
      });
    }
    // Still serving.
    expect((await fetch(`${http}/api/sources`)).status).toBe(200);
  });

  it('rejects bad queries with 400 instead of guessing', async () => {
    const { http } = await start();
    expect((await fetch(`${http}/api/history?source=sim&symbol=XXX`)).status).toBe(404);
    expect((await fetch(`${http}/api/history?source=sim&symbol=bad!`)).status).toBe(400);
    expect((await fetch(`${http}/api/history?source=live&symbol=BTC/USD`)).status).toBe(409);
    expect((await fetch(`${http}/api/history?source=sim&symbol=NOVA&limit=1.5`)).status).toBe(400);
    expect((await fetch(`${http}/api/history?source=sim&symbol=NOVA&extra=1`)).status).toBe(400);
  });

  it('streams trades with increasing seq after subscribe', async () => {
    const { ws: url } = await start();
    const c = connect(url);
    await c.open;
    c.ws.send(JSON.stringify({ type: 'subscribe', source: 'sim', symbol: 'ORBT' }));
    await until(() => c.msgs.filter((m) => m.type === 'trade').length >= 5);
    const seqs = c.msgs.flatMap((m) => (m.type === 'trade' ? [m.seq] : []));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(c.msgs[0].type).toBe('subscribed');
    c.ws.close();
  });

  it('faults are per connection: one client\'s duplicates never reach another', async () => {
    const { ws: url } = await start();
    const a = connect(url);
    const b = connect(url);
    await Promise.all([a.open, b.open]);
    a.ws.send(JSON.stringify({ type: 'chaos', duplicates: true, reorder: false, drop: false }));
    for (const c of [a, b]) c.ws.send(JSON.stringify({ type: 'subscribe', source: 'sim', symbol: 'KITE' }));
    const seqs = (c: typeof a) => c.msgs.flatMap((m) => (m.type === 'trade' ? [m.seq] : []));
    await until(() => new Set(seqs(a)).size < seqs(a).length);
    await until(() => seqs(b).length >= 30);
    expect(new Set(seqs(b)).size).toBe(seqs(b).length);
    a.ws.close();
    b.ws.close();
  });

  it('"disconnect" drops only the asking connection; actions are rate limited', async () => {
    const { ws: url } = await start();
    const a = connect(url);
    const b = connect(url);
    await Promise.all([a.open, b.open]);
    b.ws.send(JSON.stringify({ type: 'action', action: 'silence', requestId: 'x1' }));
    b.ws.send(JSON.stringify({ type: 'action', action: 'silence', requestId: 'x2' }));
    await until(() => b.msgs.some((m) => m.type === 'error'));
    expect(b.msgs.find((m) => m.type === 'error')).toMatchObject({ code: 'rate_limited', requestId: 'x2' });
    a.ws.send(JSON.stringify({ type: 'action', action: 'disconnect' }));
    expect(await a.closed).toBe(1006);
    expect(b.ws.readyState).toBe(WebSocket.OPEN);
    b.ws.close();
  });

  it('refuses connections over the limit with HTTP 503 before the upgrade', async () => {
    app = await buildStand({ tickMs: 60_000, maxClients: 2, live: { apiKey: undefined } });
    const http = await app.listen({ host: '127.0.0.1', port: 0 });
    const url = http.replace('http', 'ws') + '/ws';
    const a = connect(url);
    const b = connect(url);
    await Promise.all([a.open, b.open]);
    // Refused before the WebSocket exists (HTTP 503), so no socket can misbehave meanwhile.
    const c = new WebSocket(url);
    const status = await new Promise<number>((r) => c.on('unexpected-response', (_req, res) => r(res.statusCode ?? 0)));
    expect(status).toBe(503);
    a.ws.close();
    b.ws.close();
  });

  it('WebSocket policy: schema errors, then 1008 on the third', async () => {
    const { ws: url } = await start(10_000);
    const c = connect(url);
    await c.open;
    c.ws.send(JSON.stringify({ type: 'subscribe', source: 'sim', symbol: 'no', requestId: 'r1' }));
    c.ws.send(JSON.stringify({ type: 'hello' }));
    await until(() => c.msgs.length >= 2);
    expect(c.msgs[0]).toEqual({ type: 'error', code: 'invalid_message', message: 'message does not match the schema', requestId: 'r1' });
    expect(c.msgs[1]).toMatchObject({ type: 'error', requestId: null });
    c.ws.send('{"type":1}');
    expect(await c.closed).toBe(1008);
  });

  it('WebSocket policy: invalid JSON closes with 1007, binary with 1003', async () => {
    const { ws: url } = await start(10_000);
    const a = connect(url);
    await a.open;
    a.ws.send('{oops');
    expect(await a.closed).toBe(1007);
    const b = connect(url);
    await b.open;
    b.ws.send(Buffer.from([1, 2, 3]));
    expect(await b.closed).toBe(1003);
  });
});

describe('stand hardening (independent review)', () => {
  it('Origin: same host or allow-listed only', () => {
    expect(allowedOrigin('https://demo.example', 'demo.example', undefined)).toBe(true);
    expect(allowedOrigin('https://evil.example', 'demo.example', undefined)).toBe(false);
    expect(allowedOrigin('https://partner.example', 'demo.example', 'https://partner.example')).toBe(true);
    expect(allowedOrigin('not a url', 'demo.example', undefined)).toBe(false);
  });

  it('a socket from another site is refused; one without Origin (non-browser) is accepted', async () => {
    const { ws: url } = await start(60_000);
    const evil = new WebSocket(url, { origin: 'https://evil.example' });
    const refused = await new Promise<boolean>((r) => {
      evil.on('error', () => r(true));
      evil.on('open', () => r(false));
    });
    expect(refused).toBe(true);
    const ok = connect(url);
    await ok.open;
    ok.ws.close();
  });

  it('a message flood closes the connection with 1008', async () => {
    const { ws: url } = await start(60_000);
    const c = connect(url);
    await c.open;
    for (let i = 0; i < 30; i++) c.ws.send(JSON.stringify({ type: 'chaos', duplicates: false, reorder: false, drop: false }));
    expect(await c.closed).toBe(1008);
  });

  it('shared actions have a cooldown: a symbol cannot be kept halted by re-sending', async () => {
    const { ws: url } = await start(60_000);
    const c = connect(url);
    await c.open;
    c.ws.send(JSON.stringify({ type: 'subscribe', source: 'sim', symbol: 'ORBT' }));
    await until(() => c.msgs.some((m) => m.type === 'subscribed'));
    c.ws.send(JSON.stringify({ type: 'action', action: 'halt' }));
    await new Promise((r) => setTimeout(r, 1100)); // past the per-connection rate limit
    c.ws.send(JSON.stringify({ type: 'action', action: 'halt' }));
    await until(() => c.msgs.some((m) => m.type === 'error'));
    expect(c.msgs.find((m) => m.type === 'error')).toMatchObject({ code: 'cooldown' });
    c.ws.close();
  });

  it('malformed TWELVEDATA_SYMBOLS entries are dropped instead of failing the health check', () => {
    expect(parseSymbols('BTC/USD, eth/usd ,ETH/USD:Coinbase,ETH/USD')).toEqual(['BTC/USD', 'ETH/USD']);
    expect(parseSymbols('bad')).toEqual(['BTC/USD', 'ETH/USD']);
  });
});
