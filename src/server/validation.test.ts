// Регрессионные тесты правил из docs/architecture.md.
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify from 'fastify';
import { Type } from 'typebox';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { SafeInteger } from '../shared/schema.ts';
import { validatorCompiler } from './validation.ts';

const DEFAULT_LIMIT = 100;
const strict = { additionalProperties: false };

const Body = Type.Object(
  {
    count: SafeInteger(),
    price: Type.Number(),
    active: Type.Boolean(),
    note: Type.Union([Type.String(), Type.Null()]),
    comment: Type.Union([Type.Null(), Type.String()]),
    nested: Type.Optional(Type.Object({ id: SafeInteger() }, strict)),
  },
  strict,
);

const Query = Type.Object(
  {
    limit: Type.Optional(SafeInteger({ minimum: 1, maximum: 1000 })),
    price: Type.Optional(Type.Number()),
    big: Type.Optional(SafeInteger()),
    active: Type.Optional(Type.Boolean()),
    text: Type.Optional(Type.String()),
    ids: Type.Optional(Type.Array(SafeInteger())),
    side: Type.Optional(Type.Union([Type.Literal('buy'), Type.Literal('sell')])),
  },
  strict,
);

async function buildApp() {
  const app = Fastify()
    .setValidatorCompiler(validatorCompiler)
    .withTypeProvider<TypeBoxTypeProvider>();

  app.post('/body', { schema: { body: Body } }, (request) => request.body);
  app.get('/query', { schema: { querystring: Query } }, (request) => request.query);
  // Значение по умолчанию задаётся здесь, после проверки, и только для отсутствующего параметра.
  app.get('/default', { schema: { querystring: Query } }, (request) => ({
    limit: request.query.limit ?? DEFAULT_LIMIT,
  }));
  app.get(
    '/items/:id',
    { schema: { params: Type.Object({ id: SafeInteger() }, strict) } },
    (request) => request.params,
  );
  app.get(
    '/headers',
    { schema: { headers: Type.Object({ 'x-page': SafeInteger() }) } },
    (request) => ({ page: request.headers['x-page'] }),
  );

  await app.ready();
  return app;
}

let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
});

const valid = { count: 1, price: 1.5, active: true, note: 'a', comment: 'b' };

const postRaw = (payload: string, contentType = 'application/json') =>
  app.inject({ method: 'POST', url: '/body', payload, headers: { 'content-type': contentType } });
const post = (body: object) => postRaw(JSON.stringify(body));
const get = (url: string) => app.inject({ method: 'GET', url });

describe('body проверяется строго и не преобразуется', () => {
  test.each([
    valid,
    { ...valid, note: null, comment: '' },
    { ...valid, note: '', comment: null },
    { ...valid, count: 0, price: 0, active: false, nested: { id: 1 } },
  ])('принимается без изменений: %o', async (body) => {
    const res = await post(body);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual(body);
  });

  test.each([
    ['число строкой', { ...valid, price: '1.5' }],
    ['boolean строкой', { ...valid, active: 'true' }],
    ['boolean числом', { ...valid, active: 1 }],
    ['число вместо строки', { ...valid, note: 1 }],
    ['дробное вместо целого', { ...valid, count: 5.5 }],
    ['null вместо числа', { ...valid, price: null }],
    ['нет обязательного поля', { ...valid, price: undefined }],
    ['значение вместо объекта', { ...valid, nested: 1 }],
  ])('400: %s', async (_name, body) => {
    expect((await post(body)).statusCode).toBe(400);
  });

  test('400: целое за пределами точности', async () => {
    const payload = JSON.stringify(valid).replace('"count":1', '"count":9007199254740993');
    expect((await postRaw(payload)).statusCode).toBe(400);
  });

  test.each([
    ['без тела', '', 'application/json'],
    ['тело null', 'null', 'application/json'],
    ['text/plain', JSON.stringify(valid), 'text/plain'],
  ])('400: %s', async (_name, payload, contentType) => {
    expect((await postRaw(payload, contentType)).statusCode).toBe(400);
  });
});

describe('дополнительные поля дают 400', () => {
  test.each(['extra', 'constructor', 'toString', '__proto__'])('в body: %s', async (key) => {
    const payload = JSON.stringify(valid).replace('{', `{"${key}":1,`);
    expect((await postRaw(payload)).statusCode).toBe(400);
  });

  test('во вложенном объекте body', async () => {
    expect((await post({ ...valid, nested: { id: 1, extra: 1 } })).statusCode).toBe(400);
  });

  test.each(['extra=1', 'constructor=1', 'toString=1', 'limit=5&extra=1'])(
    'в querystring: %s',
    async (query) => {
      expect((await get(`/query?${query}`)).statusCode).toBe(400);
    },
  );
});

describe('query преобразуется только без потери значения', () => {
  test.each([
    ['limit=5', { limit: 5 }],
    ['price=5', { price: 5 }],
    ['price=-1.25', { price: -1.25 }],
    ['price=100.00', { price: 100 }],
    ['price=0.00000001', { price: 1e-8 }],
    ['price=1000000000000000000000', { price: 1e21 }],
    ['active=true', { active: true }],
    ['active=false', { active: false }],
    ['text=5.50', { text: '5.50' }],
    ['text=', { text: '' }],
    ['text=null', { text: 'null' }],
    ['ids=1', { ids: [1] }],
    ['ids=1&ids=2', { ids: [1, 2] }],
    ['side=buy', { side: 'buy' }],
  ])('?%s', async (query, expected) => {
    const res = await get(`/query?${query}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual(expected);
  });

  test.each([
    'limit=5.5',
    'limit=5.0',
    'limit=true',
    'limit=',
    'limit=abc',
    'limit=5abc',
    'limit=%205',
    'limit=%2B5',
    'limit=05',
    'limit=0x10',
    'limit=1e2',
    'limit=0',
    'limit=1001',
    'limit=1&limit=2',
    'big=9007199254740993',
    'price=0.1000000000000000000001',
    'price=Infinity',
    'price=NaN',
    `price=${'9'.repeat(400)}`,
    'active=1',
    'active=TRUE',
    'ids=1&ids=2.5',
    'side=hold',
  ])('400: ?%s', async (query) => {
    expect((await get(`/query?${query}`)).statusCode).toBe(400);
  });

  test('те же правила для params', async () => {
    expect((await get('/items/5')).json()).toStrictEqual({ id: 5 });
    expect((await get('/items/5.5')).statusCode).toBe(400);
  });

  test('те же правила для headers', async () => {
    const send = (page: string) =>
      app.inject({ method: 'GET', url: '/headers', headers: { 'x-page': page } });
    expect((await send('2')).json()).toStrictEqual({ page: 2 });
    expect((await send('2.5')).statusCode).toBe(400);
  });
});

describe('значения по умолчанию', () => {
  test('подставляются только отсутствующему параметру', async () => {
    expect((await get('/default')).json()).toStrictEqual({ limit: DEFAULT_LIMIT });
    expect((await get('/default?limit=7')).json()).toStrictEqual({ limit: 7 });
  });

  test.each(['limit=', 'limit=abc', 'limit=0', 'limit=5.5'])(
    'не заменяют некорректное значение: ?%s',
    async (query) => {
      expect((await get(`/default?${query}`)).statusCode).toBe(400);
    },
  );
});
