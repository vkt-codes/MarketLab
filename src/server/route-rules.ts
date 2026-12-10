// Требования к прикладному маршруту, см. docs/architecture.md.
import type { RouteOptions } from 'fastify';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Выставляется createApp(), вручную не задаётся. */
    appRoute?: boolean;
  }
}

// Для этих методов Fastify тело не разбирает.
const BODYLESS = new Set(['GET', 'HEAD', 'TRACE']);

/** Имена параметров пути; "*" — хвост, "::" — обычное двоеточие. */
export function pathParams(url: string): string[] {
  let path = url.replaceAll('::', '');
  // Убираются регулярные выражения параметров, в том числе вложенные скобки.
  let previous;
  do {
    previous = path;
    path = path.replace(/\([^()]*\)/g, '');
  } while (path !== previous);

  const names = [...path.matchAll(/:([^/\-.?:]+)/g)].map((match) => match[1]);
  return path.includes('*') ? [...names, '*'] : names;
}

// У этих статусов тела не бывает.
const NO_BODY_STATUS = /^(1\d\d|204|205|304)$/;

// Ответ без явного статуса успеха не считается описанным.
const SUCCESS = /^(2\d\d|2xx|default)$/i;

/** Описание нарушения или undefined, если маршрут соответствует требованиям. */
export function findRouteProblem(route: RouteOptions): string | undefined {
  const methods = [route.method].flat().map((method) => method.toUpperCase());
  const schema = route.schema ?? {};
  const missing: string[] = [];

  const query = schema.querystring ?? (schema as { query?: unknown }).query;
  if (query === undefined) missing.push('querystring');

  if (schema.body === undefined && methods.some((method) => !BODYLESS.has(method))) {
    missing.push('body');
  }

  const declared = (schema.params as { properties?: object } | undefined)?.properties ?? {};
  for (const name of pathParams(route.url)) {
    if (!Object.hasOwn(declared, name)) missing.push(`params.${name}`);
  }

  const response = Object.keys((schema.response as object | undefined) ?? {});
  if (!response.some((status) => SUCCESS.test(status))) missing.push('response (2xx)');

  const problems: string[] = [];
  for (const [status, entry] of Object.entries((schema.response as object | undefined) ?? {})) {
    if (NO_BODY_STATUS.test(status) && (entry as { type?: unknown }).type !== 'null') {
      problems.push(`у статуса ${status} нет тела, схема должна быть NoBody()`);
    }
  }
  if (missing.length > 0) {
    problems.push(`нет схемы ${missing.join(', ')} (пустой вход описывается NoQuery() и NoBody())`);
  }
  // Каждый из этих параметров отключает или подменяет проверку на маршруте.
  if (route.attachValidation) problems.push('attachValidation: true запрещён');
  for (const option of ['validatorCompiler', 'serializerCompiler', 'errorHandler'] as const) {
    if (route[option]) problems.push(`свой ${option} запрещён`);
  }

  if (problems.length === 0) return undefined;
  return `Маршрут ${methods.join(',')} ${route.url}: ${problems.join('; ')}`;
}
