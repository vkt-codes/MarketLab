# Decisions log

Every significant choice made while building MarketLab Chart: what we picked, what we rejected, why, and what it cost us. The last section lists things that did not work the first time and how we found them.

Research behind the feature choices: [research.md](research.md).

## Architecture

### D1. Three layers, and the core cannot reach the platform

- **Choice.** `packages/chart/src/core` holds data, update rules and scale math, and has no DOM. `render/` draws with Canvas 2D. `input/` turns pointer, wheel and keyboard events into core commands. The core outputs a plain `Frame` (numbers and arrays), and the renderer only draws that frame.
- **Why.** The brief asks for logic that ports to Flutter "without untangling spaghetti". A `Frame` is the contract a Flutter `CustomPainter` would consume. The core files map 1:1 to Dart classes.
- **How it is enforced** (not just promised):
  - the core compiles under its own `tsconfig.core.json` with `lib: ["es2025"]` and no DOM types, so `window` in the core is a compile error;
  - ESLint forbids browser globals and timers in the core, and forbids it importing `render/` or `input/`;
  - tests assert zero runtime dependencies and that every library import resolves inside `packages/chart/src`.

  We verified each guard by adding a violating file and watching it fail.
- **Rejected.** A single chart class mixing state and drawing, as most libraries do. It is faster to write, but the brief grades portability.

- **Layers inside the core (enforced).** The core is split into `math` (scales, aggregation, search: pure functions), `data` (the series store and derived timeframes) and `state` (the model that produces a `Frame`). A test resolves every import and allows only downward edges: types ← math ← data ← state ← render. Render may take only *types* from the core, and input knows nothing of the core. Planted violations were checked: a math module importing the store, and the renderer importing model code; both fail. Earlier, `aggregate.ts` imported a helper from the store, so math depended on data. That was found while preparing this split and fixed.
- **Lint vs test.** A lint rule that forbade more than one `../` (to keep imports inside the package) stopped making sense once the core had nested folders. The boundary test resolves real paths instead, so the rule was dropped rather than loosened.

### D2. Zero runtime dependencies, no framework

- **Choice.** The library is plain TypeScript. It builds to ESM (for bundlers) and IIFE (for a plain `<script>`, a WebView or a CMS page), about 12 kB gzip, with TypeScript declarations. Every build installs the package into a throwaway project and type-checks a consumer with two module resolutions.
- **Why.** The brief requires it and forbids React, Vue and Angular. For scale: Lightweight Charts is about 60 kB gzip and uPlot about 22 kB (third-party figures, research.md).
- **Rejected.**
  - React for the demo. Removed from the stack; the demo is plain TS + CSS.
  - Tailwind. Plain CSS logical properties handle RTL just as well.

### D3. Index-based time axis measured from the last bar

- **Choice.** Bars are evenly spaced (like trading terminals), and `x` is computed from the last bar: `x(i) = width - (last + rightOffset - i + 0.5) * spacing`.
- **Why.**
  - Prepending older history never moves what is on screen.
  - While the user looks at the past, new live bars do not scroll the view (the offset compensates). Lightweight Charts needed a fix for time-scale jumps during a drag (5.3.0 release notes).
  - Zoom keeps the bar under the cursor fixed (tested).
- **Trade-off.** Gaps do not stretch the axis. We make them visible instead (D8).
- **Zoom-out floor.** You can zoom out until all loaded bars fill the width, and no further; beyond that the data only squeezes into a corner. Loading older history lowers the floor by itself. If the view is already past the floor (fewer bars after a switch), zooming out leaves it as it is rather than jumping. Found on 1d with 8 bars.
- **Bug found by hand, then fixed.** The first version locked zoom on 1d: the old maximum bar width (64 px) equalled the "everything fits" floor on a desktop screen. Also, switching to 1d while only 2 days were loaded fitted 2 huge candles and stayed like that when the rest of the week arrived.
  - The maximum is now 200 px.
  - The start view and the zoom-out floor use one formula, so zooming out returns exactly to the start view.
  - A view that shows "all bars fit" stays that way as older history arrives.
  - Regression tests cover 412, 1280 and 2560 px.

