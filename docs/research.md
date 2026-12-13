# Research: where existing charting tools create friction

Compiled on 2026-12-13 from official docs, release notes and GitHub issues of TradingView, Lightweight Charts, Highcharts Stock, amCharts 5, ECharts, uPlot and D3. It drove the feature choices in [decisions.md](decisions.md). Key links were re-opened and checked on the same day; claims we could not confirm are marked "not verified".

## Live updates

- **Lightweight Charts: updates must be in time order.** `update()` requires the new item's time to be greater than or equal to the latest one ([ISeriesApi docs](https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ISeriesApi)). An older update throws "Cannot update oldest data"; the issue was closed in 2020 with the maintainer's advice "You can ignore these updates yourself" ([#592](https://github.com/tradingview/lightweight-charts/issues/592)).
- **Lightweight Charts: prepending history means a full reload.** You merge older bars into your own copy and call `setData()` with everything ([discussion #1341](https://www.github.com/tradingview/lightweight-charts/discussions/1341)).
- **TradingView Charting Library rejects bad order outright.** Out-of-order and duplicate bars are errors ("time violation", "data must have unique times"), per [Datafeed issues](https://www.tradingview.com/charting-library-docs/latest/connecting_data/Datafeed-Issues).
- **Others have shipped leak fixes for live updates.** amCharts 5 and Highcharts Stock changelogs list fixes for leaks under live updates (grouped items on regroup; listeners on update).

**Our answer:** defined verdicts for duplicate, late, stale and invalid trades; order-independent bar building; idempotent merges (decisions D5).

## Gaps, stale feeds, reconnects

- **Lightweight Charts has no gap option.** "Do not connect a line across a data gap" has been requested since 2021 ([#699](https://github.com/tradingview/lightweight-charts/issues/699)). Gaps exist only as explicit whitespace items.
- **TradingView Charting Library leaves reconnects to the app.** It does not reconnect by itself: the app calls `resetCache`/`resetData` ([Datafeed issues](https://www.tradingview.com/charting-library-docs/latest/connecting_data/Datafeed-Issues)).
- **No feed-age indicator found.** We found no built-in indicator of how old the live data is in either TradingView or Lightweight Charts (absence of evidence, checked in their docs and release notes).

**Our answer:** the data-trust layer, with visible gaps, stale-feed and lost-update badges and highlighted corrections, plus backfill by merge (D5, D12).

## Mobile and touch

- **Lightweight Charts took several releases to get touch right.** The crosshair did not work on touch until 3.1.2, and touch-scroll fixes continued up to 4.1.1 ([release notes](https://tradingview.github.io/lightweight-charts/docs/release-notes)). The docs suggest `touch-action: none`, which blocks page scroll over the chart.
- **uPlot has no built-in drag panning** ([README](https://github.com/leeoniya/uPlot)).

**Our answer:** `touch-action: pan-y`, so a vertical swipe still scrolls the page. A horizontal swipe pans, a pinch zooms, and a long-press pins the crosshair until a tap.

## Timeframes

- **Some libraries aggregate on the client.** Highcharts Stock groups points by available pixel width, with OHLC approximation for candles ([data grouping](https://www.highcharts.com/docs/stock/data-grouping)). amCharts 5 does the same.
- **Lightweight Charts expects the app to supply each timeframe** (not fully verified).

**Our answer:** aggregation in the core from one base series (D4).

## Features we checked for

| Capability | TradingView / Lightweight Charts | Ours |
|---|---|---|
| Stale-feed indicator | not found | yes (A) |
| Missing intervals marked | whitespace only (LWC) | yes (A) |
| Price path inside a candle without switching timeframe | not found; workarounds need lower-timeframe data | yes (B) |
| Percent scale from a chosen bar | first visible bar only | yes (C) |
| Range measure | TradingView has Shift+click | left out |

## Bundle size (gzip, approximate)

| Library | Size |
|---|---|
| Lightweight Charts 5.x | ~60 kB (TanStack comparison; not re-verified: Bundlephobia rate-limited our check) |
| uPlot | ~22 kB |
| Highcharts | ~100 kB |
| D3 | ~90 kB |
| ECharts | ~157–177 kB |
| **MarketLab Chart** | **13.6 kB** ESM, **12.2 kB** IIFE (measured) |

The sizes of other libraries are third-party measurements (Bundlephobia, TanStack comparison) and depend on version and imports.
