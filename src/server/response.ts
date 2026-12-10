// Строгая проверка ответов и ответы об ошибках, см. docs/architecture.md.
//
// Данные проверяются в сериализаторе: это последний шаг перед превращением в байты.
// Строки, Buffer, потоки и пустой ответ сериализатор не получает, поэтому последний
// хук onSend пропускает только то, что выпустил этот модуль.
import { STATUS_CODES, type ServerResponse } from 'node:http';
import type {
  FastifyReply,
  FastifyRequest,
  FastifySerializerCompiler,
  onRequestHookHandler,
  onSendHookHandler,
  RouteOptions,
} from 'fastify';
import type { TSchema } from 'typebox';
import { Compile } from 'typebox/compile';
import { isExposable } from './errors.ts';
import { findNonJson } from './plain-json.ts';
import { assertSchemaRules } from './schema-rules.ts';

const JSON_TYPE = 'application/json; charset=utf-8';
// У этих статусов тела не бывает: Fastify отбросил бы его молча.
const NO_BODY_STATUS = /^(1\d\d|204|205|304)$/;
const MAX_ISSUES = 10;

const errorBody = (statusCode: number, message: string, code?: string) =>
  Buffer.from(
    JSON.stringify({ statusCode, code, error: STATUS_CODES[statusCode], message }),
  );

/** Тела, которые можно отправить: проверенные (с ключом статуса) и собранные здесь. */
const validated = new WeakMap<object, string>();
const trusted = new WeakSet<object>();

export class ResponseValidationError extends Error {
  readonly status: string;
  readonly issues: string[];

  constructor(route: string, status: string, issues: string[]) {
    super(`Ответ ${route} не соответствует схеме статуса ${status}`);
    this.name = 'ResponseValidationError';
    this.status = status;
    this.issues = issues;
  }
}

/** Компилируется при запуске: один раз на маршрут и статус. */
export const serializerCompiler: FastifySerializerCompiler<TSchema> = (route) => {
  assertSchemaRules('response', route.schema);
  const validator = Compile(route.schema);
  const status = String(route.httpStatus).toLowerCase();
  const name = `${route.method} ${route.url}`;

  const serialize = (data: unknown): Buffer => {
    const problem = findNonJson(data);
    if (problem !== undefined) throw new ResponseValidationError(name, status, [problem]);
    if (!validator.Check(data)) {
      // Только места и причины: сами значения в лог не пишутся.
      const issues = validator
        .Errors(data)
        .slice(0, MAX_ISSUES)
        .map((error) => `${error.instancePath || '/'}: ${error.message}`);
      throw new ResponseValidationError(name, status, issues);
    }
    const body = Buffer.from(JSON.stringify(data));
    validated.set(body, status);
    return body;
  };
  // Тип Fastify обещает строку, но принимает и Buffer: он нужен, чтобы узнать тело в onSend.
  return serialize as unknown as (data: unknown) => string;
};

/** Фиксированный ответ 5xx: без заголовков обработчика и без подробностей. */
function internalError(reply: FastifyReply, status = 500): Buffer {
  for (const header of Object.keys(reply.getHeaders())) reply.removeHeader(header);
  reply.code(status).header('content-type', JSON_TYPE);
  const body = errorBody(status, STATUS_CODES[status] ?? 'Internal Server Error');
  trusted.add(body);
  return body;
}

/** Статус из самой ошибки. reply.statusCode не используется: его мог выставить обработчик. */
function statusOf(error: unknown): number {
  if (error instanceof ResponseValidationError) return 500;
  const source = (error ?? {}) as { statusCode?: unknown; status?: unknown; serialization?: unknown };
  if (source.serialization !== undefined) return 500;
  const status = Number(source.statusCode ?? source.status);
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
}

export function errorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  try {
    const status = statusOf(error);
    if (status >= 500) {
      request.log.error({ err: error, route: request.routeOptions.url }, 'ошибка при ответе');
      reply.send(internalError(reply, status));
      return;
    }
    // Свой текст и код получают только разрешённые ошибки, остальным — стандартный.
    const exposable = isExposable(error);
    // Скрытая от клиента причина должна остаться в логе, поэтому уровень выше.
    request.log[exposable ? 'info' : 'warn']({ err: error }, 'ошибка запроса');
    const body = exposable
      ? errorBody(status, error.message, error.code)
      : errorBody(status, STATUS_CODES[status] ?? 'Bad Request');
    trusted.add(body);
    reply.code(status).header('content-type', JSON_TYPE).send(body);
  } catch (failure) {
    request.log.error({ err: failure }, 'не удалось сформировать ответ об ошибке');
    reply.send(internalError(reply));
  }
}

/** Ключ response-схемы для статуса: точный, затем 2xx, затем default (как в Fastify). */
function responseEntry(response: object, status: number) {
  const entries = new Map(
    Object.entries(response).map(([key, value]) => [key.toLowerCase(), value as { type?: unknown }]),
  );
  const code = String(status);
  const key = [code, `${code.charAt(0)}xx`, 'default'].find((candidate) => entries.has(candidate));
  return key === undefined ? undefined : { key, isNoBody: entries.get(key)?.type === 'null' };
}

const ignore = () => {};

