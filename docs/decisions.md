# Decisions log

Every significant choice made while building MarketLab Chart: what we picked, what we rejected, why, and what it cost us. The last section lists things that did not work the first time and how we found them.

Research behind the feature choices: [research.md](research.md). Porting the core to Flutter: [porting-flutter.md](porting-flutter.md).

## The short version

- **The bet.** The brief grades live data, edge cases, cleanup and portability, and research showed that this is exactly where existing tools push work onto the app (throwing on out-of-order updates, hiding gaps, no feed-age signal). So we chose depth over breadth: a small, strict core that is provably correct under a misbehaving feed, then three features built on that core that existing tools lack.
- **The shape.** A platform-free core (types → math → data → state) produces a plain `Frame`. A Canvas 2D renderer draws it, and an input layer turns gestures into core commands. `createChart()` wires them up. The layer directions, zero dependencies and the absence of DOM in the core are enforced by the compiler, lint and tests, not by convention.
- **The proof style.** Claims come with a test, and the important tests were checked by planting the bug they should catch (decisions D1, D16; items 13 and 18 below).

### Index

IDs follow the order in which decisions were made; sections group them by topic.

| | Decision | Section |
|---|---|---|
| D1 | Three layers; the core cannot reach the platform | Architecture |
| D2 | Zero runtime dependencies, no framework | Architecture |
| D3 | Index-based time axis measured from the last bar | Architecture |
| D4 | Timeframes aggregated in the core from 1-minute bars | Architecture |
| D5 | Explicit, order-independent update rules | Architecture |
| D6 | A correction is a price change; volume-only is a silent fill | Architecture |
| D7–D10 | Focus on trust; features A (data trust), B (inside a candle), C (percent from any bar) | Product features |
| D18 | One series, three ways to draw it; two ways to feed it live | Product features |
| D19 | `describe()`: the chart, readable by machines | Product features |
| D20 | Data hygiene; what cannot be protected on the client | Data sources |
| D11–D14 | Two data sources, one upstream connection, key on the server, per-connection faults | Data sources |
| D17 | Pinned crosshair; claiming touch gestures explicitly | Touch |
| D16 | Proving "no memory leaks" | Leaks |
| D15 | One container: Nginx and the stand | Deployment |
| | Decisions we reversed | below |
| | What did not work the first time | below |

### Every feature, and why it is there

