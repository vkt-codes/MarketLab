import { once } from 'node:events';
import { Value } from 'typebox/value';
import { afterAll, beforeAll, expect, expectTypeOf, test } from 'vitest';
import { WebSocket } from 'ws';
import { buildApp } from './server.ts';
import { CandleListSchema, sampleCandles, type Candle } from './shared/schemas.ts';

let app: Awaited<ReturnType<typeof buildApp>>;
let address: string;

const candle = sampleCandles[0];

const post = (body: unknown) =>
  fetch(`${address}/candles`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  app = await buildApp();
  address = await app.listen({ host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  await app.close();
});

test('Fastify отвечает', async () => {
  const res = await fetch(`${address}/health`);
  expect(await res.json()).toEqual({ ok: true });
});

test('Тип выводится из схемы', () => {
  // Проверяется командой typecheck, а не во время запуска.
  expectTypeOf<Candle>().toEqualTypeOf<{
    time: string;
    open: string;
    high: string;
    low: string;
    close: string;
    volume: string;
    note: string | null;
  }>();
});

test('OpenAPI построен из общих схем', async () => {
  const spec = (await (await fetch(`${address}/docs/json`)).json()) as {
    openapi: string;
    paths: Record<
      string,
      { post?: { requestBody: { content: Record<string, { schema: { properties: object } }> } } }
    >;
  };
  expect(spec.openapi).toMatch(/^3\./);
  expect(Object.keys(spec.paths)).toEqual(['/health', '/candles']);
  const body = spec.paths['/candles'].post!.requestBody.content['application/json'];
  expect(body.schema.properties).toMatchObject({ note: { type: 'string', nullable: true } });
});

test('Тело запроса принимается без изменения значений', async () => {
  for (const note of [null, '', 'текст']) {
    const res = await post({ ...candle, note });
    expect(await res.json()).toEqual({ ...candle, note });
  }
});

test.each([
  ['число вместо строки', { ...candle, close: 12 }],
  ['лишнее поле', { ...candle, extra: 1 }],
  ['несуществующая дата', { ...candle, time: '2026-13-45' }],
  ['нет поля', { ...candle, note: undefined }],
])('Тело отклоняется: %s', async (_name, body) => {
  expect((await post(body)).status).toBe(400);
});

test('querystring приводится к числу и ограничен', async () => {
  const get = (query: string) => fetch(`${address}/candles${query}`);
  expect(await (await get('?limit=1')).json()).toHaveLength(1);
  expect(Value.Check(CandleListSchema, await (await get('')).json())).toBe(true);
  for (const query of ['?limit=0', '?limit=1001', '?limit=abc']) {
    expect((await get(query)).status, query).toBe(400);
  }
});

test('WebSocket возвращает сообщение', async () => {
  const socket = new WebSocket(`${address.replace('http', 'ws')}/ws`);
  await once(socket, 'open');
  socket.send('ping');
  const [data] = (await once(socket, 'message')) as [Buffer];
  expect(data.toString()).toBe('ping');
  socket.close();
});
