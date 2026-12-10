// Общие типы для backend и frontend, см. docs/architecture.md.
import { Type } from 'typebox';
import { Value } from 'typebox/value';

/** Целое число в диапазоне, где JavaScript не теряет точность. */
export const SafeInteger = (options: Parameters<typeof Type.Integer>[0] = {}) =>
  Type.Integer({
    minimum: Number.MIN_SAFE_INTEGER,
    maximum: Number.MAX_SAFE_INTEGER,
    ...options,
  });

/** Маршрут не принимает query-параметры: любой параметр даёт 400. */
export const NoQuery = () => Type.Object({}, { additionalProperties: false });

/** Маршрут не принимает тело: всё, кроме отсутствия тела и null, даёт 400. */
export const NoBody = () => Type.Null();

export const DECIMAL_MAX_LENGTH = 64;

// Только цифры, знак и точка: экспонента, NaN и Infinity не проходят.
const DECIMAL = '^-?(0|[1-9]\\d*)(\\.\\d+)?$';
const UNSIGNED_DECIMAL = '^(0|[1-9]\\d*)(\\.\\d+)?$';

/** Денежное значение: строка, чтобы не терять знаки. */
export const DecimalString = () =>
  Type.String({ pattern: DECIMAL, maxLength: DECIMAL_MAX_LENGTH });

/** Объём: то же без знака минус. */
export const UnsignedDecimalString = () =>
  Type.String({ pattern: UNSIGNED_DECIMAL, maxLength: DECIMAL_MAX_LENGTH });

/** Только для визуализации: результат может быть округлён, в расчёты и обратно не передавать. */
export function decimalToNumber(value: string): number {
  if (!Value.Check(DecimalString(), value)) {
    throw new RangeError(`Не десятичная строка: ${String(value).slice(0, 40)}`);
  }
  return Number(value);
}
