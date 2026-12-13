# MarketLab Chart

A lean real-time financial chart library written from scratch: a framework-free TypeScript core, a Canvas 2D renderer and zero runtime dependencies (about 12 kB gzip). A demo stand feeds it real market data from Twelve Data, or a simulation that breaks the stream on purpose.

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

Without a bundler, use a plain `<script>` (global `MarketLabChart`), see [demo/embed.html](demo/embed.html), or `<script type="module">` with the ESM build.

**Tested host contexts:**
- a TypeScript consumer (bundler and node16 resolution);
- plain JS (classic script and ES module);
- a same-origin iframe driven from the parent page;
- a sandboxed cross-origin iframe;
- a WebView without `ResizeObserver` (manual `resize()`);
- `destroy()` after the host already removed the container;
- touch pinch, swipe and long-press on a phone viewport. TypeScript declarations ship with the package; every build type-checks a throwaway consumer project against them.

### API reference

Times are UTC epoch milliseconds. Prices and sizes are numbers; the library only draws them, so exact decimals stay in your app.

**Create**

`createChart(container, options?) → Chart`

| Option | Default | |
|---|---|---|
| `timeframe` | `'1m'` | `'1m' \| '5m' \| '15m' \| '1h' \| '4h' \| '1d'` (4h and 1d buckets are UTC-aligned) |
| `series` | `{ type: 'candles', volume: true }` | `type`: `'candles' \| 'line' \| 'area'` |
| `theme` | `'light'` | `'light' \| 'dark'` or a full `Theme` object |
| `locale`, `dir`, `timeZone` | `'en'`, `'ltr'`, viewer's | number and date formats; `'rtl'` mirrors the legend and badges |
| `labels` | English | every text drawn on the canvas (`Labels`) |
| `staleAfterSec` | `5` | seconds without events before "No updates for Ns" |
| `autoSize` | `true` | follow the container size; `false` means you call `resize()` |
| `ariaLabel` | `'Price chart'` | accessible name |

**Data**

| Method | What it does |
|---|---|
| `setHistory(bars, { lastSeq? })` | Replace all data. `lastSeq`: the feed sequence already included, so later duplicates are recognised. Broken bars are dropped; returns the count kept. |
| `mergeBars(bars, { lastSeq? })` | Add or correct bars: backfill after a reconnect, older history, corrections. Idempotent. A changed closed bar is highlighted as corrected. |
| `pushTrades(trades)` | Live trades `{ seq, t, p, q }`. Returns one verdict per trade: `'applied' \| 'late' \| 'duplicate' \| 'invalid' \| 'stale'`. The resulting bars do not depend on arrival order. |
| `pushBars(updates)` | Live whole-bar updates (kline feeds) `{ t, o, h, l, c, v, seq? }`. Each replaces the bar at its time. With `seq`, an older version never rolls a bar back. Same verdicts. |
| `heartbeat()` | The feed is alive without data, so the chart does not show it as stale. |

**View**

| Method | What it does |
|---|---|
| `setTimeframe(tf)`, `getTimeframe()` | Switch timeframe; the moment on screen is kept. |
| `setSeries({ type?, volume? })` | Candles, line or area of closes; volume pane on or off. |
| `setPercentAnchor(t \| null)` | Percent scale from the bar at `t` (Alt+click does the same). |
| `scrollToRealtime()` | Back to the live edge. |
| `resize(width, height)` | Manual size when `autoSize: false`. |
| `setOptions({ theme?, locale?, dir?, labels?, timeZone? })` | Change presentation at runtime. |

**Inspect and integrate**

| Method or event | What it gives |
|---|---|
| `stats()` | Counts of applied, late, duplicate, invalid, stale and revised data; bar count; lost sequence ranges; last confirmed sequence. |
| `gapsInView()` | Missing intervals currently on screen. |
| `describe()` | What is on screen as plain JSON, for AI agents, tests and tooling: timeframe, visible range, OHLCV summary of the visible bars (with change %), newest and hovered bar, gaps, feed health (stale, lost updates), percent anchor, whether the view is at the live edge. A summary, never the raw series. |
| `on('crosshair', fn)` | `{ bar, price }` under the pointer, or `null`. |
| `on('seqGap', fn)` | Lost live messages: backfill with `mergeBars`. |
| `on('needOlder', fn)` | `{ before }`: the oldest bar is on screen; load older history with `mergeBars`. |
| `on('timeframe' \| 'anchor', fn)` | The user changed them. |
| `destroy()` | Removes every listener, timer, animation frame, observer and DOM node. Any later call throws `chart is destroyed`. |

`on()` returns an unsubscribe function.

**Input**

- **Mouse.** Drag to pan, wheel to zoom at the cursor, double-click to return to now, Alt+click for the percent anchor.
- **Touch.** Swipe horizontally to pan, pinch to zoom, long-press to pin the crosshair (tap to remove). A vertical swipe scrolls the page.
- **Keyboard.** Arrow keys pan, `+` and `-` zoom, `End` returns to now.

### One series, on purpose

The chart draws one price series (as candles, a line or an area) plus volume. Several series, overlays and indicators were left out on purpose: depth over breadth. See [decisions.md](docs/decisions.md), D18.

## Known limitations

- **Browsers with their own dark mode.** Samsung Internet's dark mode repaints page colours on its own, so the page can stay dark while the chart follows the chosen theme. Turn the browser's dark mode off to use the theme switch. Details: [decisions.md](docs/decisions.md), D17.

- **iOS / Safari (WebKit) is not tested.** All automated tests run in Chromium (desktop and an emulated Android phone), and a real Android phone was checked by hand. The library uses only standard APIs that Safari supports: Canvas 2D, Pointer Events, ResizeObserver (with a manual fallback) and Intl. It also blocks iOS page-zoom gestures over the chart. So we expect it to work on iPhone and iPad, but that is an expectation, not a verified result.

## Read more

- [docs/decisions.md](docs/decisions.md): the reasoning. A short version, every feature with the pain it solves and its proof, each decision with the alternatives considered, the decisions we reversed, and what did not work the first time.
- [docs/porting-flutter.md](docs/porting-flutter.md): the layer map, the `Frame` contract, and what moves to Dart unchanged versus what is rewritten.
- [docs/research.md](docs/research.md): where existing charting tools create friction, and how that shaped the features.
