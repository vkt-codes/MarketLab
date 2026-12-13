// Entry point of the demo stand: `node src/server/feed/main.ts`.
import { buildStand } from './stand.ts';

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '127.0.0.1';

const app = await buildStand();
await app.listen({ port, host });
console.log(`MarketLab stand on http://${host}:${port} (API docs: /docs)`);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void app.close().then(() => process.exit(0));
  });
}
