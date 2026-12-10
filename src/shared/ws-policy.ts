// Политика WebSocket для backend и frontend, см. docs/architecture.md.
// Обработчики пока не реализованы: здесь только значения и формат ошибки.
import { Type, type Static } from 'typebox';

export const WS_LIMITS = {
  maxMessageBytes: 64 * 1024,
  maxInvalidMessages: 3,
  invalidWindowMs: 60_000,
} as const;

export const WS_CLOSE = {
  protocolError: 1002,
  binaryMessage: 1003,
  invalidJson: 1007,
  tooManyInvalidMessages: 1008,
  messageTooBig: 1009,
} as const;

/** Ответ на единичное нарушение схемы. requestId равен null, если его не удалось прочитать. */
export const WsErrorSchema = Type.Object(
  {
    type: Type.Literal('error'),
    code: Type.String({ minLength: 1 }),
    message: Type.String(),
    requestId: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);

export type WsError = Static<typeof WsErrorSchema>;
