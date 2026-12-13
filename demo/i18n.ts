// Demo UI strings. The dictionary type comes from English, so a missing key in
// another language is a compile error.
export const en = {
  title: 'MarketLab Chart',
  symbol: 'Symbol',
  source: 'Data',
  srcLive: 'Live (Twelve Data)',
  srcSim: 'Simulation',
  unavailable: 'unavailable',
  liveOff: 'Live data is off',
  timeframe: 'Timeframe',
  language: 'Language',
  stress: 'Stress the feed',
  stressHint: 'Break the live stream on purpose and watch the chart stay correct.',
  duplicates: 'Duplicate messages',
  reorder: 'Out-of-order delivery',
  drop: 'Drop messages',
  disconnect: 'Disconnect',
  silence: 'Go silent 8 s',
  halt: 'Halt trading 2 min',
  correction: 'Correct a bar',
  status: 'Connection',
  connecting: 'Connecting',
  live: 'Live',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
  counters: 'What the chart handled',
  applied: 'Applied in order',
  late: 'Late, placed correctly',
  duplicate: 'Duplicates ignored',
  invalid: 'Invalid rejected',
  revised: 'Bars corrected',
  lost: 'Lost, awaiting refill',
  backfills: 'History refills',
  reconnects: 'Reconnects',
  gapsInView: 'Missing intervals on screen',
  percent: '% from a bar',
  percentHint: 'Alt+click a bar (or long-press, then tap here) to measure % change from it.',
  percentOff: 'Back to prices',
  live_edge: 'Go to now',
  // Chart canvas labels.
  c_open: 'O', c_high: 'H', c_low: 'L', c_close: 'C', c_volume: 'V',
  c_gap: '{n} missing', c_stale: 'No updates for {n}s', c_lost: '{n} updates lost, refilling',
  c_pathTicks: 'Inside this bar (trades)', c_pathBars: 'Inside this bar (1m bars)', c_pathNone: 'No intra-bar data',
  c_anchor: '0% here', c_empty: 'No data',
};

export type Dict = typeof en;
export type Lang = 'en';
export const DICTS: Record<Lang, Dict> = { en };
export const DIR: Record<Lang, 'ltr' | 'rtl'> = { en: 'ltr' };