### D4. Timeframes are aggregated in the core from 1-minute bars

- **Choice.** The core stores one base series, and 5m/15m/1h are views over it, rebuilt incrementally from the earliest changed bucket.
- **Why.**
  - Switching timeframe cannot show inconsistent candles, because there is one source of truth.
  - A live tick updates one place.
  - The intra-bar path (D9) is almost free.
  - Highcharts and amCharts aggregate client-side; Lightweight Charts makes the app supply each timeframe (research.md).
- **Trade-off.** Memory is bounded by a base-bar cap (50k bars by default). Coarse timeframes need deep 1-minute history.
- **History depth: 7 days.**
  - **What it gives:** about 7 daily and 40 four-hour candles.
  - **Live** loads it at start in three 5000-bar pages (`end_date` paging, 3 credits per symbol).
  - **The client** fills the view in 2000-bar pages.
  - **Rejected:** 30 days. It gives a better 1d view, but costs a slower start and about 2.5 MB of history to load on a phone.
  - **Alternative for longer ranges:** native coarse bars from the source.

### D5. Explicit, order-independent update rules

- **Choice.** Every live trade has a sequence number. Each trade gets a verdict: `applied`, `late`, `duplicate`, `invalid` or `stale`. A trade updates high/low/volume always, open only if it is the earliest in its bar, and close only if it is the latest.
- **Why.** Out-of-order delivery gives the same bars as ordered delivery, and a test shuffles 300 trades with several seeds to prove it. Lightweight Charts throws `Cannot update oldest data` on an older update (#592); the maintainer's answer was "You can ignore these updates yourself".
- **Also.**
  - Lost messages (a seq jump) are tracked and reported, so the app can backfill.
  - History merges are idempotent, so a backfill can be repeated safely.
  - Memory for bars, ticks and seen sequence numbers is bounded.

### D6. A correction is a price change; a volume-only change is a silent fill

- **Choice.** When merged history changes a bar's prices, the bar is highlighted as corrected. When only volume changes, it updates silently.
- **Why.** The Twelve Data price stream has no trade sizes, so the server's periodic REST reconciliation fills in volume. Treating that as a correction would make every bar flash, which is noise rather than information.

## Product features (research first, then build)

### D7. Our focus: a chart you can trust while the feed misbehaves

The brief grades live updates, reconnects, duplicates, out-of-order data and missing intervals. Research showed these are the places where existing tools push work onto the app or hide problems (research.md). So we built the core reliably, then two features on top that existing tools lack:

### D8. Feature A: a data-trust layer

- **Missing intervals** appear as a hatched band with "N missing". Lightweight Charts' request to stop connecting lines over gaps has been open since 2021 (#699).
- **Stale feed.** "No updates for Ns" appears on the chart, and the last candle turns grey. We found no such indicator in Lightweight Charts or TradingView.
- **Lost messages** show "N updates lost, refilling" until the backfill lands.
- **Corrected bars** get a fading outline.
- **Heartbeats stop when the upstream dies,** so a dead Twelve Data connection shows as stale instead of looking healthy.

### D9. Feature B: the price path inside a candle

- **What.** Hovering or long-pressing a candle shows how price moved inside it. The path comes from trades when we have them, and from 1m bars inside a higher-timeframe candle otherwise.
- **Why.** We found no built-in equivalent. TradingView's workarounds (Bar Replay, Bar Magnifier, Pine's `request.security_lower_tf`) all need a lower timeframe.
- **Honesty.** The inset says which source it used, or "No intra-bar data".

### D10. Feature C: percent change from any chosen bar

Alt+click a bar, or use the button, to rescale the axis to percent change from that bar. Both Lightweight Charts and TradingView anchor percent mode at the first visible bar only (research.md).

