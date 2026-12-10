// Единственная точка создания HTTP-сервера, см. docs/architecture.md.
import swaggerUi from '@fastify/swagger-ui';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import Fastify, { type FastifyServerOptions, type RouteOptions } from 'fastify';
import {
  errorHandler,
  lockReply,
  safeOnSend,
  sealOnSend,
  serializerCompiler,
} from './response.ts';
import { findRouteProblem } from './route-rules.ts';
import { validatorCompiler } from './validation.ts';

export interface AppOptions {
  server?: FastifyServerOptions;
}

// Приватная пометка: прикладной код не может объявить свой маршрут служебным.
const SERVICE = Symbol('marketlab.service');

/**
 * Единственные служебные маршруты: Swagger UI на /docs. Они освобождены от схем и
 * контроля ответа. Подключать после @fastify/swagger.
 */
export async function registerDocsUi(app: Pick<ReturnType<typeof createApp>, 'register'>) {
  await app.register(async (scope) => {
    // Дочерние контексты плагина наследуют пометку, соседние — нет.
    Object.defineProperty(scope, SERVICE, { value: true });
    await scope.register(swaggerUi, { routePrefix: '/docs' });
  });
}

export function createApp({ server }: AppOptions = {}) {
  // Без лога причина отказа в ответе нигде не останется, поэтому он включён по умолчанию.
  const app = Fastify({ logger: { level: 'warn' }, ...server })
    .setValidatorCompiler(validatorCompiler)
    .setSerializerCompiler(serializerCompiler)
    .withTypeProvider<TypeBoxTypeProvider>();
  app.setErrorHandler(errorHandler);
  app.addHook('onRequest', lockReply);

  // Хуки ставятся до любых маршрутов, поэтому действуют на все, включая плагины.
  // Исключение из onRoute внутри плагина не доходит до ready(), поэтому нарушения
  // проверяются в onReady: там же видны итоговые настройки, с учётом чужих onRoute.
  const problems: string[] = [];
  const routes: RouteOptions[] = [];
  const applicationRoutes = new WeakSet<RouteOptions>();
  app.addHook('onRoute', function (this: unknown, route) {
    const isService = (this as { [SERVICE]?: boolean })[SERVICE] === true;
    route.config = { ...route.config, appRoute: !isService };
    if (!isService) {
      applicationRoutes.add(route);
      routes.push(route);
    }
    sealOnSend(route);
  });
  app.addHook('onReady', (done) => {
    const found = routes.map(findRouteProblem).filter((problem) => problem !== undefined);
    const all = [...problems, ...found];
    done(all.length > 0 ? new Error(all.join('\n')) : undefined);
  });

  // Валидатор плагина действует даже на маршруты, объявленные раньше вызова, поэтому
  // в onRoute его не увидеть: перехватывается сам вызов. Дочерние контексты наследуют.
  for (const method of [
    'setValidatorCompiler',
    'setSerializerCompiler',
    'setReplySerializer',
    'setSchemaController',
    'setErrorHandler',
    'setNotFoundHandler',
  ] as const) {
    Object.defineProperty(app, method, {
      value(this: unknown) {
        problems.push(`${method}() запрещён: проверку и ошибки задаёт только createApp()`);
        return this;
      },
    });
  }

  // Чужие onSend оборачиваются (см. safeOnSend), а после чужого onRoute маршрут
  // запечатывается заново. Дочерние контексты наследуют.
  // Без bind: this должен остаться тем контекстом, где вызван addHook.
  const addHook = Reflect.get(app, 'addHook') as (this: unknown, ...args: unknown[]) => unknown;
  Object.defineProperty(app, 'addHook', {
    value(this: unknown, name: string, hook: (...args: unknown[]) => unknown) {
      if (name === 'onSend') return addHook.call(this, name, safeOnSend(hook as never));
      if (name !== 'onRoute') return addHook.call(this, name, hook);
      return addHook.call(this, name, function (this: unknown, route: RouteOptions) {
        hook.call(this, route);
        // Чужой хук не может снять с маршрута пометку прикладного.
        if (applicationRoutes.has(route)) route.config = { ...route.config, appRoute: true };
        sealOnSend(route);
      });
    },
  });

  app.addHook('onReady', (done) => {
    done(problems.length > 0 ? new Error(problems.join('\n')) : undefined);
  });

  return app;
}
