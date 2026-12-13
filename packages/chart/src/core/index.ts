/**
 * Platform-independent core. No DOM anywhere below this folder. Layers, each depending only
 * on the ones before it (checked by tests):
 *   types  -> plain data shapes
 *   math   -> scales, aggregation, search: pure functions over numbers and bars
 *   data   -> the series store and derived timeframe views (update rules live here)
 *   state  -> ChartModel: view state (scales, pointer, anchor) producing a plain Frame
 */
export * from './types.ts';
export * from './math/search.ts';
export * from './math/aggregate.ts';
export * from './math/time-scale.ts';
export * from './math/price-scale.ts';
export * from './data/series.ts';
export * from './data/timeframe-view.ts';
export * from './state/model.ts';
