// Ошибки, текст которых разрешено показывать клиенту, см. docs/architecture.md.
import { errorCodes } from 'fastify';

/** Единственный способ отдать клиенту свой текст ошибки 4xx. */
export class ClientError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode > 499) {
      throw new RangeError(`ClientError: статус ${statusCode} не из диапазона 4xx`);
    }
    this.name = 'ClientError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

// Ошибки самого Fastify о запросе: их текст постоянный и данных сервера не содержит.
const FRAMEWORK_ERRORS = [
  errorCodes.FST_ERR_CTP_INVALID_MEDIA_TYPE,
  errorCodes.FST_ERR_CTP_BODY_TOO_LARGE,
  errorCodes.FST_ERR_CTP_EMPTY_JSON_BODY,
  errorCodes.FST_ERR_CTP_INVALID_JSON_BODY,
  errorCodes.FST_ERR_CTP_INVALID_CONTENT_LENGTH,
];

/** Проверка входных данных по схеме: текст называет поле и правило, но не значения. */
function isValidationError(error: unknown): boolean {
  const source = error as { code?: unknown; validation?: unknown; validationContext?: unknown };
  return (
    source.code === 'FST_ERR_VALIDATION' &&
    Array.isArray(source.validation) &&
    typeof source.validationContext === 'string'
  );
}

export function isExposable(error: unknown): error is Error & { code: string } {
  return (
    error instanceof ClientError ||
    FRAMEWORK_ERRORS.some((FrameworkError) => error instanceof FrameworkError) ||
    (error instanceof Error && isValidationError(error))
  );
}
