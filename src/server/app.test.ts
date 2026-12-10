// Регрессионные тесты требований к прикладным маршрутам.
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { HTTPMethods } from 'fastify';
import { Type } from 'typebox';
import { describe, expect, test } from 'vitest';
import { NoBody, NoQuery, SafeInteger } from '../shared/schema.ts';
import { createApp, registerDocsUi } from './app.ts';
import { pathParams } from './route-rules.ts';

type App = ReturnType<typeof createApp>;

async function start(register: (app: App) => void) {
  const app = createApp();
  register(app);
  await app.ready();
  return app;
}

const closed = { additionalProperties: false };
const params = (...names: string[]) =>
  Type.Object(Object.fromEntries(names.map((name) => [name, Type.String()])), closed);
const response = { 200: Type.Object({}, closed) };
const base = { querystring: NoQuery(), response };
const handler = () => ({});
const permissive = () => () => true;

describe('querystring обязателен', () => {
  test('маршрут без схем не даёт запуститься', async () => {
    await expect(start((app) => app.get('/a', handler))).rejects.toThrow(
      'Маршрут GET /a: нет схемы querystring, response (2xx)',
    );
  });

  test('с NoQuery запускается, а любой параметр даёт 400', async () => {
    const app = await start((a) => a.get('/a', { schema: base }, handler));
    expect((await app.inject('/a')).statusCode).toBe(200);
    expect((await app.inject('/a?x=1')).statusCode).toBe(400);
    await app.close();
  });
});

describe('body обязателен для методов с телом', () => {
  const methods: HTTPMethods[] = ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

  test.each(methods)('%s без body не запускается', async (method) => {
    await expect(
      start((app) => app.route({ method, url: '/a', schema: base, handler })),
    ).rejects.toThrow('нет схемы body');
  });

  test.each(methods)('%s с NoBody: без тела 200, с телом 400', async (method) => {
    const schema = { ...base, body: NoBody() };
    const app = await start((a) => a.route({ method, url: '/a', schema, handler }));
    const send = (payload?: object) =>
      app.inject({ method: method as 'POST', url: '/a', ...(payload ? { payload } : {}) });
    expect((await send()).statusCode).toBe(200);
    expect((await send({})).statusCode).toBe(400);
    expect((await send({ x: 1 })).statusCode).toBe(400);
    await app.close();
  });

  test('список методов проверяется по самому строгому', async () => {
    await expect(
      start((app) => app.route({ method: ['GET', 'POST'], url: '/a', schema: base, handler })),
    ).rejects.toThrow('нет схемы body');
  });
});

describe('params обязателен для каждого параметра пути', () => {
  const route = (url: string, names?: string[]) => (app: App) => {
    const schema = { ...base, ...(names ? { params: params(...names) } : {}) };
    app.get(url, { schema }, handler);
  };

  test.each([
    ['/a/:id', undefined, 'params.id'],
    ['/a/:id/:name', ['id'], 'params.name'],
    ['/a/*', undefined, 'params.*'],
  ])('%s без описания не запускается', async (url, names, problem) => {
    await expect(start(route(url, names))).rejects.toThrow(problem);
  });

  test.each([
    ['/a/:id', ['id']],
    ['/a/:file.:ext', ['file', 'ext']],
    ['/a/:from(^\\d+)-:to(^(x|y)$)', ['from', 'to']],
    ['/a/:id?', ['id']],
    ['/a/*', ['*']],
    ['/a/b::c', []],
  ])('%s с описанием запускается', async (url, names) => {
    expect(pathParams(url)).toEqual(names);
    const app = await start(route(url, names.length ? names : undefined));
    await app.close();
  });

  test('параметр из префикса плагина тоже обязателен', async () => {
    const app = createApp();
    app.register(
      (child, _options, done) => {
        child.get('/list', { schema: base }, handler);
        done();
      },
      { prefix: '/users/:userId' },
    );
    await expect(app.ready()).rejects.toThrow('params.userId');
  });
});

describe('response обязателен для публичного API', () => {
  const withResponse = (value?: object) => (app: App) => {
    const schema = { querystring: NoQuery(), ...(value ? { response: value } : {}) };
    app.get('/a', { schema }, handler);
  };

  test.each([
    ['схемы нет', undefined],
    ['пустой объект', {}],
    ['только ошибки', { 400: Type.Object({}, closed), '5xx': Type.Object({}, closed) }],
  ])('запуск отклоняется: %s', async (_name, value) => {
    await expect(start(withResponse(value))).rejects.toThrow('нет схемы response (2xx)');
  });

  test.each([
    ['200', Type.Object({}, closed)],
    ['201', Type.Object({}, closed)],
    ['204', NoBody()],
    ['2xx', Type.Object({}, closed)],
    ['default', Type.Object({}, closed)],
  ])('статус %s достаточен', async (status, schema) => {
    const app = await start(withResponse({ [status]: schema }));
    await app.close();
  });
});