/** Освобождает поток, который не будет отправлен. */
function discard(payload: unknown): void {
  if (typeof payload !== 'object' || payload === null) return;
  const source = payload as {
    pipe?: unknown;
    on?: (event: string, listener: () => void) => void;
    destroy?: () => void;
    cancel?: () => Promise<void>;
    body?: { cancel?: () => Promise<void> } | null;
  };
  if (typeof source.pipe === 'function') {
    source.on?.('error', ignore);
    source.destroy?.();
  } else if (typeof source.cancel === 'function') {
    source.cancel().catch(ignore);
  } else {
    source.body?.cancel?.().catch(ignore);
  }
}

function describe(payload: unknown): string {
  if (payload === undefined || payload === null) return 'пустое тело';
  if (typeof payload === 'string') return 'строка в обход проверки';
  if (Buffer.isBuffer(payload)) return 'Buffer в обход проверки';
  return 'поток или другой объект в обход проверки';
}

/** Последний onSend прикладного маршрута: пропускает только выпущенное этим модулем. */
const responseGuard: onSendHookHandler = function guard(request, reply, payload, done) {
  // Дальше Fastify сам пишет ответ в reply.raw: с этого места запись разрешена.
  const send = (body: unknown) => {
    writable.add(reply.raw);
    done(null, body);
  };
  if (typeof payload === 'object' && payload !== null && trusted.has(payload)) {
    send(payload);
    return;
  }
  const response = request.routeOptions.schema?.response as object | undefined;
  const entry = responseEntry(response ?? {}, reply.statusCode);
  const allowedForStatus = !NO_BODY_STATUS.test(String(reply.statusCode)) || entry?.isNoBody;
  const isEmpty = payload === undefined || payload === null;
  const passes = isEmpty
    ? entry?.isNoBody === true
    : Buffer.isBuffer(payload) && entry !== undefined && validated.get(payload) === entry.key;
  if (passes && allowedForStatus) {
    send(payload);
    return;
  }

  const reason =
    entry === undefined
      ? 'для статуса нет response-схемы'
      : !allowedForStatus
        ? 'у статуса не бывает тела, а схема не NoBody()'
        : describe(payload);
  request.log.error(
    { route: request.routeOptions.url, status: reply.statusCode, reason },
    'ответ не прошёл проверку',
  );
  discard(payload);
  send(internalError(reply));
};

type OnSend = (
  this: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
  done: (error?: unknown, value?: unknown) => void,
) => unknown;

/** Уже обёрнутые хуки и сама проверка: повторно не оборачиваются. */
const sealed = new WeakSet<object>([responseGuard]);

/**
 * Обёртка чужого onSend. Ошибка в нём не должна попасть в Fastify: на пути повторной
 * ошибки Fastify пишет error.message в тело ответа мимо всех хуков.
 */
export function safeOnSend(hook: OnSend): onSendHookHandler {
  const wrapped: onSendHookHandler = function wrapped(request, reply, payload, done) {
    let finished = false;
    const finish = (error?: unknown, value?: unknown) => {
      if (finished) return;
      finished = true;
      if (error === undefined || error === null) {
        done(null, value);
        return;
      }
      request.log.error({ err: error, route: request.routeOptions.url }, 'ошибка в хуке onSend');
      discard(payload);
      done(null, internalError(reply));
    };
    const fail = (error: unknown) => finish(error ?? new Error('хук onSend отклонён без причины'));

    try {
      const result = hook.call(this, request, reply, payload, finish);
      if (typeof (result as PromiseLike<unknown> | undefined)?.then === 'function') {
        (result as PromiseLike<unknown>).then((value) => finish(null, value), fail);
      }
    } catch (error) {
      fail(error);
    }
  };
  sealed.add(wrapped);
  return wrapped;
}

/**
 * Оборачивает все onSend маршрута и ставит проверку последней. Вызывается повторно:
 * чужой хук onRoute мог дописать свой onSend после проверки.
 */
export function sealOnSend(route: RouteOptions): void {
  const hooks = [route.onSend ?? []]
    .flat()
    .map((hook) => (sealed.has(hook) ? hook : safeOnSend(hook as never)) as onSendHookHandler);

  if (route.config?.appRoute) {
    const isHead = [route.method].flat().includes('HEAD');
    const present = hooks.indexOf(responseGuard);
    if (!isHead) {
      if (present >= 0) hooks.splice(present, 1);
      hooks.push(responseGuard);
    } else if (present < 0) {
      // У HEAD последним стоит хук Fastify, убирающий тело: проверка нужна перед ним.
      hooks.splice(Math.max(hooks.length - 1, 0), 0, responseGuard);
    }
  }
  route.onSend = hooks;
}

/** Ответы, для которых контроль пройден и Fastify может писать в сокет. */
const writable = new WeakSet<ServerResponse>();

/** Прямая запись через reply.raw до контроля бросает ошибку. */
function lockRaw(raw: ServerResponse): void {
  const target = raw as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of ['writeHead', 'write', 'end']) {
    const original = target[method];
    target[method] = function locked(this: ServerResponse, ...args: unknown[]) {
      if (!writable.has(raw)) {
        throw new Error(`reply.raw.${method}() запрещён на прикладном маршруте`);
      }
      return original.apply(this, args);
    };
  }
}

/** На прикладном маршруте закрывает способы отправить ответ мимо проверки. */
export const lockReply: onRequestHookHandler = (request, reply, done) => {
  if (request.routeOptions.config.appRoute) {
    for (const method of ['serializer', 'trailer', 'hijack', 'callNotFound'] as const) {
      reply[method] = () => {
        throw new Error(`reply.${method}() запрещён на прикладном маршруте`);
      };
    }
    lockRaw(reply.raw);
  }
  done();
};
