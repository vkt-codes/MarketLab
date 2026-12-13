// Feed contract shared by the stand server and the demo client.
// Prices and volumes travel as decimal strings (docs/architecture.md, rule 9);
// the demo converts them to numbers only for drawing.
import { Type, type Static } from 'typebox';
import { DecimalString, SafeInteger, UnsignedDecimalString } from './schema.ts';

/** Simulation symbols (synthetic market). Live symbols come from the server config. */
export const SIM_SYMBOLS = ['NOVA', 'ORBT', 'KITE'] as const;

/** Ticker like NOVA or a pair like BTC/USD. The server checks it belongs to the source. */
export const SymbolSchema = Type.String({ pattern: '^[A-Z0-9.]{1,12}(/[A-Z0-9]{1,12})?$', maxLength: 25 });
export type SymbolName = string;

export const SOURCES = ['live', 'sim'] as const;
export const SourceSchema = Type.Union([Type.Literal('live'), Type.Literal('sim')]);
export type SourceId = (typeof SOURCES)[number];

export const SourcesResponseSchema = Type.Array(
  Type.Object(
    {
      id: SourceSchema,
      available: Type.Boolean(),
      /** Why the source is unavailable (e.g. no API key), for the UI. */
      reason: Type.Union([Type.String({ maxLength: 200 }), Type.Null()]),
      symbols: Type.Array(SymbolSchema, { maxItems: 20 }),
      /** Faults that only make sense for this source. */
      actions: Type.Array(Type.String({ maxLength: 20 }), { maxItems: 10 }),
    },
    { additionalProperties: false },
  ),
  { maxItems: 2 },
);
export type SourcesResponse = Static<typeof SourcesResponseSchema>;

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
    source: SourceSchema,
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
    source: SourceSchema,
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
  { type: Type.Literal('trade'), source: SourceSchema, symbol: SymbolSchema, seq: Seq(), t: Millis(), p: DecimalString(), q: UnsignedDecimalString() },
  { additionalProperties: false },
);
export const HeartbeatMsgSchema = Type.Object(
  { type: Type.Literal('hb'), t: Millis() },
  { additionalProperties: false },
);
/** The server corrected bars (e.g. a bad print was removed). */
export const CorrectionMsgSchema = Type.Object(
  { type: Type.Literal('correction'), source: SourceSchema, symbol: SymbolSchema, bars: Type.Array(BarDtoSchema, { maxItems: 600 }), lastSeq: Seq() },
  { additionalProperties: false },
);
export const SubscribedMsgSchema = Type.Object(
  {
    type: Type.Literal('subscribed'), source: SourceSchema, symbol: SymbolSchema, seq: Seq(),
    /** Changes on every server start: a client that sees a new value reloads history. */
    boot: Type.String({ minLength: 1, maxLength: 64 }),
    /** Server clock (epoch ms), so a client with a wrong clock does not reject live data. */
    t: Millis(),
  },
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


/** Fault injection toggles for one connection. They stay on until switched off. */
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
export type ChaosAction = (typeof CHAOS_ACTIONS)[number];

const RequestId = () => Type.Optional(Type.String({ maxLength: 64 }));

/**
 * Client -> stand messages. Fault controls travel on the same socket, so they only
 * ever affect that one connection (a public demo must not let one visitor break the
 * stream for everyone).
 */
export const ClientMsgSchema = Type.Union([
  Type.Object(
    { type: Type.Literal('subscribe'), source: SourceSchema, symbol: SymbolSchema, requestId: RequestId() },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('chaos'), duplicates: Type.Boolean(), reorder: Type.Boolean(), drop: Type.Boolean(), requestId: RequestId() },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('action'),
      action: Type.Union([Type.Literal('disconnect'), Type.Literal('silence'), Type.Literal('halt'), Type.Literal('correction')]),
      requestId: RequestId(),
    },
    { additionalProperties: false },
  ),
]);
export type ClientMsg = Static<typeof ClientMsgSchema>;
