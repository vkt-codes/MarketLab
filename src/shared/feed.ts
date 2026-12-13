// Feed contract shared by the stand server and the demo client.
// Prices and volumes travel as decimal strings (docs/architecture.md, rule 9);
// the demo converts them to numbers only for drawing.
import { Type, type Static } from 'typebox';
import { DecimalString, SafeInteger, UnsignedDecimalString } from './schema.ts';

export const SYMBOLS = ['NOVA', 'ORBT', 'KITE'] as const;
export const SymbolSchema = Type.Union([Type.Literal('NOVA'), Type.Literal('ORBT'), Type.Literal('KITE')]);
export type SymbolName = (typeof SYMBOLS)[number];

/** Epoch milliseconds. */
const Millis = () => SafeInteger({ minimum: 0 });
const Seq = () => SafeInteger({ minimum: 0 });

export const BarDtoSchema = Type.Object(
  { t: Millis(), o: DecimalString(), h: DecimalString(), l: DecimalString(), c: DecimalString(), v: UnsignedDecimalString() },
  { additionalProperties: false },
);
export type BarDto = Static<typeof BarDtoSchema>;

export const HISTORY_MAX = 2000;

export const HistoryQuerySchema = Type.Object(
  {
    symbol: SymbolSchema,
    /** Bars with t >= from (backfill after reconnect or lost messages). */
    from: Type.Optional(Millis()),
    /** Bars with t < before (older history while scrolling back). */
    before: Type.Optional(Millis()),
    limit: Type.Optional(SafeInteger({ minimum: 1, maximum: HISTORY_MAX })),
  },
  { additionalProperties: false },
);
export type HistoryQuery = Static<typeof HistoryQuerySchema>;

export const HistoryResponseSchema = Type.Object(
  {
    symbol: SymbolSchema,
    bars: Type.Array(BarDtoSchema, { maxItems: HISTORY_MAX }),
    /** Every trade with seq <= lastSeq is already included in these bars. */
    lastSeq: Seq(),
    /** True when older bars exist before the first returned one. */
    more: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type HistoryResponse = Static<typeof HistoryResponseSchema>;

export const TradeMsgSchema = Type.Object(
  { type: Type.Literal('trade'), symbol: SymbolSchema, seq: Seq(), t: Millis(), p: DecimalString(), q: UnsignedDecimalString() },
  { additionalProperties: false },
);
export const HeartbeatMsgSchema = Type.Object(
  { type: Type.Literal('hb'), t: Millis() },
  { additionalProperties: false },
);
/** The server corrected bars (e.g. a bad print was removed). */
export const CorrectionMsgSchema = Type.Object(
  { type: Type.Literal('correction'), symbol: SymbolSchema, bars: Type.Array(BarDtoSchema, { maxItems: 100 }), lastSeq: Seq() },
  { additionalProperties: false },
);
export const SubscribedMsgSchema = Type.Object(
  { type: Type.Literal('subscribed'), symbol: SymbolSchema, seq: Seq() },
  { additionalProperties: false },
);
export const WsErrorMsgSchema = Type.Object(
  {
    type: Type.Literal('error'),
    code: Type.String({ minLength: 1 }),
    message: Type.String(),
    requestId: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export const ServerMsgSchema = Type.Union([TradeMsgSchema, HeartbeatMsgSchema, CorrectionMsgSchema, SubscribedMsgSchema, WsErrorMsgSchema]);
export type ServerMsg = Static<typeof ServerMsgSchema>;

export const ClientMsgSchema = Type.Object(
  {
    type: Type.Literal('subscribe'),
    symbol: SymbolSchema,
    requestId: Type.Optional(Type.String({ maxLength: 64 })),
  },
  { additionalProperties: false },
);
export type ClientMsg = Static<typeof ClientMsgSchema>;

/** Fault injection for the demo stand. Toggles stay on until switched off. */
export const ChaosStateSchema = Type.Object(
  {
    duplicates: Type.Boolean(),
    reorder: Type.Boolean(),
    drop: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type ChaosState = Static<typeof ChaosStateSchema>;

export const CHAOS_ACTIONS = ['disconnect', 'silence', 'halt', 'correction'] as const;
export const ChaosActionSchema = Type.Object(
  {
    action: Type.Union([Type.Literal('disconnect'), Type.Literal('silence'), Type.Literal('halt'), Type.Literal('correction')]),
  },
  { additionalProperties: false },
);
export type ChaosAction = Static<typeof ChaosActionSchema>['action'];
