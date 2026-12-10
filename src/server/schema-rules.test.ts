// Регрессионные тесты проверки схем при запуске сервера.
import Fastify, { type FastifySchema } from 'fastify';
import { Type, type TSchema } from 'typebox';
import { describe, expect, test } from 'vitest';
import { SafeInteger } from '../shared/schema.ts';
import { validatorCompiler } from './validation.ts';

type Part = 'body' | 'querystring' | 'params' | 'headers';
const REQUEST_PARTS = ['body', 'querystring', 'params'] as const;

const closed = { additionalProperties: false };
const open = () => Type.Object({ a: Type.Optional(Type.String()) });
const wrap = (child: TSchema) => Type.Object({ child: Type.Optional(child) }, closed);

async function start(schema: FastifySchema) {
  const app = Fastify().setValidatorCompiler(validatorCompiler);
  app.post('/x/:a', { schema }, () => ({}));
  await app.ready();
  return app;
}

const startPart = (part: Part, schema: unknown) => start({ [part]: schema });

describe.each(REQUEST_PARTS)('additionalProperties в %s задаётся явно', (part) => {
  test('без него сервер не запускается', async () => {
    await expect(startPart(part, open())).rejects.toThrow(
      `Схема "${part}": у объекта не задан additionalProperties`,
    );
  });

  test.each([
    ['true', true],
    ['false', false],
    ['схема', Type.String()],
  ])('значение «%s» допускается', async (_name, additionalProperties) => {
    const app = await startPart(part, Type.Object({}, { additionalProperties }));
    await app.close();
  });
});

describe('вложенные объекты тоже проверяются', () => {
  test.each([
    ['свойство', wrap(open())],
    ['элемент массива', wrap(Type.Array(open()))],
    ['вариант объединения', wrap(Type.Union([open(), Type.Null()]))],
    ['часть пересечения', wrap(Type.Intersect([open()]))],
    ['кортеж', wrap(Type.Tuple([open()]))],
    ['Record', wrap(Type.Record(Type.String(), Type.String()))],
    ['значение Record', wrap(Type.Record(Type.String(), open(), closed))],
    ['схема динамических ключей', wrap(Type.Object({}, { additionalProperties: open() }))],
    ['рекурсивная схема', wrap(Type.Cyclic({ Node: open() }, 'Node'))],
    ['третий уровень', wrap(wrap(Type.Array(open())))],
  ])('нарушение найдено: %s', async (_name, schema) => {
    await expect(startPart('body', schema)).rejects.toThrow('не задан additionalProperties');
  });

  test('исправленные вложенные схемы запускаются', async () => {
    const child = Type.Object({ a: Type.String() }, closed);
    const app = await startPart(
      'body',
      Type.Object(
        {
          list: Type.Array(child),
          either: Type.Union([child, Type.Null()]),
          map: Type.Record(Type.String(), child, closed),
          tree: Type.Cyclic(
            { Node: Type.Object({ next: Type.Optional(Type.Ref('Node')) }, closed) },
            'Node',
          ),
        },
        closed,
      ),
    );
    await app.close();
  });

  test('ссылка на отсутствующее определение останавливает запуск', async () => {
    await expect(startPart('body', wrap(Type.Ref('Missing')))).rejects.toThrow('нельзя проверить');
  });

  test('валидатор запросов схему ответа не трогает', async () => {
    const app = await start({ response: { 200: open() } });
    await app.close();
  });
});

describe('headers', () => {
  test.each([
    ['не задан', {}],
    ['true', { additionalProperties: true }],
  ])('additionalProperties %s: стандартные заголовки проходят', async (_name, options) => {
    const schema = Type.Object({ 'x-page': SafeInteger() }, options);
    const app = await startPart('headers', schema);
    const res = await app.inject({
      method: 'POST',
      url: '/x/1',
      headers: { 'x-page': '1', 'user-agent': 'test', accept: '*/*', 'accept-language': 'ru' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  test.each([
    ['false', false],
    ['схема', Type.String()],
  ])('запрет «%s» останавливает запуск', async (_name, additionalProperties) => {
    const schema = Type.Object({}, { additionalProperties });
    await expect(startPart('headers', schema)).rejects.toThrow('в headers может быть только true');
  });
});

describe('целые числа ограничены безопасным диапазоном', () => {
  test.each([
    ['без границ', Type.Integer()],
    ['только minimum', Type.Integer({ minimum: 0 })],
    ['только maximum', Type.Integer({ maximum: 10 })],
    ['небезопасный maximum', Type.Integer({ minimum: 0, maximum: 2 ** 53 })],
    ['небезопасный minimum', SafeInteger({ minimum: -(2 ** 53) })],
    ['в массиве', Type.Array(Type.Integer())],
    ['ключи со значением Integer', Type.Record(Type.String(), Type.Integer(), closed)],
  ])('запуск останавливается: %s', async (_name, schema) => {
    await expect(startPart('querystring', wrap(schema))).rejects.toThrow('безопасном диапазоне');
  });

  test.each(['body', 'params', 'headers'] as const)('правило действует и в %s', async (part) => {
    const options = part === 'headers' ? {} : closed;
    const schema = Type.Object({ a: Type.Integer() }, options);
    await expect(startPart(part, schema)).rejects.toThrow('безопасном диапазоне');
  });
});

describe('динамические ключи', () => {
  async function app(querystring: TSchema) {
    const server = Fastify().setValidatorCompiler(validatorCompiler);
    server.get('/q', { schema: { querystring } }, (request) => request.query);
    await server.ready();
    return server;
  }

  test('true пропускает лишний параметр без изменений, false отклоняет', async () => {
    const loose = await app(Type.Object({}, { additionalProperties: true }));
    expect((await loose.inject('/q?extra=5.5')).json()).toStrictEqual({ extra: '5.5' });
    const strict = await app(Type.Object({}, closed));
    expect((await strict.inject('/q?extra=1')).statusCode).toBe(400);
    await loose.close();
    await strict.close();
  });

  test.each([
    ['схема остальных ключей', Type.Object({}, { additionalProperties: SafeInteger() })],
    ['Record', Type.Record(Type.String(), SafeInteger(), closed)],
  ])('%s: значения преобразуются без потерь', async (_name, schema) => {
    const server = await app(schema);
    expect((await server.inject('/q?x=5&y=-1')).json()).toStrictEqual({ x: 5, y: -1 });
    for (const query of ['x=5.5', 'x=abc', 'x=', 'x=9007199254740993']) {
      expect((await server.inject(`/q?${query}`)).statusCode, query).toBe(400);
    }
    await server.close();
  });
});
