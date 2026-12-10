// Общие схемы для backend и frontend: один источник и для проверки данных, и для типов.
import { Type, type Static } from 'typebox';
import { DecimalString, SafeInteger, UnsignedDecimalString } from '../../src/shared/schema.ts';

export const CandleSchema = Type.Object(
  {
    time: Type.String({ format: 'date' }),
    open: DecimalString(),
    high: DecimalString(),
    low: DecimalString(),
    close: DecimalString(),
    volume: UnsignedDecimalString(),
    note: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export const CandleListSchema = Type.Array(CandleSchema, { maxItems: 1000 });

export const CandleQuerySchema = Type.Object(
  { limit: Type.Optional(SafeInteger({ minimum: 1, maximum: 1000 })) },
  { additionalProperties: false },
);

export type Candle = Static<typeof CandleSchema>;

export const sampleCandles: Candle[] = [
  { time: '2026-01-01', open: '10', high: '15', low: '8', close: '12', volume: '100.5', note: null },
  { time: '2026-01-02', open: '12', high: '18', low: '11', close: '17', volume: '0.00000001', note: 'пример' },
];
