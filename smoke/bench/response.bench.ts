// Накладные расходы проверки ответов: npm run bench:response.
// Цифры зависят от машины; сравнивать имеет смысл только внутри одного запуска.
import { performance } from 'node:perf_hooks';
import Fastify from 'fastify';
import { Compile } from 'typebox/compile';
import { createApp } from '../../src/server/app.ts';
import { findNonJson } from '../../src/server/plain-json.ts';
import { serializerCompiler } from '../../src/server/response.ts';
import { NoQuery } from '../../src/shared/schema.ts';
import { CandleListSchema, sampleCandles, type Candle } from '../shared/schemas.ts';

const SIZES = [1, 100, 1000];
const ROUNDS = 5;

const candles = (count: number): Candle[] =>
  Array.from({ length: count }, (_, index) => ({ ...sampleCandles[index % sampleCandles.length] }));

const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1];
const round = (value: number) => Number(value.toFixed(1));

/** Микросекунды на вызов: медиана по пакетам после прогрева. */
function perCall(operation: () => unknown, batch: number): number {
  for (let i = 0; i < batch * 3; i += 1) operation();
  const samples = Array.from({ length: 21 }, () => {
    const start = performance.now();
    for (let i = 0; i < batch; i += 1) operation();
    return ((performance.now() - start) * 1000) / batch;
  });
  return median(samples);
}

console.log(`Node ${process.version}`);
console.log('\nСериализация одного ответа, мкс');
const serialize = serializerCompiler({
  schema: CandleListSchema,
  method: 'GET',
  url: '/candles',
  httpStatus: '200',
});
const validator = Compile(CandleListSchema);

console.table(
  SIZES.map((size) => {
    const data = candles(size);
    const batch = Math.max(20, Math.round(4000 / size));
    return {
      свечей: size,
      байт: Buffer.byteLength(JSON.stringify(data)),
      'только JSON.stringify': round(perCall(() => JSON.stringify(data), batch)),
      'проверка JSON-данных': round(perCall(() => findNonJson(data), batch)),
      'проверка схемы': round(perCall(() => validator.Check(data), batch)),
      'строгий сериализатор целиком': round(perCall(() => serialize(data), batch)),
    };
  }),
);

/** Два сервера с одним маршрутом: прежнее поведение Fastify и createApp(). */
async function startServers(data: Candle[]) {
  const schema = { querystring: NoQuery(), response: { 200: CandleListSchema } };
  const before = Fastify();
  before.get('/candles', { schema }, () => data);
  const after = createApp();
  after.get('/candles', { schema }, () => data);
  const listen = { host: '127.0.0.1', port: 0 };
  return {
    before: { app: before, url: `${await before.listen(listen)}/candles` },
    after: { app: after, url: `${await after.listen(listen)}/candles` },
  };
}

async function requestMedian(url: string, count: number): Promise<number> {
  const samples: number[] = [];
  for (let i = -count / 5; i < count; i += 1) {
    const start = performance.now();
    const response = await fetch(url);
    await response.arrayBuffer();
    if (response.status !== 200) throw new Error(`${url}: ${response.status}`);
    if (i >= 0) samples.push((performance.now() - start) * 1000);
  }
  return median(samples);
}

console.log('\nЗапрос по HTTP на 127.0.0.1, по одному за раз, медиана, мкс');
const rows = [];
for (const size of SIZES) {
  const { before, after } = await startServers(candles(size));
  const count = size >= 1000 ? 300 : 1500;
  const results = { before: [] as number[], after: [] as number[] };
  // Чередование, чтобы прогрев и фоновая нагрузка делились поровну.
  for (let i = 0; i < ROUNDS; i += 1) {
    results.before.push(await requestMedian(before.url, count));
    results.after.push(await requestMedian(after.url, count));
  }
  const [was, now] = [median(results.before), median(results.after)];
  rows.push({
    свечей: size,
    'стандартный сериализатор': round(was),
    'со строгой проверкой': round(now),
    разница: round(now - was),
    'разница, %': round(((now - was) / was) * 100),
  });
  await before.app.close();
  await after.app.close();
}
console.table(rows);
