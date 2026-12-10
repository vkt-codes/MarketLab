// Регрессионные тесты: деньги и объёмы строками, безопасные целые.
import Fastify from 'fastify';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { describe, expect, test } from 'vitest';
import { validatorCompiler } from '../server/validation.ts';
import {
  DECIMAL_MAX_LENGTH,
  DecimalString,
  SafeInteger,
  UnsignedDecimalString,
  decimalToNumber,
} from './schema.ts';

const Trade = Type.Object(
  { price: DecimalString(), volume: UnsignedDecimalString() },
  { additionalProperties: false },
);

async function post(payload: string) {
  const app = Fastify().setValidatorCompiler(validatorCompiler);
  app.post('/trade', { schema: { body: Trade, response: { 200: Trade } } }, (r) => r.body);
  const res = await app.inject({
    method: 'POST',
    url: '/trade',
    payload,
    headers: { 'content-type': 'application/json' },
  });
  await app.close();
  return res;
}

describe('деньги и объёмы передаются строками', () => {
  test.each([
    { price: '0.123456789012345678', volume: '90071992547409931234' },
    { price: '-37.63', volume: '0' },
    { price: '100.00', volume: '0.00000001' },
  ])('строка доходит без изменений: %o', async (trade) => {
    const res = await post(JSON.stringify(trade));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toStrictEqual(trade);
  });

  test.each([
    ['число вместо строки', { price: 1.5, volume: '1' }],
    ['пустая строка', { price: '', volume: '1' }],
    ['запятая', { price: '1,5', volume: '1' }],
    ['экспонента', { price: '1e5', volume: '1' }],
    ['пробел', { price: ' 1', volume: '1' }],
    ['перевод строки', { price: '1\n', volume: '1' }],
    ['ведущий ноль', { price: '01', volume: '1' }],
    ['NaN', { price: 'NaN', volume: '1' }],
    ['отрицательный объём', { price: '1', volume: '-1' }],
  ])('400 и тот же отказ на frontend: %s', async (_name, trade) => {
    expect((await post(JSON.stringify(trade))).statusCode).toBe(400);
    expect(Value.Check(Trade, trade)).toBe(false);
  });

  test('в number преобразуется только для отображения', () => {
    expect(decimalToNumber('100.50')).toBe(100.5);
    expect(decimalToNumber('-37.63')).toBe(-37.63);
    for (const bad of ['', '1,5', 'abc', '9'.repeat(400)]) {
      expect(() => decimalToNumber(bad), bad.slice(0, 20)).toThrow(RangeError);
    }
  });
});

describe('десятичная строка ограничена по длине и записи', () => {
  const longest = '9'.repeat(DECIMAL_MAX_LENGTH);

  test.each([
    ['только цифры', longest],
    ['со знаком', `-${longest.slice(1)}`],
    ['с точкой', `0.${longest.slice(2)}`],
  ])('64 символа проходят, 65 — нет: %s', async (_name, price) => {
    expect(price).toHaveLength(DECIMAL_MAX_LENGTH);
    expect((await post(JSON.stringify({ price, volume: '1' }))).statusCode).toBe(200);
    const longer = { price: `${price}1`, volume: '1' };
    expect((await post(JSON.stringify(longer))).statusCode).toBe(400);
    expect(Value.Check(Trade, longer)).toBe(false);
    expect(Number.isFinite(decimalToNumber(price))).toBe(true);
    expect(() => decimalToNumber(longer.price)).toThrow(RangeError);
  });

  test('объём ограничен так же', async () => {
    const volume = `${longest}1`;
    expect((await post(JSON.stringify({ price: '1', volume }))).statusCode).toBe(400);
  });

  test.each(['1e5', '1E5', '1e-5', '1.5e+3', 'NaN', 'Infinity', '-Infinity', '+Infinity'])(
    'отклоняется строка %s',
    async (price) => {
      expect((await post(JSON.stringify({ price, volume: '1' }))).statusCode).toBe(400);
      expect(Value.Check(DecimalString(), price)).toBe(false);
      expect(Value.Check(UnsignedDecimalString(), price)).toBe(false);
      expect(() => decimalToNumber(price)).toThrow(RangeError);
    },
  );

  test.each(['NaN', 'Infinity', '-Infinity', '1e5'])(
    'отклоняется значение %s без кавычек в JSON',
    async (literal) => {
      expect((await post(`{"price":${literal},"volume":"1"}`)).statusCode).toBe(400);
    },
  );
});

describe('SafeInteger', () => {
  test('ограничен безопасным диапазоном', () => {
    expect(Value.Check(SafeInteger(), Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(Value.Check(SafeInteger(), Number.MIN_SAFE_INTEGER)).toBe(true);
    expect(Value.Check(SafeInteger(), Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(Value.Check(SafeInteger(), 1.5)).toBe(false);
  });

  test('позволяет сузить диапазон', () => {
    expect(Value.Check(SafeInteger({ minimum: 1, maximum: 10 }), 11)).toBe(false);
  });
});