| Feature | The pain or requirement behind it | Where it is proven |
|---|---|---|
| History + live trades with verdicts (`pushTrades`) | brief: live stream with duplicates and out-of-order data; LWC throws on older updates (#592) | order-independence property tests (shuffled trades, also with shared timestamps); checklist e2e: with no backfill, the visible range and every visible bar equal the server |
| Whole-bar live updates (`pushBars`) | kline feeds and test harnesses send bars, not trades | unit tests (replace, duplicate, rollback guard); e2e from a plain script |
| Backfill by merge (`mergeBars`, `seqGap`, `needOlder`) | brief: reconnects and missing data; LWC needs a full `setData` reload to prepend (#1341) | checklist e2e: drops + reconnect repaired; idempotency unit test |
| Timeframes 1m–1d from one base series | brief: timeframe switching; consistency across switches | checklist e2e: every timeframe's visible summary equals the server aggregation, and on 15m, 1h and 1d every visible bar does |
| Anchored zoom, pan that stays put, zoom-out floor | brief: scales consistent across zoom and pan; LWC fixed a time-scale jump during drag in 5.3.0 | time-scale unit tests; checklist e2e (anchor bar fixed, frame p95 under 34 ms asserted) |
| Crosshair with OHLC legend | brief: crosshair and hover inspection | checklist e2e: the bar under the pointer, cleared on leave |
| A. Data-trust layer (gaps, stale, lost, corrected) | LWC gap option open since 2021 (#699); no feed-age indicator found in LWC or TradingView | model tests; checklist e2e finds the 12-minute halt |
| B. Price path inside a candle | not built into TradingView or LWC; workarounds need a lower timeframe | model test; visible in the demo on 15m and above |
| C. Percent from any bar | LWC and TradingView anchor percent at the first visible bar only | model test; e2e on desktop (Alt+click) and touch (long-press + button) |
| Touch: pan, pinch, pinned crosshair | brief: touch and mobile; LWC took several releases to get touch right | e2e with synthetic touch pointer events (checked by disabling pinch); by hand on an Android phone |
| `setSeries` (candles, line, area, volume) | brief: "setting series" | e2e from a plain script; visual check |
| `describe()` | a canvas is opaque to agents, tests and assistive tech | unit tests (values, empty chart, no internal references); e2e |
| `destroy()` that leaves nothing | brief: clean up every listener, loop and timer | CDP leak tests, checked with a planted leak |
| Localization (en, ru, ar with RTL) | a requirement we were given for the demo; Arabic forces a right-to-left layout, which breaks UIs not built for it | e2e switches to Arabic: RTL with no sideways scroll |
| Keyboard (arrows pan, +/- zoom, End returns to now) | the chart is focusable, so it must work without a pointer | covered by the gap test (keyboard panning) |
| Light/dark theme | readability, and fitting the host app's look | demo check; the chart takes a full `Theme` object |
| `heartbeat()` | a quiet market is not a dead feed: the server can say "alive" without data, so "stale" means really stale | stand test: heartbeats only while the source is alive |
| `stats()`, `gapsInView()` | a harness or an ops dashboard can read what the chart handled (verdict counts, lost ranges) without pixels | the demo's counters panel; e2e assertions |
| Fault panel on the stand | the brief's demo criteria (reconnects, duplicates, out-of-order, gaps) need a way to cause them on purpose | stand tests: faults are per connection; WebSocket policy |

## Architecture

### D1. Three layers, and the core cannot reach the platform

- **Choice.** `packages/chart/src/core` holds data, update rules and scale math, and has no DOM. `render/` draws with Canvas 2D. `input/` turns pointer, wheel and keyboard events into core commands. The core outputs a plain `Frame` (numbers and arrays), and the renderer only draws that frame.
- **Why.** The brief asks for logic that ports to Flutter "without untangling spaghetti". A `Frame` is the contract a Flutter `CustomPainter` would consume. The core files map 1:1 to Dart classes.
- **How it is enforced** (not just promised):
  - the core compiles under its own `tsconfig.core.json` with `lib: ["es2025"]` and no DOM types, so `window` in the core is a compile error;
  - ESLint forbids browser globals and timers in the core, and forbids it importing `render/` or `input/`;
  - tests assert zero runtime dependencies and that every library import resolves inside `packages/chart/src`.

  We verified each guard by adding a violating file and watching it fail.
- **Rejected.**
  - *A single chart class mixing state and drawing,* as most libraries do. It is faster to write, but the brief grades portability.
  - *SVG or DOM elements instead of Canvas 2D.* Thousands of nodes per frame cost layout time on every update, and every price would sit in the DOM, which goes against the brief's data-hygiene criterion.
  - *WebGL.* See "Left out on purpose".

- **Layers inside the core (enforced).** The core is split into `math` (scales, aggregation, search: pure functions), `data` (the series store and derived timeframes) and `state` (the model that produces a `Frame`). A test resolves every import and allows only downward edges: types ← math ← data ← state ← render. Render may take only *types* from the core, and input knows nothing of the core. Planted violations were checked: a math module importing the store, and the renderer importing model code; both fail. Earlier, `aggregate.ts` imported a helper from the store, so math depended on data. That was found while preparing this split and fixed.
- **Lint vs test.** A lint rule that forbade more than one `../` (to keep imports inside the package) stopped making sense once the core had nested folders. The boundary test resolves real paths instead, so the rule was dropped rather than loosened.

### D2. Zero runtime dependencies, no framework

- **Choice.** The library is plain TypeScript. It builds to ESM (for bundlers) and IIFE (for a plain `<script>`, a WebView or a CMS page), 14.9 kB and 13.4 kB gzip (measured), with TypeScript declarations. Every build installs the package into a throwaway project and type-checks a consumer with two module resolutions.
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

- **Choice.** The core stores one base series, and 5m, 15m, 1h, 4h and 1d are views over it, rebuilt incrementally from the earliest changed bucket.
- **Why.**
  - Switching timeframe cannot show inconsistent candles, because there is one source of truth.
  - A live tick updates one place.
  - The intra-bar path (D9) is almost free.
  - Highcharts and amCharts aggregate client-side; Lightweight Charts appears to leave each timeframe to the app (not fully verified, research.md).
- **Trade-off.** Memory is bounded by a base-bar cap (50k bars by default). Coarse timeframes need deep 1-minute history.
- **History depth: 7 days.**
  - **What it gives:** about 7 daily and 40 four-hour candles.
  - **Live** loads it at start in three 5000-bar pages (`end_date` paging, 3 credits per symbol).
  - **The client** fills the view in 2000-bar pages.
  - **Rejected:** 30 days. It gives a better 1d view, but costs a slower start and about 2.5 MB of history to load on a phone.
  - **Alternative for longer ranges:** native coarse bars from the source.

### D5. Explicit, order-independent update rules

- **Choice.** Every live trade has a sequence number. Each trade gets a verdict: `applied`, `late`, `duplicate`, `invalid` or `stale`. A trade updates high/low/volume always, open only if it is the earliest in its bar, and close only if it is the latest.
- **Why.** Out-of-order delivery gives the same bars as ordered delivery, also when trades share a timestamp: ties are broken by `seq`. Two property tests shuffle the trades with several seeds to prove it: 300 trades with distinct times, and bursts of 5 trades per timestamp. The tie rule was added after an independent review pointed out the gap. Lightweight Charts throws `Cannot update oldest data` on an older update (#592); the maintainer's answer was "You can ignore these updates yourself".
- **Also.**
  - Lost messages (a seq jump) are tracked and reported, so the app can backfill.
  - History merges are idempotent, so a backfill can be repeated safely.
  - Memory for bars, ticks and seen sequence numbers is bounded.
- **Trade-off.** Sequence numbers older than the remembered window (10,000 by default) count as already covered: a very late re-delivery is treated as a duplicate rather than applied.
- **Alternatives considered.**
  - *Reject late updates* (what LWC does). Simplest, but the app then has to reorder, which is the job the brief gives the library.
  - *A reorder buffer* that waits N ms before applying. It adds latency to every trade and still fails for anything later than N.
  - *Replace the bar on every trade.* Wrong when trades arrive out of order.

  The chosen rule (open from the earliest, close from the latest) is order-independent with no waiting.

### D6. A correction is a price change; a volume-only change is a silent fill

- **Choice.** When merged history changes a bar's prices, the bar is highlighted as corrected. When only volume changes, it updates silently.
- **Why.** The Twelve Data price stream has no trade sizes, so the server's periodic REST reconciliation fills in volume. Treating that as a correction would make every bar flash, which is noise rather than information.
- **Trade-off.** A genuine correction that changes only the volume is not highlighted.
- **Alternatives considered.**
  - *Highlight every changed bar.* That was the first rule. While wiring Twelve Data we saw that every REST reconciliation changes the volume of every live-built bar, so it would have flashed constantly. We changed it before it shipped.
  - *Never highlight.* That hides real corrections, which feature A exists to show.

## Product features (research first, then build)

### D7. Our focus: a chart you can trust while the feed misbehaves

The brief grades live updates, reconnects, duplicates, out-of-order data and missing intervals. Research showed these are the places where existing tools push work onto the app or hide problems (research.md). So we built the core reliably, then three features on top that existing tools lack (A, B, C below):

### D8. Feature A: a data-trust layer

- **Missing intervals** appear as a hatched band with "N missing". Lightweight Charts' request to stop connecting lines over gaps has been open since 2021 (#699).
- **Stale feed.** "No updates for Ns" appears on the chart, and the last candle turns grey. We found no such indicator in Lightweight Charts or TradingView.
- **Lost messages** show "Updates lost: N, refilling" until the backfill lands.
- **Corrected bars** get a fading outline.
- **Heartbeats stop when the upstream dies,** so a dead Twelve Data connection shows as stale instead of looking healthy.
- **Alternatives considered.**
  - *Time-based x axis,* so gaps show as empty space. Rejected because weekends and halts would then dominate the screen (D3).
  - *A connection-status dot only* (what most apps do). It says the socket is open, not that data is flowing, and the gap between the two is exactly what misleads traders.

### D9. Feature B: the price path inside a candle

- **What.** Hovering or long-pressing a candle shows how price moved inside it. The path comes from trades when we have them, and from 1m bars inside a higher-timeframe candle otherwise.
- **Why.** We found no built-in equivalent. TradingView's workarounds (Bar Replay, Bar Magnifier, Pine's `request.security_lower_tf`) all need a lower timeframe.
- **Honesty.** The inset says which source it used, or "No intra-bar data".
- **Alternatives considered.**
  - *Switch to a lower timeframe on click.* That loses the context the user was looking at.
  - *Store every tick forever.* Unbounded memory. Ticks are kept for recent bars only, and older bars use 1-minute bars.

### D10. Feature C: percent change from any chosen bar

Alt+click a bar, or use the button, to rescale the axis to percent change from that bar. Both Lightweight Charts and TradingView anchor percent mode at the first visible bar only (research.md).

- **Alternatives considered.**
  - *A range-measure tool* (drag to see change %). TradingView already has it (Shift+click), so it would not be "missing", and we dropped it after research.
  - *Plain click to anchor.* Clicking is too easy to do by accident while panning, hence Alt+click, and on touch a long-press followed by the button.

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
- **Alternatives considered.**
  - *Live only.* Faults cannot be reproduced on demand, and the demo depends on market hours and the network.
  - *Recorded live data replayed.* Realistic, but still not breakable on demand, and it would take time we spent on correctness.

### D12. One upstream connection, fanned out

- **Choice.** The server holds exactly one WebSocket to Twelve Data for all symbols and fans it out to any number of browsers. History is fetched once and served from the server's cache.
- **Why.** The plan allows 3 connections per key, so a per-user connection would break at the fourth visitor. A test opens 10 clients and asserts 1 upstream connection. Another test asserts that a reconnect never opens a second one.
- **Also.** Client history requests cost no API credits (tested). The server reconciles with REST every 5 minutes.
- **Alternatives considered.**
  - *Browser connects to Twelve Data directly.* That breaks at 3 viewers and exposes the key (D13).
  - *One upstream connection per symbol.* That uses the 3-connection budget on 3 symbols.

### D13. The API key never reaches the browser

- **Choice.** The key lives in the server environment (`.env` locally, a secret variable in the deployment). It is sent in headers, never in URLs, because URLs end up in logs (tested).
- **Why.** Nothing in client-side code can be protected. We do not pretend otherwise, so the key is not there.
- **Without a key** Live is reported as unavailable with the reason, and the simulation keeps working. A judge without a key can still run everything.
- **Alternative considered.** *Key in the URL* (`?apikey=`), as the Twelve Data docs show first. Rejected: URLs end up in proxy and server logs, and Twelve Data also accepts the key in a header.

### D14. Faults are per connection

- **Choice.** Fault toggles (duplicates, reordering, drops) and actions (disconnect, silence) travel on the visitor's own WebSocket and affect only that connection. "Trading halt" and "bar correction" change the shared simulated market, and the UI says so.
- **Why.** On a public link, a global fault switch would let one visitor break the demo for everyone, judges included.
- **Limits.** Max 200 browser connections (above that, HTTP 503 before the WebSocket upgrade), and one fault action per second per connection.
- **Alternatives considered.**
  - *A global fault switch over HTTP.* That was the first version, and it is wrong for a public link.
  - *Per-visitor state keyed by a cookie.* More moving parts than putting the controls on the socket the faults apply to.

### D20. Data hygiene: prevent accidental exposure, and say plainly what cannot be protected

- **Choice.**
  - Raw series stay inside the `createChart()` closure, never on `window` and never in the DOM: the chart is pixels on a canvas.
  - The API hands out summaries and copies only.
  - Tests check all of this on the live demo page, deep-scanning `window` and the whole DOM. A planted `window.__debugBars` fails the check.
- **Found by the scan.** The demo's inline theme script created a global `m` (only a theme name, but a global). It is now wrapped, and the test asserts that the page adds no globals at all.
- **Honesty.**
  - Client-side code cannot hide data from the person running it: DevTools, debuggers, canvas readback and extensions all see it.
  - The README says so and names what does protect data: server-side authentication, entitlements, rate limits and delayed data.
  - The one secret we have, the API key, therefore never reaches the client (D13).
- **Alternatives considered.**
  - *Obfuscating or encrypting the data in the browser.* The key to decrypt would have to ship to the same browser, so it only adds cost and a false sense of safety.
  - *Rendering prices as DOM text for accessibility.* `describe()` gives machine-readable access without putting the series into the DOM.

## Touch on real phones

### D17. A pinned crosshair, and claiming our gestures explicitly

- **Pinned crosshair.**
  - **Before:** a long press showed the crosshair only while the finger was down, which makes reading values awkward.
  - **Now** (feedback from testing on a real phone): a long press pins the crosshair. After lifting, dragging moves it and does not scroll the page; a short tap removes it.
  - **Tested** in e2e with synthetic touch pointer events in an emulated phone viewport (the gesture logic, not the browser's own gesture handling), and by hand on an Android phone.
- **Claiming our gestures.** Chrome on Android honoured `touch-action: pan-y`, but in Samsung Internet a pinch zoomed the whole page. Some browsers (Samsung Internet with forced zoom, iOS Safari) do not fully honour `touch-action`. So the chart also calls `preventDefault` on two-finger touch moves, on moves while the crosshair is pinned, and on iOS gesture events. A one-finger vertical swipe stays with the page.
## Proving "no memory leaks"

### D16. Bounds, not hopes: structural soak tests plus GC-backed browser checks

- **Core.** A day of trades (86,400 at one per second) runs through the platform-free model with duplicates, timeframe switches and frames. The test asserts that every internal structure stays within its bound: bars at the cap, ticks, seen sequence numbers, the change log. It also asserts that the whole day takes under 5 s. Measured on the development laptop: about 1.2 s, worst single step about 0.5 ms.
- **Browser.** Read through the DevTools protocol, with forced garbage collection before each reading. Asserted: heap growth under 3 MB, DOM nodes within +5, listeners not above the start, frame p95 under 34 ms. Measured on the development laptop:
  - **200 create → load (2000 bars) → destroy cycles.** Heap went from 1.6 to 1.7 MB, DOM nodes stayed at 30 and event listeners at 14.
  - **12 s of a live stream at 20× the brief's rate, with hover and zoom.** 300 trades were applied (asserted: more than 200). Heap went from 2.9 to 3.0 MB; frames p50/p95/p99 were 16.7/16.7/16.8 ms (steady 60 Hz on that machine). The first version of this test advanced its fake clock by 1 s per trade. After the future-timestamp rule (item 22) most of its trades were rejected, so it measured almost nothing; a reviewer caught it, and it now uses real time and asserts how many trades were applied.
- **The test was checked against real leaks.** With the interval left running in `destroy()`, it fails loudly: heap 4.3 → 56.8 MB, nodes 60 → 660, listeners 24 → 224. A test that cannot fail proves nothing. (Those baselines are higher than the clean run's because the 10 warm-up charts already leaked under the planted bug.)
- **Alternative considered.** *Watch heap size over a long run.* Noisy (GC timing) and slow to show small leaks. Structural bounds plus forced-GC DOM and listener counters give a clear yes or no in seconds.

## Demo app notes

- **Theme in browsers with their own dark mode (known limitation).**
  - **Symptom.** With Samsung Internet's own dark mode on, the page stays dark whatever theme is chosen, while the canvas chart follows the choice.
  - **Why.** The browser repaints the page's colours itself; the page's CSS and scripts do not see it.
  - **What we tried.** An explicit choice sets `<meta name="color-scheme" content="only light|dark">`, applied before the first paint. That is the standard opt-out, and it was not enough on the device. A forced reload after each change was also tried and rejected: it disrupts the user for an unconfirmed gain.
  - **Workaround.** Turn off the browser's dark mode, and the theme switch works as designed.
- **Alternatives considered for touch.**
  - *`touch-action: none`* (what LWC documents). Every gesture belongs to the chart, but the page can no longer be scrolled over it, which traps users on phones.
  - *Long-press shows the crosshair only while held.* That was the first version; it is hard to read with a finger covering the chart.
- **One inline script, on purpose.** The demo page has a short script in `<head>` (about 20 lines with comments) that applies the saved theme before the first paint; a module script runs too late and the page would flash the wrong theme. The library has no inline code. The cost is duplication with `applyThemeMode()` in `demo/main.ts`, and both places point at each other.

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

## Decisions we reversed

Choices we made, used, and then changed, with the reason.

| First decision | Changed to | Why |
|---|---|---|
| React + Tailwind + Lightweight Charts (the initial stack) | plain TS + CSS, our own renderer | the brief forbids third-party charting libraries and heavy frameworks |
| Simulation as the only data source | Twelve Data live + simulation (D11) | real-data access was granted; the simulation stays for reproducible faults |
| One global fault switch over HTTP | faults per connection over the visitor's socket (D14) | a public link would let one visitor break the demo for everyone |
| Every changed bar highlighted as corrected | price changes only; volume refills silent (D6) | REST reconciliation refills the volume of every live bar, so they would have flashed constantly (changed before shipping) |
| Crosshair only while the finger is down | pinned by long-press, tap to remove (D17) | testing on a real phone: values are hard to read under a finger |
| Alt+click as the only way to set the percent anchor | also long-press + button (D10) | phones have no Alt; caught by the mobile e2e run |
| Timeframe buttons and settings in the header | timeframes above the chart, language and theme in a settings dialog | testing on a phone: the header wrapped, and the buttons were far from the chart |
| Maximum bar width 64 px | 200 px, with the start view and the zoom-out floor from one formula (D3) | zoom was locked on 1d with a week of data |
| 2 days of history (30 days also considered) | 7 days (D4) | with 2 days of data, 1d had only 3 candles to show; 30 days cost start time and about 2.5 MB on a phone |
| Reload the page after a theme change in Samsung Internet | dropped, documented as a known limitation | it disrupts the user for an unconfirmed gain |
| Nginx and the API in two containers (the earlier sandbox) | one container (D15) | Railway runs one container per service; cross-service DNS was a risk near the deadline |
| A lint rule limiting `../` depth | a test that resolves real import paths | the core got nested layers; the rule became wrong, and the test is exact |
| `aggregate.ts` sharing a helper with the store | a pure `math/search.ts` | math depended on data; found while making layers explicit (D1) |
| An MCP server for AI agents (considered) | `describe()` only (D19) | not a library feature; time was better spent on correctness |

## What each level of test can and cannot catch

- **Unit property tests** (shuffled trades, shared timestamps, merges) are where the update rules are proven. Planted bugs in the open/high/close rules for late trades were caught there (2 failing tests each).
- **The end-to-end checklist** proves the whole chain: stand, socket, client and chart, compared with the server range by range and bar by bar. It caught a planted "duplicates counted but applied" bug. It did not catch planted bugs in the late-trade open and high rules. At one trade per second with reordering in batches of 3, a late trade rarely sets a bar's open or high in a 15-second run. So we do not claim the e2e run catches every possible bar corruption; the property tests cover that.

## Independent review (five reviewers with no context)

Late in the day we ran five independent reviews with no context: core, rendering/input/API, the stand's security, the demo's UX and accessibility, and a judge reading the brief. Most findings were real, and all were fixed with tests, except where noted.

- **Correctness.**
  - A float-noise price range could hang the frame in the tick loop.
  - Every live update fully re-aggregated higher timeframes when history did not start on a bucket boundary.
  - The percent anchor showed "%" on plain prices after a timeframe switch.
  - Equal timestamps made open/close order-dependent (item 20).
  - The visible range included an off-screen bar on each side.
- **Feed health.**
  - Duplicates counted as "the feed is alive". After a server restart (sequence numbers reset) the chart froze with no stale badge. Now only new data counts, and the client reloads history when the server's sequence goes backwards.
  - Trades from the future are rejected.
- **Deployment.**
  - A crashed stand exited with code 0, so Railway would not restart it; verified fixed by killing the stand in the container.
  - Live data stayed off after one 429 until a restart.
  - An upstream that accepts and drops would have been reconnected every second.
- **Public-demo abuse.** Per-IP socket limits in Nginx; an Origin check; slow-client and flood guards; cooldowns on shared simulation actions. Trade-off: Nginx trusts `X-Forwarded-For` from any source, because Railway's proxy addresses are not documented; otherwise all viewers could look like one address. Round 2 made it take the rightmost entry (the one Railway's edge appends), so a forged header no longer dodges the limit. This assumes exactly one proxy hop, which we could not verify.
- **API honesty.**
  - The crosshair event handed out the internal bar; now a copy.
  - Some methods did not throw after `destroy()`; now all do.
  - Line and area modes drew across gaps.
  - The stale grey hit the last visible bar instead of the newest one.
  - Date labels used UTC midnight instead of the display time zone.
- **Demo.**
  - It could stay on "Connecting" forever if the first request failed.
  - Accessibility: the status was not a live region; contrast was too low in two places; the counters were rebuilt every 500 ms.
- **Not fully proven.**
  - The fix for a one-frame blank canvas on resize: canvas resize now draws immediately, but the test can only show that no blank canvas remains, not that one frame never flashed.
  - In one run of three e2e files in parallel, the duplicate-count test saw 1 duplicate where it expected 2 or more. It passed alone and in two full checks afterwards; we note it as possibly load-sensitive.

## Independent review, round 2

A second round of five fresh reviewers checked the round-1 fixes. Two of our fixes had caused regressions:
- **The stream benchmark.** The future-timestamp rule made it measure rejected trades (see D16).
- **The "% from a bar" button stayed pressed after a symbol switch.** History reset the anchor without the `anchor` event.

New real bugs:
- **A remote crash of the stand.** An over-capacity socket was closed before its error handler existed. Now over-capacity requests get HTTP 503 before a WebSocket exists.
- **The pointer picked the neighbouring bar** on the left half of each candle.
- **A redraw loop at 60 fps** after a correction followed by an empty history.
- **A long-press on an axis** pinned an invisible crosshair that blocked page scroll.
- **Two charts synced through `anchor` recursed.**
- **A narrower screen kept a bar width above the new maximum.** Zooming in then zoomed out.
- **No "No updates" badge when no live event ever arrived.** The feed clock now starts at `setHistory`.
- **A failed symbol stayed without history** when the next one loaded.
- **Docs.** Per-IP limits were bypassable with a forged header (Nginx now takes the rightmost `X-Forwarded-For` entry, and the limit is generous in case viewers share an address). Touch tests were overstated as "real", and some numbers were stale.

All are fixed with tests.

The smaller round-2 items were fixed afterwards. Library and stand changes have tests; the demo client's reload and retry paths below are not covered by a test of their own:
- **Restart detection.** The stand sends a boot id (new on every start) and its clock when a client subscribes. The demo reloads history when the boot id changes, so a restart is caught even when the new sequence has already passed the old one (a tab asleep for hours). Tested on the stand side (boot id stable per start, new on restart).
- **A tab asleep for more than a day.** A backfill page that comes back full does not reach the present; the demo now reloads instead of merging, which would have left a hole.
- **A device clock that runs behind.** Live trades looked "from the future" and were rejected. `heartbeat(serverTime)` corrects for the device clock; an absurd server time is ignored.
- **Plain-JS callers.** `null` or a non-object trade or bar gets the verdict `invalid` instead of a thrown error.
- **The price axis** was sized from the last bar only, so labels of older, pricier history or with the "%" suffix could be clipped. It now also grows to fit the labels actually on screen; it only grows until the next layout, so it cannot oscillate.
- **Cost per frame and per trade.** The highlight of corrected bars was computed as corrections times visible bars; now one pass. The lost-update count no longer sorts on every frame, and the `seqGap` check sorts only when the missing set changed.
- **Demo.** The test hook (`?e2e`) is no longer in the production build: the e2e tests run against a separate `--mode e2e` build, and `npm run check` fails if the hook string appears in the production bundle. The "% from a bar" button stays in the keyboard order with `aria-disabled` and a hint read by screen readers, and its label names the bar it will use. `/api/sources` is retried with backoff and never overrides a source the visitor already picked. Control borders on the page background now meet 3:1 contrast. The button behaviour is in the demo e2e test.
- **A boundary test was vacuous for nested files.** "Core does not import rendering" matched only `../render`; it now resolves every import path.

## Independent review, round 3

Five fresh reviewers again. Scores: core 7, rendering and API 7, server and deployment 6, demo 8; the judge gave 8, 7.5, 8.5, 7, 9 and 9 for the six criteria of the brief. Fixed (the library changes and the crash fix with tests; the outage reconcile and the demo's retries without a test of their own):
- **A remote crash, again in the upgrade path.** A request target such as `//a:b/../ws` made `new URL()` throw in a raw listener outside the framework's error handling, and the process died; six such requests would have used up the platform's restarts. Fixed first and deployed on its own: a plain path comparison and a catch-all that drops only that socket. The regression test fails on the old code.
- **A backfill could erase live trades.** A history snapshot taken at seq 4 replaced the forming bar after trade 5 had already reached it; trade 5 counted as seen, so it was lost for good. Trades newer than the snapshot are now replayed on top of it.
- **`pushTrades([null])` still threw.** Our round-2 guard sat in the series, but the model read `t` first. Now both layers return `invalid`.
- **The percent anchor drifted with timeframes.** 1m to 1h to 1m left it on the hour bar. The chart now keeps the time the user chose and re-aligns it per timeframe. A NaN anchor made two synced charts recurse; it now means "off".
- **Prices printed with the axis step.** EUR/USD at 1.08357 showed as 1.1 in percent mode. OHLC and the last price now use the instrument's own precision.
- **Smaller ones.** `lastSeq: null` or `NaN` broke gap tracking; future bars in history became the newest bar; a corrected bar kept drawing its removed prints as the intra-bar path; the 1d crosshair label used local time under a UTC axis; gap labels overlapped; the axis stayed wide after returning to the live edge; `setOptions({ labels })` dropped earlier labels; modifier-clicks on the price axis anchored the last bar; at most 1,000 corrections are highlighted at once, so frame cost stays bounded.
- **Screen readers** now hear feed-health changes (stale, lost messages) through a status region next to the canvas, announced once per change.
- **Server.** An upstream outage longer than 30 minutes left a permanent hole in live history (the reconnect reconcile kept only bars before the last live one); it now keeps every closed minute it fetches (the last two hours; a longer outage still leaves an older hole until the next restart). Halts and corrections have longer shared cooldowns, so one visitor cannot keep the simulation halted most of the time. Railway may restart the container 10 times instead of 5.
- **Demo.** A failed reload after a server restart is retried (otherwise the chart froze while looking live); failed backfills are retried; `/api/sources` is re-checked while live data is off; the status region is written only on change; `embed.html` exposes its chart for tests only with `?e2e`; contrast of the status dot, the settings dialog edge and the dimmed % button.
- **Docs.** Stale sizes, line counts, a close code and a test title were corrected; the `./core` export had types but no code and was removed; the README now says how to use the library outside this repo and gives the reconnect recipe the demo follows.

Not fixed, by choice or for lack of time:
- a single absurd sequence number is trusted (README, Known limitations);
- connections have no maximum lifetime, so a few addresses could hold all 200 slots; the per-IP limit assumes exactly one proxy hop in front of Nginx, which we could not verify;
- a live symbol that stops ticking while the upstream connection stays healthy keeps showing as live;
- keyboard users cannot point at a bar, so the % button stays unavailable for them;
- `research.md` covers Lightweight Charts and TradingView in depth and the other tools only briefly;
- the resize and timeframe e2e tests do not yet assert that the visible range survives.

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
15. **Vitest intermittently failed to load every test file** ("failed to find the runner"). Root cause, found late in the day: Vite's dependency cache held a pre-bundled copy of `vitest` itself, so test files imported a second instance. Clearing the cache fixed it every time. `npm test` first cleared one cache folder, which turned out not to be enough (item 23). Every commit was gated on a full passing run throughout.
16. **Zoom on 1d was stuck after zooming in** (found on a real device). Two causes: the bar-width ceiling equalled the zoom-out floor, and the fitted view did not survive older history arriving (see D3).
17. **TypeScript consumers could not see the types.** `package.json` pointed `types` at the `.ts` sources, and the `exports` map hid them. A throwaway consumer project got `Could not find a declaration file`. We now emit `.d.ts` files and map them in `exports`. Every build type-checks a consumer with both `bundler` and `node16` resolution. A deliberate wrong call marked `@ts-expect-error` proves the types are real, not `any`.
18. **Our first end-to-end correctness check was blind to deduplication bugs.** It ran duplicates, reordering, drops and a reconnect together, then compared the chart with the server. A planted bug (duplicates counted but still applied) passed: the reconnect backfill overwrote the corrupted bars with the server's truth. The check now has two stages. Drops and a reconnect are tested for recovery. Duplicates and reordering run in a stretch with no backfill at all (asserted), so the chart alone must get the bars right. The same planted bug now fails the comparison (volume 12,436.94 vs the server's 12,430.11) and three unit tests.
19. **Right after `createChart()` and `setHistory()`, `describe()` reported an empty screen.** The container size arrived only through `ResizeObserver`, a frame later. Found by the ES-module and iframe integration tests. The chart now measures its container synchronously at creation (no blank first frame either). The observer follows later changes, and in WebViews without it a manual `resize()` is available (tested).
20. **Equal timestamps broke order-independence** (found by an independent review of this document). Open and close were picked by time alone, so trades sharing a millisecond were ordered by arrival. Ties are now broken by `seq`. A burst property test failed with the old rule and passes with the new one.
21. **Two lookups per frame scanned the whole history** (the gap position and the percent anchor), although only visible bars are drawn. They now use binary search, and the "frame cost does not grow with history" test includes a gap and an anchor.
22. **Our own fix broke our own benchmark.** Rejecting trades more than 2 minutes in the future was right, but the browser stream test fed a fake clock that ran 20 times faster than real time, so after about 6 s everything it sent was rejected and the 60 Hz figure measured an idle chart. A second independent review caught it. The test now uses real time and asserts the number of applied trades.
23. **The Vitest cache, again.** Clearing one cache folder was not enough. The stale copy of `vitest` could live in either of two other cache folders. `npm test` now clears all three.
24. **And again, without a cache to blame.** Late in the day the same "failed to find the runner" error came back in one shell (Git Bash) even with all three caches deleted, while the same command in PowerShell passed every time. We did not find the cause. The full check was run from PowerShell; every commit is still gated on a full passing run.
