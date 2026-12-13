// A data source for the stand. Both the synthetic market and Twelve Data implement it,
// so the HTTP/WebSocket layer (and the chart behind it) never knows where data comes from.
import type { BarDto, SourceId } from '../../shared/feed.ts';

export interface SourceTrade {
  symbol: string;
  seq: number;
  /** Epoch ms. */
  t: number;
  p: number;
  /** Trade size; 0 when the source does not provide it (Twelve Data price stream). */
  q: number;
}

export interface SourceCorrection {
  symbol: string;
  bars: BarDto[];
  lastSeq: number;
}

export interface HistorySlice {
  bars: BarDto[];
  lastSeq: number;
  more: boolean;
}

export interface FeedSource {
  readonly id: SourceId;
  readonly symbols: readonly string[];
  /** Null when usable, otherwise a short reason shown in the UI. */
  unavailableReason(): string | null;
  history(symbol: string, q: { from?: number; before?: number; limit: number }): Promise<HistorySlice>;
  seq(symbol: string): number;
  /** True while the upstream feed is alive (heartbeats are only sent then). */
  alive(now: number): boolean;
  onTrade(fn: (t: SourceTrade) => void): void;
  onCorrection(fn: (c: SourceCorrection) => void): void;
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
}