### D18. One series, three ways to draw it; two ways to feed it live

- **Series.** The brief asks for "setting series". We keep one price series per chart and let you choose how it is drawn: candles, line or area of closes, with the volume pane on or off (`setSeries`). Data, update rules and scales are the same for all three, so the choice costs nothing in the core.
- **Not built.** Several series, overlays and indicators. Each needs its own scale rules and legend, and doing them well would have cost the reliability work.
- **Live input.**
  - `pushTrades` takes trades (order-independent).
  - `pushBars` takes whole-bar updates, which many exchange kline streams and test harnesses send. Each update replaces the bar at its time. An optional `seq` stops an older version from rolling a bar back.

Both give the same verdicts.

### D19. `describe()`: the chart, readable by machines

- **What.** A canvas is opaque to anything that is not a human eye. `describe()` returns what is on screen as plain JSON:
  - timeframe and visible range;
  - an OHLCV summary of the visible bars with the change in %;
  - the newest and the hovered bar;
  - gaps on screen;
  - feed health;
  - the percent anchor;
  - whether the view is at the live edge.
- **Who uses it.** An AI agent can answer "what is the chart showing?" without screenshots. A test harness can assert on it instead of pixels.
- **Data hygiene.** It returns a summary and copies, never the raw series or internal objects (tested).
- **Rejected.** An MCP server for agents to drive the stand. It is not a library feature, and its cost would come from the reliability work. Ready-made sentences for screen readers: that is the app's job, with its own language.

### Left out on purpose

- **Indicators and drawing tools.** They are broad but shallow, they would not be reliable in the time we had, and the brief rewards depth.
- **A range-measure tool.** TradingView already has Shift+click measure, so it would not be "missing".
- **WebGL.** Canvas 2D renders only the visible bars easily, and WebGL would add complexity without visible benefit here.

## Data sources

### D11. Two sources behind one contract: Twelve Data (live) and a simulation

- **Choice.**
  - The stand serves both. The simulation is reproducible and can break on demand. Live is real.
  - Both emit the same messages: sequence numbers are assigned by our server, and prices are decimal strings.
  - The chart does not know which source it is drawing.
- **Why.** Real data convinces; reproducible faults prove robustness. The first plan was simulation only, and it changed when real-data access was granted.

### D12. One upstream connection, fanned out

- **Choice.** The server holds exactly one WebSocket to Twelve Data for all symbols and fans it out to any number of browsers. History is fetched once and served from the server's cache.
- **Why.** The plan allows 3 connections per key, so a per-user connection would break at the fourth visitor. A test opens 10 clients and asserts 1 upstream connection. Another test asserts that a reconnect never opens a second one.
- **Also.** Client history requests cost no API credits (tested). The server reconciles with REST every 5 minutes.

### D13. The API key never reaches the browser

- **Choice.** The key lives in the server environment (`.env` locally, a secret variable in the deployment). It is sent in headers, never in URLs, because URLs end up in logs (tested).
- **Why.** Nothing in client-side code can be protected. We do not pretend otherwise, so the key is not there.
- **Without a key** Live is reported as unavailable with the reason, and the simulation keeps working. A judge without a key can still run everything.

### D14. Faults are per connection

- **Choice.** Fault toggles (duplicates, reordering, drops) and actions (disconnect, silence) travel on the visitor's own WebSocket and affect only that connection. "Trading halt" and "bar correction" change the shared simulated market, and the UI says so.
- **Why.** On a public link, a global fault switch would let one visitor break the demo for everyone, judges included.
- **Limits.** Max 200 browser connections (close code 1013 above that), and one fault action per second per connection.

## Touch on real phones

### D17. A pinned crosshair, and claiming our gestures explicitly

- **Pinned crosshair.**
  - **Before:** a long press showed the crosshair only while the finger was down, which makes reading values awkward.
  - **Now** (feedback from testing on a real phone): a long press pins the crosshair. After lifting, dragging moves it and does not scroll the page; a short tap removes it.
  - **Tested** with real touch pointer events in e2e.
