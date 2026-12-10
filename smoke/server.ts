import swagger from '@fastify/swagger';
import { Type } from 'typebox';
import { WebSocketServer } from 'ws';
import { createApp, registerDocsUi } from '../src/server/app.ts';
import { NoQuery } from '../src/shared/schema.ts';
import { CandleListSchema, CandleQuerySchema, CandleSchema, sampleCandles } from './shared/schemas.ts';

export async function buildApp() {
  // Правила проверки входных данных: docs/architecture.md.
  const app = createApp();

  await app.register(swagger, {
    openapi: { info: { title: 'MarketLab smoke', version: '0.0.0' } },
  });
  await registerDocsUi(app);

  app.get(
    '/health',
    {
      schema: {
        querystring: NoQuery(),
        response: { 200: Type.Object({ ok: Type.Boolean() }, { additionalProperties: false }) },
      },
    },
    () => ({ ok: true }),
  );

  app.get(
    '/candles',
    { schema: { querystring: CandleQuerySchema, response: { 200: CandleListSchema } } },
    (request) => sampleCandles.slice(0, request.query.limit),
  );

  app.post(
    '/candles',
    {
      schema: { querystring: NoQuery(), body: CandleSchema, response: { 200: CandleSchema } },
    },
    (request) => {
      // Падает при проверке типов, если провайдер перестанет выводить тип из схемы.
      // @ts-expect-error close — строка, а не число
      const wrong: number = request.body.close;
      void wrong;
      return request.body;
    },
  );

  // Только проверка транспорта: сообщения не разбираются. Для приложения проверка
  // WebSocket-сообщений обязательна, см. docs/architecture.md.
  const wss = new WebSocketServer({ server: app.server, path: '/ws' });
  wss.on('connection', (socket) => {
    socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }));
  });
  app.addHook('preClose', (done) => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    done();
  });

  return app;
}
