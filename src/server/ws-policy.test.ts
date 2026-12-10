// Тесты политики WebSocket: значения, формат ошибки и то, что `ws` делает сам.
// Обработчиков приложения пока нет, сервер здесь только тестовый.
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { Value } from 'typebox/value';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { WS_CLOSE, WS_LIMITS, WsErrorSchema } from '../shared/ws-policy.ts';
import { assertSchemaRules } from './schema-rules.ts';

describe('значения политики', () => {
  test('пределы', () => {
    expect(WS_LIMITS).toStrictEqual({
      maxMessageBytes: 65_536,
      maxInvalidMessages: 3,
      invalidWindowMs: 60_000,
    });
  });

  test('коды закрытия', () => {
    expect(WS_CLOSE).toStrictEqual({
      protocolError: 1002,
      binaryMessage: 1003,
      invalidJson: 1007,
      tooManyInvalidMessages: 1008,
      messageTooBig: 1009,
    });
  });
});

describe('структурированная ошибка', () => {
  const error = { type: 'error', code: 'SCHEMA', message: 'текст', requestId: 'a1' };

  test('принимается, requestId может быть null', () => {
    expect(Value.Check(WsErrorSchema, error)).toBe(true);
    expect(Value.Check(WsErrorSchema, { ...error, requestId: null })).toBe(true);
    expect(() => assertSchemaRules('body', WsErrorSchema)).not.toThrow();
  });

  test.each(['type', 'code', 'message', 'requestId'])('поле %s обязательно', (field) => {
    expect(Value.Check(WsErrorSchema, { ...error, [field]: undefined })).toBe(false);
  });

  test.each([
    ['лишнее поле', { ...error, details: 1 }],
    ['другой type', { ...error, type: 'ok' }],
    ['пустой code', { ...error, code: '' }],
    ['числовой requestId', { ...error, requestId: 1 }],
  ])('отклоняется: %s', (_name, value) => {
    expect(Value.Check(WsErrorSchema, value)).toBe(false);
  });
});

describe('что библиотека ws делает сама при maxPayload из политики', () => {
  let server: WebSocketServer;
  let port: number;

  beforeAll(async () => {
    server = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      maxPayload: WS_LIMITS.maxMessageBytes,
    });
    server.on('connection', (socket) => {
      // Без слушателя error нарушение протокола роняет процесс.
      socket.on('error', () => {});
      socket.on('message', (data: Buffer) => socket.send(String(data.length)));
    });
    await once(server, 'listening');
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => {
    server.close();
  });

  async function connect() {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    await once(socket, 'open');
    return socket;
  }

  test('ровно 64 КиБ принимается', async () => {
    const socket = await connect();
    socket.send('a'.repeat(WS_LIMITS.maxMessageBytes));
    const [reply] = (await once(socket, 'message')) as [Buffer];
    expect(reply.toString()).toBe(String(WS_LIMITS.maxMessageBytes));
    socket.close();
  });

  test('на байт больше — закрытие 1009', async () => {
    const socket = await connect();
    socket.send('a'.repeat(WS_LIMITS.maxMessageBytes + 1));
    const [code] = (await once(socket, 'close')) as [number];
    expect(code).toBe(WS_CLOSE.messageTooBig);
  });

  test('кадр клиента без маски — закрытие 1002', async () => {
    const upgrade = request({
      host: '127.0.0.1',
      port,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    });
    upgrade.end();
    const [, socket] = (await once(upgrade, 'upgrade')) as [unknown, Duplex];
    socket.write(Buffer.from([0x81, 0x01, 0x61]));
    const [frame] = (await once(socket, 'data')) as [Buffer];
    // Кадр закрытия: 0x88, длина, код в двух байтах.
    expect(frame[0]).toBe(0x88);
    expect(frame.readUInt16BE(2)).toBe(WS_CLOSE.protocolError);
    socket.destroy();
  });
});