- **Claiming our gestures.** Chrome on Android honoured `touch-action: pan-y`, but in Samsung Internet a pinch zoomed the whole page. Some browsers (Samsung Internet with forced zoom, iOS Safari) do not fully honour `touch-action`. So the chart also calls `preventDefault` on two-finger touch moves, on moves while the crosshair is pinned, and on iOS gesture events. A one-finger vertical swipe stays with the page.
- **Theme in browsers with their own dark mode (known limitation).**
  - **Symptom.** With Samsung Internet's own dark mode on, the page stays dark whatever theme is chosen, while the canvas chart follows the choice.
  - **Why.** The browser repaints the page's colours itself; the page's CSS and scripts do not see it.
  - **What we tried.** An explicit choice sets `<meta name="color-scheme" content="only light|dark">`, applied before the first paint. That is the standard opt-out, and it was not enough on the device. A forced reload after each change was also tried and rejected: it disrupts the user for an unconfirmed gain.
  - **Workaround.** Turn off the browser's dark mode, and the theme switch works as designed.
- **One inline script, on purpose.** The demo page has an 8-line script in `<head>` that applies the saved theme before the first paint; a module script runs too late and the page would flash the wrong theme. The library has no inline code. The cost is duplication with `applyThemeMode()` in `demo/main.ts`, and both places point at each other.

## Proving "no memory leaks"

### D16. Bounds, not hopes: structural soak tests plus GC-backed browser checks

- **Core.** A day of trades (86,400 at one per second) runs through the platform-free model with duplicates, timeframe switches and frames. The test asserts that every internal structure stays within its bound: bars at the cap, ticks, seen sequence numbers, the change log. Result: about 1.2 s for the whole day, worst single step about 0.5 ms.
- **Browser.** Measured through the DevTools protocol, with forced garbage collection before each reading:
  - **200 create → load (2000 bars) → destroy cycles.** Heap went from 1.6 to 1.7 MB, DOM nodes stayed at 30 and event listeners at 14.
  - **12 s of a live stream at 20× the brief's rate, with hover and zoom.** Heap went from 2.8 to 2.9 MB; frames p50/p95/p99 were 16.7/16.8/16.8 ms (steady 60 Hz).
- **The test was checked against real leaks.** With the interval left running in `destroy()`, it fails loudly: heap 4.3 → 56.8 MB, nodes 60 → 660, listeners 24 → 224. A test that cannot fail proves nothing.

## Packaging and deployment

### D15. One container: Nginx and the stand together

- **Choice.** A single image runs Nginx (it serves the demo and proxies `/api` and `/ws`) and the Node stand. A small Node entry point starts both and stops the container if either dies, so the platform restarts it instead of serving a half-working demo. Nginx listens on `$PORT`.
- **Why.**
  - The public link is hosted on Railway, which runs one container per service. Two services would make Nginx resolve the stand over Railway's private IPv6 DNS, a moving part we did not want hours before the deadline.
  - Locally, `docker compose up` runs the very same image.
- **Rejected.** Serving static files from Fastify. That needs an extra dependency, and our strict route rules (every route declares response schemas) do not fit binary files.
- **Hardening.**
  - Runs as the unprivileged `node` user.
  - Base images are pinned by digest.
  - The Nginx config is tested at build time.
  - Requests are rate-limited per IP on `/api`.
  - The API key comes from the platform's secret variables.

## What did not work the first time

