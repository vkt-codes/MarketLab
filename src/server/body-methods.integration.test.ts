// Интеграционные тесты: body у DELETE и OPTIONS через настоящий порт и fetch.
import { Type } from 'typebox';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { NoBody, NoQuery, SafeInteger } from '../shared/schema.ts';
import { createApp } from './app.ts';

const closed = { additionalProperties: false };
const Body = Type.Object(
  {
    id: SafeInteger(),
    note: Type.Union([Type.String(), Type.Null()]),
    nested: Type.Optional(Type.Object({ flag: Type.Boolean() }, closed)),
  },
  closed,
);

const app = createApp();
let address: string;
let calls = 0;

beforeAll(async () => {
  for (const method of ['DELETE', 'OPTIONS'] as const) {
    app.route({
      method,
      url: '/item',
      schema: { querystring: NoQuery(), body: Body, response: { 200: Body } },
      handler: (request) => {
        calls += 1;
        return request.body;
      },
    });
    app.route({
      method,
      url: '/empty',
      schema: { querystring: NoQuery(), body: NoBody(), response: { 200: Type.Object({}, closed) } },
      handler: () => {
        calls += 1;
        return {};
      },
    });
  }
  address = await app.listen({ host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  await app.close();
});

const valid = { id: 1, note: null };
const json = { 'content-type': 'application/json' };

describe.each(['DELETE', 'OPTIONS'])('%s: body', (method) => {
  const send = (path: string, init: RequestInit = {}) =>
    fetch(`${address}${path}`, { method, ...init });

  test.each([
    valid,
    { id: -5, note: '' },
    { id: 0, note: 'текст', nested: { flag: false } },
  ])('принимается без изменений: %o', async (body) => {
    const res = await send('/item', { headers: json, body: JSON.stringify(body) });
    expect(res.status).toBe(200);
    expect(await res.json()).toStrictEqual(body);
  });

  test.each([
    ['число строкой', JSON.stringify({ ...valid, id: '1' })],
    ['дробное вместо целого', JSON.stringify({ ...valid, id: 1.5 })],
    ['целое вне безопасного диапазона', '{"id":9007199254740993,"note":null}'],
    ['лишнее поле', JSON.stringify({ ...valid, extra: 1 })],
    ['лишнее вложенное поле', JSON.stringify({ ...valid, nested: { flag: true, x: 1 } })],
    ['нет обязательного поля', JSON.stringify({ id: 1 })],
    ['null вместо объекта', 'null'],
    ['повреждённый JSON', '{"id":1,'],
    ['пустая строка', ''],
  ])('400 и обработчик не вызван: %s', async (_name, body) => {
    const before = calls;
    const res = await send('/item', { headers: json, body });
    expect(res.status).toBe(400);
    expect(calls).toBe(before);
  });

  test.each([
    ['без тела', {}, 400],
    ['text/plain', { body: JSON.stringify(valid) }, 400],
    ['без Content-Type', { body: new TextEncoder().encode(JSON.stringify(valid)) }, 415],
  ])('отклоняется: %s', async (_name, init, status) => {
    const before = calls;
    expect((await send('/item', init)).status).toBe(status);
    expect(calls).toBe(before);
  });

  test('NoBody: без тела 200, любое содержимое 400', async () => {
    expect((await send('/empty')).status).toBe(200);
    const before = calls;
    for (const body of ['{}', '0', '""']) {
      expect((await send('/empty', { headers: json, body })).status, body).toBe(400);
    }
    expect(calls).toBe(before);
  });
});
