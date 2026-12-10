// Интеграционные тесты проверки ответов: настоящий порт и fetch.
import { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { NoQuery } from '../shared/schema.ts';
import { createApp } from './app.ts';

const SECRET = 'SECRET-db-password';
const Reply = Type.Object({ a: Type.String() }, { additionalProperties: false });
const schema = { querystring: NoQuery(), response: { 200: Reply } };
const ok = { a: 'x' };

const logs: string[] = [];
const app = createApp({
  server: { logger: { level: 'error', stream: { write: (line: string) => logs.push(line) } } },
});
let address: string;

type Handler = (request: FastifyRequest, reply: FastifyReply) => unknown;
const badHeader = (reply: FastifyReply) => reply.header('x-bad', `${SECRET}\nx`);

const broken: [string, Handler][] = [
  ['/invalid', (_q, reply) => (reply.header('x-internal', SECRET), { a: SECRET, b: 1 })],
  ['/stream', (_q, reply) => reply.send(Readable.from([SECRET]))],
  ['/header', (_q, reply) => (badHeader(reply), ok)],
  ['/status', (_q, reply) => (reply.code(1000), ok)],
  ['/raw', (_q, reply) => (reply.raw.end(SECRET), ok)],
];

beforeAll(async () => {
  app.get('/ok', { schema }, () => ok);
  for (const [url, handler] of broken) app.get(url, { schema }, handler as never);
  app.register((child, _options, done) => {
    child.addHook('onSend', async (_q, reply) => {
      await Promise.resolve();
      badHeader(reply);
    });
    child.get('/header-in-hook', { schema }, () => ok);
    done();
  });
  address = await app.listen({ host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  app.server.closeAllConnections();
  await app.close();
});

const get = (url: string, method = 'GET') =>
  fetch(address + url, { method, signal: AbortSignal.timeout(2000) });

describe('отказ по настоящей сети', () => {
  test.each([...broken.map(([url]) => url), '/header-in-hook'])(
    '%s: 500 без секрета, сервер отвечает дальше',
    async (url) => {
      const before = logs.length;
      const res = await get(url);
      expect(res.status).toBe(500);
      const body = await res.text();
      expect(JSON.parse(body)).toMatchObject({ message: 'Internal Server Error' });
      expect(body + JSON.stringify([...res.headers])).not.toContain(SECRET);
      expect(logs.length).toBeGreaterThan(before);
      expect(await (await get('/ok')).json()).toStrictEqual(ok);
    },
  );

  test('HEAD: тот же статус и пустое тело', async () => {
    for (const [url, status] of [
      ['/ok', 200],
      ['/invalid', 500],
    ] as const) {
      const res = await get(url, 'HEAD');
      expect(res.status).toBe(status);
      expect(await res.text()).toBe('');
    }
  });
});