1. **The order-independence test failed.** Without history, a late trade for an earlier minute was marked `stale`. A trade is now stale only before the history start or before bars dropped by the memory limit.
2. **Twelve Data timestamps are minute-aligned.** The docs do not say so; we found it on the real feed, where every price in a minute carried the same time. That would have collapsed the intra-bar path to one point. Inside the reported minute we now use the server's receive time.
3. **No volume on crypto prices.** The empty volume pane took 20% of the chart, so it is now shown only when there is volume.
4. **A global fault panel.** It was fine locally, but wrong for a public link (D14).
5. **The `.gitignore` rule `Test/` also hid `packages/chart/test`** on a case-insensitive file system. We noticed the commit had no tests; the rule is now anchored to the repo root.
6. **A Vite cache inside `packages/chart` made Vitest intermittently lose its runner.** We moved the build cache out of the package.
7. **A commit chain reported success while lint had failed,** because the output was piped through `grep`. Checks now use the real exit code before every commit.
8. **The first demo e2e test was too easy.** Trades already covered by loaded history also count as duplicates, so "duplicates > 0" passed without any fault. The test now measures the increase after enabling the fault.
9. **The first container crashed at start.** The build-time `nginx -t` ran as root and left a root-owned pid file that the unprivileged runtime could not overwrite. The entry point did its job and stopped the container instead of running half-broken. Fix: clean up after the test, then hand the directories to `node`.
10. **A `; true` at the end of a Dockerfile `RUN`** would also have swallowed a failed `npm ci`. We caught it in review before the first build and split the commands.
11. **Alt+click has no phone equivalent.** The mobile e2e run failed on the percent anchor, which was correct: there is no Alt on a phone. The touch path is a long-press (crosshair), then the "% from a bar" button. It now has its own e2e test with real touch pointer events.
12. **A false "bar corrected" on the public deployment.** After a reconnect, the backfill can carry the still-forming bar slightly ahead of the client, because a trade is still in flight. The core counted that catch-up as a price correction. Now, in a backfill, only closed bars can be corrections. Found by driving the deployed demo and reading its counters.
13. **Our first leak mutation was not a leak.** We removed the listener cleanup from `destroy()` and expected the leak test to fail; it passed. The listeners hang on the chart's root element, and `destroy()` detaches it, so the garbage collector frees both. What really keeps a destroyed chart alive is anything reachable from the window: timers, animation frames, observers. Mutating the interval proved the test catches that.
14. **A rare gap in the simulation.** If the stand starts in the last milliseconds of a minute, the first live trade lands in the next minute, and the current minute had no bar. A test caught it by chance. History now includes the current minute, and a test pins the race.
15. **Known issue: Vitest sometimes fails to load all test files on the first run after edits** ("failed to find the runner"); the immediate rerun passes. We moved one cache that made it frequent (item 6), but the rest is not explained yet. Every commit is gated on a full passing run.
16. **Zoom on 1d was stuck after zooming in** (found on a real device). Two causes: the bar-width ceiling equalled the zoom-out floor, and the fitted view did not survive older history arriving (see D3).
17. **TypeScript consumers could not see the types.** `package.json` pointed `types` at the `.ts` sources, and the `exports` map hid them. A throwaway consumer project got `Could not find a declaration file`. We now emit `.d.ts` files and map them in `exports`. Every build type-checks a consumer with both `bundler` and `node16` resolution. A deliberate wrong call marked `@ts-expect-error` proves the types are real, not `any`.
18. **Our first end-to-end correctness check was blind to deduplication bugs.** It ran duplicates, reordering, drops and a reconnect together, then compared the chart with the server. A planted bug (duplicates counted but still applied) passed: the reconnect backfill overwrote the corrupted bars with the server's truth. The check now has two stages. Drops and a reconnect are tested for recovery. Duplicates and reordering run in a stretch with no backfill at all (asserted), so the chart alone must get the bars right. The same planted bug now fails the comparison (volume 12,436.94 vs the server's 12,430.11) and three unit tests.
19. **Right after `createChart()` and `setHistory()`, `describe()` reported an empty screen.** The container size arrived only through `ResizeObserver`, a frame later. Found by the ES-module and iframe integration tests. The chart now measures its container synchronously at creation (no blank first frame either). The observer follows later changes, and in WebViews without it a manual `resize()` is available (tested).
