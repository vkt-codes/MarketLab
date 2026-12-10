// Регрессионные тесты строгой проверки ответов.
import { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { Compile } from 'typebox/compile';
import { describe, expect, test, vi } from 'vitest';
import { DecimalString, NoBody, NoQuery, SafeInteger } from '../shared/schema.ts';
import { createApp } from './app.ts';
import { ClientError } from './errors.ts';

vi.mock('typebox/compile', async (importOriginal) => {
  const original = await importOriginal<typeof import('typebox/compile')>();
  return { ...original, Compile: vi.fn(original.Compile) };
});

type App = ReturnType<typeof createApp>;

const SECRET = 'СЕКРЕТ-пароль-от-базы';
const FIXED_500 = { statusCode: 500, error: 'Internal Server Error', message: 'Internal Server Error' };
const closed = { additionalProperties: false };

const Item = Type.Object(
  {
    price: DecimalString(),
    count: SafeInteger(),
    note: Type.Union([Type.String(), Type.Null()]),
    tag: Type.Optional(Type.String()),
  },
  closed,
);
const item = { price: '0.3', count: 1, note: null };

async function build(register: (app: App) => void) {
  const logs: string[] = [];
  const app = createApp({
    server: { logger: { level: 'error', stream: { write: (line: string) => logs.push(line) } } },
  });
  register(app);
  await app.ready();
  return { app, logs };
}

type Handler = (request: FastifyRequest, reply: FastifyReply) => unknown;

/** Маршрут GET /x с заданными response-схемами. */
const route = (handler: Handler, response: object = { 200: Item }) => (app: App) => {
  app.get('/x', { schema: { querystring: NoQuery(), response } }, handler);
};

async function call(register: (app: App) => void, method: 'GET' | 'HEAD' = 'GET') {
  const { app, logs } = await build(register);
  const res = await app.inject({ method, url: '/x' });
  await app.close();
  return { res, logs: logs.join('') };
}

/** Ответ клиенту фиксированный, секрет не ушёл, причина записана. */
async function expectRejected(register: (app: App) => void, reason: string) {
  const { res, logs } = await call(register);
  expect(res.statusCode).toBe(500);
  expect(res.json()).toStrictEqual(FIXED_500);
  expect(res.body + JSON.stringify(res.headers)).not.toContain(SECRET);
  expect(logs).toContain(reason);
}

describe('правильный ответ проходит без изменений', () => {
  test.each([
    item,
    { ...item, note: 'текст', tag: 'a' },
    { ...item, tag: undefined },
    Object.assign(Object.create(null) as object, item),
  ])('%o', async (value) => {
    const { res, logs } = await call(route(() => value));
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(JSON.stringify(value));
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(logs).toBe('');
  });
});

describe('никаких преобразований, округлений и подстановок', () => {
  test.each([
    ['число вместо денежной строки', { ...item, price: 0.1 + 0.2 }],
    ['null вместо строки', { ...item, price: null }],
    ['дробное вместо целого', { ...item, count: 5.7 }],
    ['строка вместо целого', { ...item, count: '5' }],
    ['текст вместо целого', { ...item, count: SECRET }],
    ['небезопасное целое', { ...item, count: 2 ** 53 }],
    ['лишнее поле не удаляется молча', { ...item, passwordHash: SECRET }],
    ['нет обязательного поля', { price: '1', count: 1 }],
    ['пустая строка вместо числа', { ...item, count: '' }],
    ['неверный формат денег', { ...item, price: '1e5' }],
  ])('%s', async (_name, value) => {
    await expectRejected(route(() => value), 'не соответствует схеме статуса 200');
  });

  class Row {
    price = '1';
    count = 1;
    note = null;
  }
  const cyclic: Record<string, unknown> = { ...item };
  cyclic['self'] = cyclic;
  const getter = Object.defineProperty({ count: 1, note: null }, 'price', {
    get: () => '1',
    enumerable: true,
  });
  const hidden = Object.defineProperty({ count: 1, note: null }, 'price', { value: '1' });

  test.each([
    ['Date вместо строки', { ...item, note: new Date(0) }, 'не простой объект'],
    ['toJSON подменяет данные', { ...item, toJSON: () => ({ SECRET }) }, 'toJSON'],
    ['экземпляр класса', new Row(), 'не простой объект'],
    ['Map', new Map([['price', '1']]), 'не простой объект'],
    ['NaN', { ...item, count: Number.NaN }, 'NaN или Infinity'],
    ['Infinity', { ...item, count: Infinity }, 'NaN или Infinity'],
    ['BigInt', { ...item, count: 1n }, 'bigint'],
    ['функция', { ...item, tag: () => SECRET }, 'function'],
    ['цикл', cyclic, 'циклическая ссылка'],
    ['геттер', getter, 'геттер'],
    ['скрытое свойство', hidden, 'скрытое свойство'],
  ])('%s', async (_name, value, reason) => {
    await expectRejected(route(() => value), reason);
  });

  const List = { 200: Type.Array(Type.Union([Type.String(), Type.Null()])) };

  test.each([
    ['undefined в массиве', ['a', undefined]],
    // eslint-disable-next-line no-sparse-arrays
    ['пропуск в массиве', ['a', , 'b']],
  ])('%s не превращается в null', async (_name, value) => {
    await expectRejected(route(() => value, List), '/1');
  });

  test('toJSON у массива подменил бы весь ответ', async () => {
    // У массива обходятся только индексы, поэтому toJSON проверяется отдельно.
    const value = Object.assign(['a'], { toJSON: () => [SECRET] });
    await expectRejected(route(() => value, List), 'toJSON изменил бы значение');
  });

  test('в лог пишутся места и причины, но не значения', async () => {
    const { logs } = await call(route(() => ({ ...item, count: SECRET })));
    expect(logs).toContain('/count: must be integer');
    expect(logs).toContain('GET /x');
    expect(logs).not.toContain(SECRET);
  });
});

describe('ответ нельзя отправить мимо проверки', () => {
  const stream = () => Readable.from([SECRET]);

  test.each([
    ['строка', () => SECRET, 'строка в обход'],
    ['пустая строка', () => '', 'строка в обход'],
    ['Buffer', () => Buffer.from(SECRET), 'Buffer в обход'],
    ['Uint8Array', () => new TextEncoder().encode(SECRET), 'Buffer в обход'],
    ['поток Node', stream, 'поток или другой объект'],
    ['веб-поток', () => new Blob([SECRET]).stream(), 'поток или другой объект'],
    ['Response', () => new Response(SECRET), 'поток или другой объект'],
  ])('%s', async (_name, value, reason) => {
    await expectRejected(route(() => value()), reason);
  });

  test('отклонённый поток закрывается', async () => {
    const source = stream();
    await call(route(() => source));
    expect(source.destroyed).toBe(true);
  });

  test('готовая JSON-строка с Content-Type json', async () => {
    await expectRejected(
      route((_request, reply) => reply.type('application/json').send(JSON.stringify(item))),
      'строка в обход',
    );
  });

  test.each([
    ['null при схеме объекта', null, 'не соответствует схеме'],
    ['ничего', undefined, 'пустое тело'],
  ])('send(%s)', async (_name, value, reason) => {
    await expectRejected(route((_request, reply) => reply.send(value)), reason);
  });

  test('объект с не-JSON Content-Type', async () => {
    await expectRejected(
      route((_request, reply) => reply.type('text/plain').send(item)),
      'в обход проверки',
    );
  });

  test.each(['serializer', 'trailer', 'hijack', 'callNotFound'] as const)('reply.%s() запрещён', async (method) => {
    await expectRejected(
      route((_request, reply) => {
        (reply[method] as (...args: unknown[]) => void)(() => SECRET);
        return item;
      }),
      `reply.${method}() запрещён`,
    );
  });

  test.each(['writeHead', 'write', 'end'] as const)('reply.raw.%s() запрещён', async (method) => {
    await expectRejected(
      route((_request, reply) => {
        const raw = reply.raw as unknown as Record<string, (...args: unknown[]) => void>;
        raw[method](method === 'writeHead' ? 200 : SECRET);
        return item;
      }),
      `reply.raw.${method}() запрещён`,
    );
  });

  test('preSerialization, испортивший данные, не обходит проверку', async () => {
    await expectRejected((app) => {
      app.addHook('preSerialization', (_request, _reply, _payload, done) => {
        done(null, { ...item, secret: SECRET });
      });
      route(() => item)(app);
    }, 'не соответствует схеме');
  });

  test('onSend не может заменить проверенное тело', async () => {
    await expectRejected((app) => {
      app.addHook('onSend', () => Promise.resolve(SECRET));
      route(() => item)(app);
    }, 'строка в обход');
  });

  test('onSend не может сменить статус на тот, для которого схема другая', async () => {
    await expectRejected((app) => {
      app.addHook('onSend', async (_request, reply) => {
        reply.code(201);
      });
      route(() => item, { 200: Item, 201: Item })(app);
    }, 'в обход проверки');
  });

  test('onSend может добавить заголовок', async () => {
    const { res } = await call((app) => {
      app.addHook('onSend', (_request, reply, _payload, done) => {
        reply.header('x-extra', '1');
        done();
      });
      route(() => item)(app);
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-extra']).toBe('1');
    expect(res.json()).toStrictEqual(item);
  });

  test('при отказе заголовки обработчика не уходят', async () => {
    const { res } = await call(
      route((_request, reply) => {
        reply.header('x-internal', SECRET).header('set-cookie', `id=${SECRET}`);
        return { ...item, extra: 1 };
      }),
    );
    expect(res.headers['x-internal']).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('схема выбирается по статусу', () => {
  const Created = Type.Object({ id: SafeInteger() }, closed);
  const Missing = Type.Object({ reason: Type.String() }, closed);

  test.each([
    ['точный статус', { 201: Created }, 201, { id: 1 }],
    ['2xx', { '2xx': Created }, 202, { id: 1 }],
    ['default', { default: Created }, 203, { id: 1 }],
    ['объявленный 404', { 200: Item, 404: Missing }, 404, { reason: 'нет' }],
  ])('%s', async (_name, response, status, value) => {
    const { res } = await call(route((_q, reply) => reply.code(status).send(value), response));
    expect(res.statusCode).toBe(status);
    expect(res.json()).toStrictEqual(value);
  });

  test('данные от другого статуса не подходят', async () => {
    await expectRejected(
      route((_q, reply) => reply.code(201).send(item), { 200: Item, 201: Created }),
      'не соответствует схеме статуса 201',
    );
  });

  test('точный статус важнее 2xx', async () => {
    await expectRejected(
      route(() => item, { 200: Created, '2xx': Item }),
      'не соответствует схеме статуса 200',
    );
  });

  test.each([404, 201])('статус %s без схемы', async (status) => {
    await expectRejected(
      route((_q, reply) => reply.code(status).send({ secret: SECRET })),
      'для статуса нет response-схемы',
    );
  });
});

describe('ответы без тела', () => {
  const empty = { 204: NoBody() };

  test.each([
    ['send()', undefined],
    ['send(null)', null],
  ])('204 через %s', async (_name, value) => {
    const { res, logs } = await call(route((_q, reply) => reply.code(204).send(value), empty));
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(logs).toBe('');
  });

  test('async-обработчик без возврата: 204 при NoBody()', async () => {
    const { res } = await call(
      route(async (_q, reply) => {
        // reply — thenable: await на нём самом завис бы до отправки ответа.
        reply.code(204);
        await Promise.resolve();
      }, empty),
    );
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
  });

  test('async-обработчик забыл вернуть данные: 500, а не пустой 200', async () => {
    await expectRejected(
      route(async () => {
        await Promise.resolve();
      }),
      'пустое тело',
    );
  });

  test('204 с телом — ошибка, а не молчаливое отбрасывание', async () => {
    await expectRejected(
      route((_q, reply) => reply.code(204).send(item), empty),
      'не соответствует схеме статуса 204',
    );
  });

  test('204 под схемой 2xx с телом', async () => {
    await expectRejected(
      route((_q, reply) => reply.code(204).send(item), { '2xx': Item }),
      'не бывает тела',
    );
  });

  test('переадресация с объявленным NoBody()', async () => {
    const response = { 200: Item, 302: NoBody() };
    const { res } = await call(route((_q, reply) => reply.redirect('/y'), response));
    expect(res.statusCode).toBe(302);
    expect(res.headers['location']).toBe('/y');
  });

  test('переадресация без схемы', async () => {
    await expectRejected(
      route((_q, reply) => reply.redirect('/y')),
      'для статуса нет response-схемы',
    );
  });

  test.each([204, 304])('у статуса %s схема обязана быть NoBody()', async (status) => {
    const register = route(() => item, { 200: Item, [status]: Item });
    await expect(build(register)).rejects.toThrow('схема должна быть NoBody()');
  });

  test('HEAD проверяется так же, как GET', async () => {
    const good = await call(route(() => item), 'HEAD');
    expect(good.res.statusCode).toBe(200);
    expect(good.res.body).toBe('');
    expect(good.res.headers['content-length']).toBe(String(JSON.stringify(item).length));

    const bad = await call(route(() => ({ ...item, extra: SECRET })), 'HEAD');
    expect(bad.res.statusCode).toBe(500);
    expect(bad.res.body).toBe('');
  });
});

describe('ошибки не раскрывают внутренние данные и не зацикливаются', () => {
  // Своя схема для 500: ошибки сервера не должны проходить через неё.
  const with500 = { 200: Item, 500: Type.Object({ other: Type.String() }, closed) };

  const throwing = (error: unknown) => () => {
    throw error;
  };

  test.each([
    ['Error', new Error(SECRET)],
    ['строка', SECRET],
    ['объект', { password: SECRET }],
    ['null', null],
  ])('обработчик бросил %s', async (_name, error) => {
    await expectRejected(route(throwing(error), with500), 'ошибка при ответе');
  });

  test('статус из reply.code() не открывает текст ошибки', async () => {
    await expectRejected(
      route((_q, reply) => {
        reply.code(404);
        throw new Error(SECRET);
      }),
      SECRET,
    );
  });

  test('статус 5xx из ошибки сохраняется, текст нет', async () => {
    const { res } = await call(
      route(throwing(Object.assign(new Error(SECRET), { statusCode: 503 }))),
    );
    expect(res.statusCode).toBe(503);
    expect(res.json()).toStrictEqual({
      statusCode: 503,
      error: 'Service Unavailable',
      message: 'Service Unavailable',
    });
  });

  test('ClientError: текст и код доходят до клиента', async () => {
    const error = new ClientError(404, 'CANDLE_NOT_FOUND', 'Нет такой свечи');
    const { res, logs } = await call(route(throwing(error), with500));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toStrictEqual({
      statusCode: 404,
      code: 'CANDLE_NOT_FOUND',
      error: 'Not Found',
      message: 'Нет такой свечи',
    });
    expect(logs).toBe('');
  });

  test.each([
    ['со statusCode', { statusCode: 401 }],
    ['со status', { status: 401 }],
    ['с кодом проверки без её данных', { statusCode: 401, code: 'FST_ERR_VALIDATION' }],
    [
      'с кодом и контекстом проверки без списка ошибок',
      { statusCode: 401, code: 'FST_ERR_VALIDATION', validationContext: 'body' },
    ],
    ['с чужим кодом Fastify', { statusCode: 401, code: 'FST_ERR_CTP_INVALID_JSON_BODY' }],
    ['с заголовками', { statusCode: 401, headers: { 'x-internal': SECRET } }],
  ])('произвольная ошибка 4xx %s: ни текста, ни кода', async (_name, extra) => {
    const { res, logs } = await call(route(throwing(Object.assign(new Error(SECRET), extra))));
    expect(res.statusCode).toBe(401);
    expect(res.json()).toStrictEqual({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Unauthorized',
    });
    expect(res.body + JSON.stringify(res.headers)).not.toContain(SECRET);
    // Причина скрыта от клиента, но не потеряна.
    expect(logs).toBe('');
  });

  test('скрытая причина 4xx остаётся в логе уровня warn', async () => {
    const logs: string[] = [];
    const app = createApp({
      server: { logger: { level: 'warn', stream: { write: (line: string) => logs.push(line) } } },
    });
    route(throwing(Object.assign(new Error(SECRET), { statusCode: 401 })))(app);
    await app.inject('/x');
    await app.close();
    expect(logs.join('')).toContain(SECRET);
  });

  test.each([200, 399, 500, 404.5])('ClientError не принимает статус %s', (status) => {
    expect(() => new ClientError(status, 'X', 'y')).toThrow(RangeError);
  });

  const boom = () => {
    throw new Error(SECRET);
  };

  type AddHook = (app: App) => unknown;

  test.each<[string, AddHook, Handler]>([
    ['синхронный onSend приложения', (app) => app.addHook('onSend', boom), () => item],
    [
      'асинхронный onSend приложения',
      (app) => app.addHook('onSend', () => Promise.reject(new Error(SECRET))),
      () => item,
    ],
    // onError срабатывает только на ошибке, поэтому обработчик тоже падает.
    ['onError', (app) => app.addHook('onError', () => Promise.resolve().then(boom)), boom],
    [
      'preSerialization',
      (app) => app.addHook('preSerialization', () => Promise.resolve().then(boom)),
      () => item,
    ],
  ])('падающий хук: %s', async (_name, addHook, handler) => {
    await expectRejected((app) => {
      addHook(app);
      route(handler, with500)(app);
    }, SECRET);
  });

  test('падающий onSend маршрута и плагина', async () => {
    await expectRejected((app) => {
      app.register((child, _options, done) => {
        child.addHook('onSend', boom);
        child.get(
          '/x',
          { schema: { querystring: NoQuery(), response: with500 }, onSend: boom },
          () => item,
        );
        done();
      });
    }, 'ошибка в хуке onSend');
  });

  test('onSend плагина не действует на соседние маршруты', async () => {
    const { res } = await call((app) => {
      app.register((child, _options, done) => {
        child.addHook('onSend', boom);
        done();
      });
      route(() => item)(app);
    });
    expect(res.statusCode).toBe(200);
  });

  test('ошибки клиента остаются прежними', async () => {
    const { app } = await build((a) => {
      a.post(
        '/x',
        { schema: { querystring: NoQuery(), body: Item, response: with500 } },
        (request) => request.body,
      );
    });
    const post = (payload: string, type = 'application/json') =>
      app.inject({ method: 'POST', url: '/x', payload, headers: { 'content-type': type } });

    const invalid = await post('{}');
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ code: 'FST_ERR_VALIDATION', error: 'Bad Request' });
    expect(invalid.json<{ message: string }>().message).toContain('body');
    // Разрешённые ошибки Fastify сохраняют свой код.
    expect((await post('{')).json()).toMatchObject({ code: 'FST_ERR_CTP_INVALID_JSON_BODY' });
    expect((await post('')).json()).toMatchObject({ code: 'FST_ERR_CTP_EMPTY_JSON_BODY' });
    expect((await post('x', 'application/xml')).json()).toMatchObject({
      statusCode: 415,
      code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE',
    });
    expect((await post(`"${'a'.repeat(2_000_000)}"`)).json()).toMatchObject({
      statusCode: 413,
      code: 'FST_ERR_CTP_BODY_TOO_LARGE',
    });
    expect((await app.inject('/нет-такого')).statusCode).toBe(404);
    await app.close();
  });
});

describe('плагин не может обойти проверку из своего onRoute', () => {
  /** Плагин, меняющий настройки маршрута уже после проверки createApp(). */
  const lateOption =
    (change: object, handler: Handler = () => item, response: object = { 200: Item }) =>
    (app: App) => {
      app.register((child, _options, done) => {
        child.addHook('onRoute', (options) => {
          Object.assign(options, change);
        });
        route(handler, response)(child);
        done();
      });
    };

  test('дописанный onSend не может подменить тело', async () => {
    const onSend = [() => Promise.resolve(SECRET)];
    await expectRejected(lateOption({ onSend }), 'строка в обход');
  });

  test('дописанный onSend с ошибкой не открывает её текст', async () => {
    const onSend = [() => Promise.reject(new Error(SECRET))];
    const with500 = { 200: Item, 500: Type.Object({ other: Type.String() }, closed) };
    await expectRejected(lateOption({ onSend }, () => item, with500), 'ошибка в хуке onSend');
  });

  test('дописанный onSend, не трогающий тело, работает', async () => {
    const onSend = [(_q: unknown, reply: FastifyReply) => Promise.resolve(void reply.header('x-late', '1'))];
    const { res } = await call(lateOption({ onSend }));
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-late']).toBe('1');
  });

  test.each([
    ['attachValidation', { attachValidation: true }],
    ['errorHandler', { errorHandler: () => '' }],
    ['serializerCompiler', { serializerCompiler: () => () => '' }],
  ])('добавленный %s отклоняет запуск', async (name, change) => {
    await expect(build(lateOption(change))).rejects.toThrow(name);
  });
});

describe('валидаторы компилируются при запуске', () => {
  test('запросы ничего не компилируют', async () => {
    const compile = vi.mocked(Compile);
    compile.mockClear();
    const { app } = await build(route(() => item, { 200: Item, 404: NoBody() }));
    // GET и копия HEAD: по две response-схемы и querystring.
    const atStartup = compile.mock.calls.length;
    expect(atStartup).toBeGreaterThanOrEqual(6);
    for (let i = 0; i < 5; i += 1) await app.inject('/x');
    await app.inject('/x?bad=1');
    expect(compile.mock.calls.length).toBe(atStartup);
    await app.close();
  });

  test.each([
    ['объект без additionalProperties', Type.Object({}), 'не задан additionalProperties'],
    ['вложенный объект', Type.Array(Type.Object({})), 'не задан additionalProperties'],
    ['целое без границ', Type.Integer(), 'безопасном диапазоне'],
  ])('схема ответа проверяется при запуске: %s', async (_name, schema, message) => {
    await expect(build(route(() => 1, { 200: schema }))).rejects.toThrow(message);
  });
});

describe('проверку ответов нельзя подменить', () => {
  const compiler = () => () => '';

  test.each([
    ['setSerializerCompiler', (app: App) => app.setSerializerCompiler(compiler)],
    ['setReplySerializer', (app: App) => app.setReplySerializer(() => '')],
    ['setErrorHandler', (app: App) => app.setErrorHandler(() => '')],
  ])('%s()', async (name, replace) => {
    await expect(
      build((app) => {
        app.register((child, _options, done) => {
          replace(child);
          done();
        });
      }),
    ).rejects.toThrow(`${name}() запрещён`);
  });

  test.each([
    ['serializerCompiler', { serializerCompiler: compiler }],
    ['errorHandler', { errorHandler: () => '' }],
  ])('свой %s на маршруте', async (name, option) => {
    const schema = { querystring: NoQuery(), response: { 200: Item } };
    await expect(build((app) => app.get('/x', { schema, ...option }, () => item))).rejects.toThrow(
      `свой ${name} запрещён`,
    );
  });

  test('пометка serviceRoute больше не освобождает от проверки', async () => {
    await expect(
      build((app) => app.get('/x', { config: { serviceRoute: 'x' } } as object, () => 'текст')),
    ).rejects.toThrow('нет схемы');
  });
});