describe('проверку значений нельзя отключить', () => {
  test('attachValidation: true', async () => {
    await expect(
      start((app) => app.get('/a', { schema: base, attachValidation: true }, handler)),
    ).rejects.toThrow('attachValidation: true запрещён');
  });

  test('validatorCompiler на маршруте', async () => {
    await expect(
      start((app) => app.get('/a', { schema: base, validatorCompiler: permissive }, handler)),
    ).rejects.toThrow('свой validatorCompiler запрещён');
  });

  test('setValidatorCompiler на корневом сервере', async () => {
    await expect(start((app) => app.setValidatorCompiler(permissive))).rejects.toThrow(
      'setValidatorCompiler() запрещён',
    );
  });

  test.each(['до маршрута', 'после маршрута'])(
    'setValidatorCompiler в плагине %s, валидатор не подменяется',
    async (order) => {
      let used = false;
      const compiler = () => {
        used = true;
        return () => true;
      };
      const app = createApp();
      app.register((child, _options, done) => {
        if (order === 'до маршрута') child.setValidatorCompiler(compiler);
        child.get('/a', { schema: base }, handler);
        if (order === 'после маршрута') child.setValidatorCompiler(compiler);
        done();
      });
      await expect(app.ready()).rejects.toThrow('setValidatorCompiler() запрещён');
      expect(used).toBe(false);
    },
  );

  test('setSchemaController во вложенном плагине', async () => {
    const app = createApp();
    app.register((child, _options, done) => {
      child.register((grandchild, _o, next) => {
        grandchild.setSchemaController({});
        next();
      });
      done();
    });
    await expect(app.ready()).rejects.toThrow('setSchemaController() запрещён');
  });

  test('setNotFoundHandler: свой обработчик 404 ушёл бы мимо проверки', async () => {
    await expect(start((app) => app.setNotFoundHandler(handler))).rejects.toThrow(
      'setNotFoundHandler() запрещён',
    );
  });
});

describe('служебные маршруты не обходят проверку прикладного API', () => {
  const withDocs = async (register: (app: App) => void = () => {}) => {
    const app = createApp();
    await app.register(swagger);
    await registerDocsUi(app);
    register(app);
    await app.ready();
    return app;
  };

  test('Swagger UI через registerDocsUi() запускается и отвечает', async () => {
    const app = await withDocs();
    expect((await app.inject('/docs/json')).statusCode).toBe(200);
    expect((await app.inject('/docs/')).statusCode).toBe(200);
    await app.close();
  });

  test('напрямую, без registerDocsUi(), Swagger UI не освобождён', async () => {
    const app = createApp();
    await app.register(swagger);
    await app.register(swaggerUi, { routePrefix: '/docs' });
    await expect(app.ready()).rejects.toThrow('нет схемы');
  });

  test.each(['/docs/secret', '/docs-api', '/health'])(
    'свой маршрут %s после registerDocsUi() остаётся прикладным',
    async (url) => {
      await expect(withDocs((app) => app.get(url, handler))).rejects.toThrow(`GET ${url}`);
    },
  );

  test.each([
    ['serviceRoute в config', { config: { serviceRoute: 'проверка' } }],
    ['hide в схеме', { schema: { hide: true } }],
    ['appRoute: false', { config: { appRoute: false } }],
  ])('пометка на маршруте не освобождает: %s', async (_name, options) => {
    await expect(start((app) => app.get('/a', options as object, handler))).rejects.toThrow(
      'нет схемы',
    );
  });

  test('чужой onRoute не снимает пометку прикладного маршрута', async () => {
    const app = createApp({ server: { logger: false } });
    app.register((child, _options, done) => {
      child.addHook('onRoute', (options) => {
        options.config = { ...options.config, appRoute: false };
      });
      child.get('/a', { schema: base }, (_request, reply) => reply.hijack());
      done();
    });
    await app.ready();
    expect((await app.inject('/a')).statusCode).toBe(500);
    await app.close();
  });
});

describe('нарушения внутри плагинов отклоняют запуск', () => {
  const inPlugin = (schema: object) => {
    const app = createApp();
    app.register((child, _options, done) => {
      child.get('/a', { schema }, handler);
      child.get('/b', { schema }, handler);
      done();
    });
    return app;
  };

  test('отсутствующие схемы: перечислены все маршруты', async () => {
    await expect(inPlugin({}).ready()).rejects.toThrow(/GET \/a[\s\S]*GET \/b/);
  });

  test('нарушение правил схемы', async () => {
    await expect(inPlugin({ ...base, querystring: Type.Object({}) }).ready()).rejects.toThrow(
      'не задан additionalProperties',
    );
  });

  test('listen тоже отклоняется, порт не открывается', async () => {
    const app = inPlugin({});
    await expect(app.listen({ host: '127.0.0.1', port: 0 })).rejects.toThrow('нет схемы');
    expect(app.server.listening).toBe(false);
  });
});

describe('createApp подключает правила проверки', () => {
  test('body не преобразуется', async () => {
    const body = Type.Object({ n: SafeInteger() }, closed);
    const app = await start((a) => a.post('/a', { schema: { ...base, body } }, handler));
    const res = await app.inject({ method: 'POST', url: '/a', payload: { n: '1' } });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  test('правила схем действуют', async () => {
    const schema = { ...base, querystring: Type.Object({}) };
    await expect(start((a) => a.get('/a', { schema }, handler))).rejects.toThrow(
      'не задан additionalProperties',
    );
  });
});
