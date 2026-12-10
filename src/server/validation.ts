// Правила проверки входных данных, см. docs/architecture.md.
//   body                       — TypeBoxValidatorCompiler: без преобразований.
//   querystring/params/headers — строки преобразуются только без потери значения.
import { TypeBoxValidatorCompiler } from '@fastify/type-provider-typebox';
import type { FastifySchemaCompiler } from 'fastify';
import { Type, type TSchema } from 'typebox';
import { Compile } from 'typebox/compile';
import { Value } from 'typebox/value';
import { assertSchemaRules, type SchemaNode } from './schema-rules.ts';

const DECIMAL = /^-?(0|[1-9]\d*)(\.\d+)?$/;

/** Одна запись для одного числа: "0.000100" и "1e-4" дают одинаковый результат. */
function normalize(text: string): string {
  const [mantissa = '', exponent = '0'] = text.split('e');
  const [whole = '', fraction = ''] = mantissa.replace('-', '').split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  const significant = digits.replace(/(?<!0)0+$/, '');
  if (significant === '') return '0';
  const power = Number(exponent) - fraction.length + digits.length - significant.length;
  return `${mantissa.startsWith('-') ? '-' : ''}${significant}e${power}`;
}

/** Число, только если оно в точности равно записанному в строке. */
function parseNumber(text: string): number | undefined {
  if (!DECIMAL.test(text)) return undefined;
  const value = Number(text);
  return Number.isFinite(value) && normalize(String(value)) === normalize(text) ? value : undefined;
}

function expectsInteger(schema: TSchema): boolean {
  return Type.IsInteger(schema) || (Type.IsUnion(schema) && schema.anyOf.some(expectsInteger));
}

/** Возвращает исходное значение, если преобразовать его без потери нельзя: тогда проверка даст 400. */
function convert(schema: TSchema, raw: unknown): unknown {
  // Один элемент в querystring приходит строкой, а не массивом.
  if (Type.IsArray(schema)) {
    const items: unknown[] = Array.isArray(raw) ? raw : [raw];
    return items.map((item) => convert(schema.items, item));
  }
  if (typeof raw !== 'string') return raw;
  // Аннотация boolean нужна: иначе Value.Check сужает тип raw до never.
  const fitsAsIs: boolean = Value.Check(schema, raw);
  if (fitsAsIs) return raw;

  // "5.0" для целого числа — дробная запись, а не целое.
  const number = raw.includes('.') && expectsInteger(schema) ? undefined : parseNumber(raw);
  const boolean = raw === 'true' ? true : raw === 'false' ? false : undefined;
  for (const candidate of [number, boolean]) {
    if (candidate !== undefined && Value.Check(schema, candidate)) return candidate;
  }
  return raw;
}

/** Схема значения по ключу: объявленное свойство, шаблон имени или схема остальных ключей. */
function schemaFor(object: SchemaNode, key: string): SchemaNode | undefined {
  // hasOwn: ключ вроде "constructor" не должен находить свойство прототипа.
  if (object.properties && Object.hasOwn(object.properties, key)) return object.properties[key];
  const matched = Object.entries(object.patternProperties ?? {}).find(([pattern]) =>
    new RegExp(pattern, 'u').test(key),
  );
  if (matched) return matched[1];
  return typeof object.additionalProperties === 'object' ? object.additionalProperties : undefined;
}

function convertProperties(schema: TSchema, input: unknown): unknown {
  if (typeof input !== 'object' || input === null) return input;
  return Object.fromEntries(
    Object.entries(input).map(([key, raw]) => {
      const child = schemaFor(schema, key);
      return [key, child ? convert(child, raw) : raw];
    }),
  );
}

export const validatorCompiler: FastifySchemaCompiler<TSchema> = (route) => {
  // Вызывается при запуске: нарушение правил не даёт серверу подняться.
  assertSchemaRules(route.httpPart ?? 'body', route.schema);
  if (route.httpPart === 'body') return TypeBoxValidatorCompiler(route);

  const compiled = Compile(route.schema);
  return (input: unknown) => {
    const value = convertProperties(route.schema, input);
    return compiled.Check(value) ? { value } : { error: compiled.Errors(value) };
  };
};
