// Регрессионный тест правила линтера: Fastify создаётся только через createApp().
import { join } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, test } from 'vitest';

const eslint = new ESLint({ cwd: join(import.meta.dirname, '..', '..') });
const RULES = [
  '@typescript-eslint/no-restricted-imports',
  'no-restricted-syntax',
  'marketlab/no-raw-reply',
];

async function violations(code: string, filePath: string) {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.filter((m) => RULES.includes(m.ruleId ?? '')).length;
}

describe('reply.raw и reply.hijack запрещены в прикладном коде', { timeout: 60_000 }, () => {
  const handler = (body: string) =>
    `import type { FastifyInstance } from 'fastify';
export const register = (app: FastifyInstance) => {
  app.get('/x', (request, r) => {
    ${body}
    return request.url;
  });
};`;

  test.each([
    'r.raw.end();',
    "r['raw'].end();",
    'r.hijack();',
    "r['hijack']();",
    'const { raw } = r; raw.end();',
    'const { hijack } = r; void hijack;',
    'const socket = r.raw.socket; void socket;',
  ])('запрещено при любом имени переменной: %s', async (body) => {
    expect(await violations(handler(body), 'smoke/server.ts')).toBeGreaterThan(0);
  });

  test('запрещено и при деструктуризации параметра', async () => {
    const code = `import type { FastifyReply } from 'fastify';
export const f = ({ raw }: FastifyReply) => raw;`;
    expect(await violations(code, 'smoke/server.ts')).toBeGreaterThan(0);
  });

  test.each([
    'void request.raw;',
    'void String.raw`a`;',
    'const other = { raw: 1 }; void other.raw;',
    'void r.statusCode;',
  ])('не мешает остальному: %s', async (body) => {
    expect(await violations(handler(body), 'smoke/server.ts')).toBe(0);
  });

  test('в response.ts разрешено: это сама защита', async () => {
    const code = handler('void r.raw;');
    expect(await violations(code, 'src/server/response.ts')).toBe(0);
  });
});

describe('прямое создание Fastify запрещено', { timeout: 60_000 }, () => {
  test.each([
    ["import Fastify from 'fastify';\nFastify();"],
    ["import { fastify } from 'fastify';\nfastify();"],
    ["import { default as make } from 'fastify';\nmake();"],
    ["import * as lib from 'fastify';\nlib.default();"],
    ["export { default } from 'fastify';"],
    ["export * from 'fastify';"],
    ["import make from 'fastify/fastify.js';\nmake();"],
    ["const lib = await import('fastify');\nlib.default();"],
  ])('в прикладном TypeScript: %s', async (code) => {
    expect(await violations(code, 'smoke/server.ts')).toBeGreaterThan(0);
  });

  test.each([
    ["import Fastify from 'fastify';\nFastify();"],
    ["const Fastify = require('fastify');\nFastify();"],
  ])('в JavaScript: %s', async (code) => {
    expect(await violations(code, 'eslint.config.js')).toBeGreaterThan(0);
  });

  test.each([
    ["import type { FastifyInstance } from 'fastify';\nexport type App = FastifyInstance;"],
    ["import { type FastifyRequest } from 'fastify';\nexport type R = FastifyRequest;"],
    ["import type Fastify from 'fastify';\nexport type F = typeof Fastify;"],
  ])('типы импортировать можно: %s', async (code) => {
    expect(await violations(code, 'smoke/server.ts')).toBe(0);
  });

  test.each(['src/server/app.ts', 'src/server/app.test.ts'])('исключение: %s', async (filePath) => {
    expect(await violations("import Fastify from 'fastify';\nFastify();", filePath)).toBe(0);
  });
});
