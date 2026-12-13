# MarketLab Chart

A lean real-time financial chart library written from scratch: a framework-free TypeScript core, a Canvas 2D renderer and zero runtime dependencies (about 10 kB gzip). A demo stand feeds it real market data from Twelve Data, or a simulation that breaks the stream on purpose.

> Work in progress during the hackathon (2026-12-13). This README will be expanded.

## Run it

```bash
docker compose up --build        # http://localhost:8080
```

Live data needs a Twelve Data key in `.env` (`TWELVEDATA_API_KEY=...`). Without a key the simulation runs.

Development:

```bash
npm ci
npm run stand      # data stand on :8787 (reads .env)
npm run dev        # demo on :5173, proxies /api and /ws to the stand
npm run check      # types, lint, unit tests, builds, e2e
```

## Use the library

```ts
import { createChart } from '@marketlab/chart';

const chart = createChart(document.getElementById('chart')!, { theme: 'dark', locale: 'en' });
chart.setHistory(bars, { lastSeq });     // bars: { t, o, h, l, c, v }[]
chart.pushTrades([{ seq, t, p, q }]);    // duplicates, late and invalid trades are handled
chart.on('seqGap', () => backfill());    // lost messages: merge history, no reload
chart.setTimeframe('15m');
chart.destroy();                         // removes every listener, timer, frame and node
```

A plain `<script>` works too: see [demo/embed.html](demo/embed.html).

## Known limitations

- **Browsers with their own dark mode.** Samsung Internet's dark mode repaints page colours on its own, so the page can stay dark while the chart follows the chosen theme. Turn the browser's dark mode off to use the theme switch. Details: [decisions.md](docs/decisions.md), D17.

## Read more

- [docs/decisions.md](docs/decisions.md): every significant decision, what we rejected and why, and what did not work the first time.
- [docs/research.md](docs/research.md): where existing charting tools create friction, and how that shaped the features.
