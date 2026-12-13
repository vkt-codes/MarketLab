# Porting MarketLab Chart to Flutter

The core was written to be translated, not rewritten. This page lists what moves to Dart unchanged, what is rewritten for Flutter, and the one contract between them.

## Layers

```
 app (WebSocket, HTTP)            platform-specific
        |  setHistory / pushTrades / pushBars / mergeBars
        v
 +------------------------- core (no DOM, ~1,500 lines) ---------------------+
 | types   plain data: Bar, Trade, BarUpdate, Gap, verdicts                  |
 | math    TimeScale, PriceScale, aggregate(), findGaps(), lowerBound()      |
 | data    Series (store + update rules), TimeframeView (derived timeframes) |
 | state   ChartModel: view state -> frame(now) -> Frame (plain data)        |
 +---------------------------------------------------------------------------+
        |  Frame (numbers, strings, booleans, arrays: nothing else)
        v
 render  Canvas 2D painter          <- rewritten: Flutter CustomPainter
 input   pointer/wheel/keys -> pan(), zoom(), setPointer()
                                    <- rewritten: GestureDetector / Listener
 index   createChart(): wires it, owns timers and the ResizeObserver
                                    <- rewritten: a StatefulWidget
```

Each layer depends only on the ones above it. A test enforces this (`packages/chart/test/boundaries.test.ts`): a lower layer importing a higher one fails the build, and so does the renderer importing core code instead of core types.

## What ports one-to-one

| TypeScript | Dart | Notes |
|---|---|---|
| `core/types.ts` (`Bar`, `Trade`, `BarUpdate`, `Gap`, `TradeVerdict`) | immutable classes or records; `enum TradeVerdict` | times are `int` UTC milliseconds; prices are `double` |
| `core/math/search.ts` | top-level `lowerBound` | binary search |
| `core/math/aggregate.ts` | top-level `aggregate()`, `findGaps()` | pure functions |
| `core/math/time-scale.ts` | `class TimeScale` | index-based axis measured from the last bar; zoom anchor; zoom-out floor |
| `core/math/price-scale.ts` | `class PriceScale` | auto-fit, percent anchor, nice ticks |
| `core/data/series.ts` | `class Series` | update rules: duplicates, late trades, seq gaps, merges, bounded memory |
| `core/data/timeframe-view.ts` | `class TimeframeView` | incremental aggregation |
| `core/state/model.ts` | `class ChartModel` | produces `Frame`; `describe()` |

What makes this mechanical:

- **No platform calls.** The core compiles with `lib: ["es2025"]` only (`tsconfig.core.json`), and ESLint forbids `window`, `document`, timers and `performance` there. Time comes in as a parameter (`frame(now)`, `applyTrade(trade, now)`), so the Dart version is testable with a fake clock, as the TypeScript one is.
- **No inheritance, no decorators, no reflection.** Classes with fields and methods, plus plain objects.
- **Explicit rules.** Every update rule is a few lines with a comment, and each is covered by a unit test that can be translated along with it (`packages/chart/test/core.test.ts`).

## The contract: `Frame`

`ChartModel.frame(now)` returns everything a painter needs, already in pixels:

| Field | Meaning |
|---|---|
| `plot {x, y, w, h}`, `volumeTop`, `spacing` | layout of the plot area and bar spacing |
| `candles[] {x, o, h, l, c, v, up, revised}` | x of the bar centre; y of open/high/low/close; volume bar height; a 0..1 highlight for corrected bars |
| `gaps[] {x, missing, from, to}` | where to draw a missing-interval band and its count |
| `priceTicks[] {y, value}`, `priceDecimals`, `timeTicks[] {x, t, day}` | axis labels |
| `last {y, price, up}`, `stale`, `staleMs`, `lostUpdates` | last price line and feed-health badges |
| `percent`, `anchor {x, price}` | percent mode and its anchor line |
| `crosshair {x, y, price, bar, path}` | crosshair, the hovered bar and its intra-bar path |

A unit test runs the model in Node, where no DOM exists. It checks that a full frame survives `JSON.stringify`/`parse` unchanged and holds only finite numbers, strings, booleans, arrays and plain objects. So the frame can be produced in one runtime and painted in another.

## What is rewritten for Flutter

| Web | Flutter | Size today |
|---|---|---|
| `render/canvas.ts`: draws a `Frame` with Canvas 2D | `CustomPainter.paint(canvas, size)` drawing the same `Frame` with `Canvas.drawRect`, `drawLine`, `drawPath`, `TextPainter` | ~610 lines |
| `input/pointer.ts`: pointer, wheel and keyboard events, including long-press pin and pinch | `GestureDetector` (`onScaleUpdate` for pinch and pan, `onLongPressStart`) calling `model.pan()`, `model.zoom()`, `model.setPointer()` | ~220 lines |
| `index.ts`: `createChart()`, `ResizeObserver`, `requestAnimationFrame`, the stale timer, events, and some policy a port must copy (seq-gap event de-duplication, older-history throttling, axis re-layout) | a `StatefulWidget`: `LayoutBuilder` for size, `Ticker` instead of rAF, `Timer.periodic` for staleness, streams or callbacks for events | ~450 lines |

Text formatting uses `Intl` on the web and the `intl` package in Flutter; the labels are already passed in as data.

## Not done

We have not written the Dart version, so its effort is an estimate, not a measurement. What we can show today:

- the core runs without a browser: every unit test runs it in Node;
- its dependencies point one way: the layer test;
- the painter needs nothing but plain data: the `Frame` test.
