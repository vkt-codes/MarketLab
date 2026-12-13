import { Value } from 'typebox/value';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { HistoryResponseSchema, ServerMsgSchema, type ServerMsg } from '../../shared/feed.ts';
import { buildStand } from './stand.ts';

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

  it('duplicates trades when the fault is on', async () => {
    const { http, ws: url } = await start();
    await fetch(`${http}/api/chaos`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ duplicates: true, reorder: false, drop: false }) });
    const c = connect(url);
    await c.open;
    c.ws.send(JSON.stringify({ type: 'subscribe', source: 'sim', symbol: 'KITE' }));
    await until(() => {
      const seqs = c.msgs.flatMap((m) => (m.type === 'trade' ? [m.seq] : []));
      return new Set(seqs).size < seqs.length;
    });
    c.ws.close();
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
