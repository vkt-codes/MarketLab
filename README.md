# MarketLab Chart

A lean real-time financial chart library written from scratch: a framework-free TypeScript core, a Canvas 2D renderer and zero runtime dependencies (14.9 kB gzip as ESM, 13.4 kB as a plain script; measured from the build). A demo stand feeds it real market data from Twelve Data, or a simulation that breaks the stream on purpose.

**Status: a working prototype, not a finished product.** The core is tested and the demo runs publicly, but the library still needs work, above all more kinds of charts. See [Next steps](#next-steps).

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

**Outside this repo.** The package is not on npm. Build it, then copy `packages/chart/package.json` and `packages/chart/dist/` into your project's `node_modules/@marketlab/chart/` and import from `'@marketlab/chart'`. Every build does exactly this in a throwaway project and type-checks a consumer there ([check-consumer.mjs](packages/chart/scripts/check-consumer.mjs)). Or copy `dist/marketlab-chart.iife.js` next to your page and load it with a `<script>` tag.

```bash
npm ci && npm run build:lib    # packages/chart/dist: ESM, IIFE, .d.ts
```

**Keeping a live feed correct (the recipe the demo uses, [demo/feed.ts](demo/feed.ts)):**
1. Load history with the feed position it includes: `setHistory(bars, { lastSeq })`.
2. Push live trades as they come: `pushTrades(...)`. Duplicates and late trades are handled.
3. On `seqGap`, wait a moment (late trades often arrive), then fetch recent bars and `mergeBars(bars, { lastSeq })`. Live trades newer than that snapshot are kept.
4. After a reconnect, do the same backfill. If the server restarted (its sequence numbers began again; the demo stand sends a boot id), call `setHistory` instead.
5. Pass the server's clock to `heartbeat(serverTime)`, so a device clock that runs behind does not reject live data.
6. On `needOlder`, fetch older bars and `mergeBars` them.

**Tested host contexts:**
- a TypeScript consumer (bundler and node16 resolution);
- plain JS (classic script and ES module);
- a same-origin iframe driven from the parent page;
- a sandboxed cross-origin iframe;
- a WebView without `ResizeObserver` (manual `resize()`);
- `destroy()` after the host already removed the container;
- touch pinch, swipe and long-press on a phone viewport (synthetic touch pointer events in Playwright; see Known limitations). TypeScript declarations ship with the package; every build type-checks a throwaway consumer project against them.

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
| `staleAfterSec` | `5` | seconds without live events (counted from `setHistory`) before "No updates for Ns"; `Infinity` for a static chart |
| `autoSize` | `true` | follow the container size; `false` means you call `resize()` |
| `ariaLabel` | `'Price chart'` | accessible name |

**Data**

| Method | What it does |
|---|---|
| `setHistory(bars, { lastSeq? })` | Replace all data. `lastSeq`: the feed sequence already included, so later duplicates are recognised. Broken bars are dropped; returns the count kept. |
| `mergeBars(bars, { lastSeq? })` | Add or correct bars: backfill after a reconnect, older history, corrections. Idempotent. A changed closed bar is highlighted as corrected. |
| `pushTrades(trades)` | Live trades `{ seq, t, p, q }`. Returns one verdict per trade: `'applied' \| 'late' \| 'duplicate' \| 'invalid' \| 'stale'`. The resulting bars do not depend on arrival order. |
| `pushBars(updates)` | Live whole-bar updates (kline feeds) `{ t, o, h, l, c, v, seq? }`. Each replaces the bar at its time. With `seq`, an older version never rolls a bar back. Same verdicts. |
| `heartbeat(serverTime?)` | The feed is alive without data, so the chart does not show it as stale. Pass the server's clock (epoch ms) to correct a device clock that runs behind; otherwise trades more than 2 minutes ahead of the device clock are rejected as `invalid`. |

**View**

| Method | What it does |
|---|---|
| `setTimeframe(tf)`, `getTimeframe()` | Switch timeframe; the moment on screen is kept. |
| `setSeries({ type?, volume? })` | Candles, line or area of closes; volume pane on or off. |
| `setPercentAnchor(t \| null)` | Percent scale from the bar at `t` (Alt+click does the same). |
| `scrollToRealtime()` | Back to the live edge. |
| `resize(width, height)` | Manual size when `autoSize: false`. |
| `setOptions({ theme?, locale?, dir?, labels?, timeZone?, ariaLabel? })` | Change presentation at runtime. An invalid locale or time zone throws and changes nothing. |

**Inspect and integrate**

| Method or event | What it gives |
|---|---|
| `stats()` | Counts of applied, late, duplicate, invalid, stale and revised data; bar count; lost sequence ranges; last confirmed sequence. |
| `gapsInView()` | Missing intervals currently on screen. |
| `describe()` | What is on screen as plain JSON, for AI agents, tests and tooling: timeframe, visible range, OHLCV summary of the visible bars (with change %), newest and hovered bar, gaps, feed health (stale, lost updates), percent anchor, whether the view is at the live edge. A summary, never the raw series. |
| `on('crosshair', fn)` | `{ bar, price }` under the pointer, or `null`. |
| `on('seqGap', fn)` | Lost live messages: backfill with `mergeBars`. |
| `on('needOlder', fn)` | `{ before }`: the oldest bar is on screen; load older history with `mergeBars`. |
| `on('timeframe' \| 'anchor', fn)` | The timeframe or the anchor changed (by the user or an API call); not fired when nothing changed. |
| `destroy()` | Removes every listener, timer, animation frame, observer and DOM node. Any later method call throws `chart is destroyed`, except `destroy()` itself (a no-op) and unsubscribe functions returned earlier by `on()`. |

`on()` returns an unsubscribe function.

**Input**

- **Mouse.** Drag to pan, wheel to zoom at the cursor (at a zoom limit the page scrolls instead), double-click to return to now, Alt+click or Shift+click to set or clear the percent anchor.
- **Touch.** Swipe horizontally to pan, pinch to zoom, long-press on the plot to pin the crosshair (tap to remove). A vertical swipe scrolls the page.
- **Keyboard** (the chart is focusable). Arrow keys pan, `+` and `-` zoom, `End` returns to now, `Escape` unpins the crosshair and returns to now. Ctrl/Cmd combinations are left to the browser (page zoom).

### One series, on purpose

The chart draws one price series (as candles, a line or an area) plus volume. Several series, overlays and indicators were left out on purpose: depth over breadth. See [decisions.md](docs/decisions.md), D18.

## Data handling and security

**What the library does**

- **Raw series live only inside the `createChart()` closure.** Nothing is put on `window`. A test deep-scans everything reachable from `window` on the live demo page, and a planted `window.__debugBars` fails it.
- **The DOM holds no data.** The chart is two `<canvas>` elements; prices, axes and the legend are pixels. A test checks the whole page's text and attributes for price-like numbers while live data flows.
- **Only the visible range is drawn.** The frame holds what fits on screen; its size and cost do not grow with history (tested with 1k vs 50k bars).
- **The API returns summaries and copies.** `describe()` and `stats()` give summaries and copies, never internal arrays. The `Chart` object has methods only.
- **Memory is bounded and cleaned up.** Bars, ticks and sequence memory have caps. `destroy()` frees everything, tested with forced GC and a planted leak.

**What the demo stand does**

- **The Twelve Data key stays on the server,** sent in headers, never in URLs, never in the browser.
- **Every HTTP request and WebSocket message is validated against a schema.** Invalid input gets a 400 or a WebSocket close code, and nothing guesses.
- **Load is capped:** 200 browser connections, one fault action per second per connection, and an `/api` rate limit per IP in Nginx.

**What cannot be protected on the client, honestly**

- **Anything sent to the browser can be read by the person using it.** DevTools shows every history response and WebSocket frame. A debugger can read closures. Canvas pixels can be read back. A browser extension with page access sees all of it.
- **What our hygiene does protect against** is accidental exposure: other scripts on the same page (widgets, analytics, ads) enumerating globals or scraping the DOM, and data lingering after the chart is gone. It is not protection from the user.
- **Protecting data that must stay protected** (licensed or paid feeds) is the server's job: authentication, per-user entitlements, rate limits, delayed or aggregated data, watermarking. The demo stand has no user accounts. It is a public demo, and whether licensed data may be shown publicly is governed by the provider's terms.

## What is new compared to TradingView, honestly

- **A. Data trust.** TradingView's legend shows data-status notices (delayed or end-of-day data, market closed). Our chart measures the feed itself, live:
  - how long since the last update ("No updates for 12s");
  - how many messages were lost and are being refilled;
  - where bars are missing;
  - which bars were corrected.

  None of this needs app code.
- **B. The price path inside a candle,** without switching timeframe. We found no built-in equivalent.
- **C. Percent from any bar.** TradingView's Price Range and Date-and-Price-Range tools measure change between two points you drag. Ours rescales the whole axis to percent from one chosen bar, so every price on screen reads as a change from it. The two overlap; the difference is whole-axis versus point-to-point.

## Known limitations

- **No trading-session calendar.** A missing interval is any expected bar that is absent. For 24/7 crypto that is exactly what you want. For stocks, nights, weekends and holidays would show as gaps, because the chart does not know exchange hours. A minute with no trades also shows as a gap.
- **Lost-message memory is a window.** The chart tracks missing sequence numbers within the last 10,000 (a constant of the core). A gap older than that is forgotten without being filled, and a very late trade from it counts as a duplicate. A single absurd sequence number (a corrupt message) is trusted and shows thousands of lost updates until the next history load.
- **Keyboard users cannot point at a bar.** The keyboard pans and zooms, but the crosshair and the percent anchor need a mouse or touch.
- **Each chart runs a 1-second timer** to refresh the "No updates" badge. Dozens of charts on one page would each run their own.

- **Browsers with their own dark mode.** Samsung Internet's dark mode repaints page colours on its own, so the page can stay dark while the chart follows the chosen theme. Turn the browser's dark mode off to use the theme switch. Details: [decisions.md](docs/decisions.md), "Demo app notes".

- **Touch is tested with synthetic events.** The e2e tests dispatch touch pointer events in an emulated phone viewport, which proves the gesture logic but not how a real browser hands gestures over (for example, whether it zooms the page first). Real-device checks were done by hand on Android (Chrome, Samsung Internet).
- **iOS / Safari (WebKit) is not tested.** All automated tests run in Chromium (desktop and an emulated Android phone), and a real Android phone was checked by hand. The library uses only standard APIs that Safari supports: Canvas 2D, Pointer Events, ResizeObserver (with a manual fallback) and Intl. It also blocks iOS page-zoom gestures over the chart. So we expect it to work on iPhone and iPad, but that is an expectation, not a verified result.

## Next steps

The project needs further development. What we would do next, roughly in order:

**More charts**
- Several series on one chart, for example to compare symbols or show one in percent against another.
- Indicators and overlays on the price pane: moving averages, VWAP, Bollinger bands.
- Separate indicator panes below the price (RSI, MACD), sharing one time axis.
- More series types: OHLC bars, histogram, baseline, Heikin-Ashi.
- Drawing tools: trend lines, horizontal price levels, ranges.

**Data and feeds**
- A trading-session calendar, so nights, weekends and holidays of stock markets are not shown as gaps.
- The reconnect and backfill recipe ([demo/feed.ts](demo/feed.ts)) as a small, tested adapter inside the library, not only in the demo.
- A guard against a single absurd sequence number.

**Platforms and access**
- Tests on real iOS devices (Safari/WebKit) and real touch, not only emulated.
- Keyboard pointing at bars, so the crosshair and the percent anchor work without a mouse.
- A Flutter prototype of the core, following [docs/porting-flutter.md](docs/porting-flutter.md).

**Delivery and operations**
- Publishing the package to npm, with versioned API docs.
- Stand server: a maximum connection lifetime, per-symbol liveness for live data, and a verified proxy setup for the per-IP limits.
- Tests for the demo client's retry paths, and end-to-end checks that the visible range survives resizing and timeframe switches.

## Read more

- [docs/decisions.md](docs/decisions.md): the reasoning. A short version, every feature with the pain it solves and its proof, each decision with the alternatives considered, the decisions we reversed, and what did not work the first time.
- [docs/porting-flutter.md](docs/porting-flutter.md): the layer map, the `Frame` contract, and what moves to Dart unchanged versus what is rewritten.
- [docs/architecture.md](docs/architecture.md), [docs/environment.md](docs/environment.md): the stand server's input-validation rules and the environment, written in Russian.
- [docs/research.md](docs/research.md): where existing charting tools create friction, and how that shaped the features.
