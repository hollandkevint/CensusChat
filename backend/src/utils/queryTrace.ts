/**
 * One trace record per /queries request: what was asked, what ran, how it
 * ended, and what it cost in tokens, dollars and time. Without this, the
 * "seconds, not weeks" claim and the cost per answer are guesses.
 *
 * Records are appended as JSON lines to `<QUERY_TRACE_DIR or ./logs>/query-trace.jsonl`.
 * Set QUERY_TRACE=off to disable. Under NODE_ENV=test nothing is written
 * unless QUERY_TRACE_DIR is set.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'fs';
import path from 'path';

export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  latencyMs: number;
}

export type TraceOutcome = 'answered' | 'refused' | 'unavailable' | 'timeout' | 'invalid_input' | 'error';

export interface QueryTrace {
  traceId: string;
  timestamp: string;
  question: string;
  outcome: TraceOutcome;
  httpStatus: number;
  latencyMs: number;
  usage?: ModelUsage;
  /** Null when the model's price is not in PRICES_PER_MTOK; never guessed. */
  costUsd: number | null;
  executedSql?: string;
  rowCount?: number;
  vintage?: string | null;
  measures?: string[];
}

/** USD per million tokens. Add a model here before claiming its cost. */
export const PRICES_PER_MTOK: Record<string, { input: number; output: number }> = {
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-sonnet-4-5': { input: 3, output: 15 },
};

/** Sum two calls' usage (for example the first SQL draft and its repair). */
export function addUsage(a: ModelUsage | undefined, b: ModelUsage | undefined): ModelUsage | undefined {
  if (!a || !b) return a ?? b;
  return {
    model: a.model === b.model ? a.model : `${a.model}+${b.model}`,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    latencyMs: a.latencyMs + b.latencyMs,
  };
}

/** Cache reads bill at 0.1x input; 5-minute cache writes at 1.25x input. */
export function estimateCostUsd(usage: ModelUsage | undefined): number | null {
  if (!usage) return 0;
  const price = PRICES_PER_MTOK[usage.model];
  if (!price) return null;
  const inputEquivalent =
    usage.inputTokens + usage.cacheReadTokens * 0.1 + usage.cacheWriteTokens * 1.25;
  return (inputEquivalent * price.input + usage.outputTokens * price.output) / 1_000_000;
}

export function outcomeForStatus(status: number): TraceOutcome {
  switch (status) {
    case 200:
      return 'answered';
    case 422:
      return 'refused';
    case 503:
      return 'unavailable';
    case 408:
      return 'timeout';
    case 400:
      return 'invalid_input';
    default:
      return 'error';
  }
}

export function defaultTracePath(): string {
  return path.join(process.env.QUERY_TRACE_DIR || path.join(process.cwd(), 'logs'), 'query-trace.jsonl');
}

function traceFile(): string | null {
  if (process.env.QUERY_TRACE === 'off') return null;
  if (!process.env.QUERY_TRACE_DIR && process.env.NODE_ENV === 'test') return null;
  return defaultTracePath();
}

/** Append one trace. A write failure is logged, never thrown into the request. */
export function recordQueryTrace(trace: QueryTrace): void {
  const file = traceFile();
  if (!file) return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(trace) + '\n', 'utf8');
  } catch (error) {
    console.error('❌ Failed to write query trace:', error);
  }
}

export function readQueryTraces(file: string): QueryTrace[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as QueryTrace);
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

export interface TraceSummary {
  count: number;
  outcomes: Record<string, number>;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  medianCostUsd: number | null;
  totalCostUsd: number;
  /** Traces whose cost is unknown because the model has no price entry. */
  unpricedCount: number;
}

export function summarizeTraces(traces: QueryTrace[]): TraceSummary {
  const outcomes: Record<string, number> = {};
  for (const t of traces) outcomes[t.outcome] = (outcomes[t.outcome] ?? 0) + 1;
  const latencies = traces.map((t) => t.latencyMs).sort((a, b) => a - b);
  const costs = traces.flatMap((t) => (t.costUsd === null ? [] : [t.costUsd])).sort((a, b) => a - b);
  return {
    count: traces.length,
    outcomes,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    medianCostUsd: percentile(costs, 50),
    totalCostUsd: costs.reduce((sum, c) => sum + c, 0),
    unpricedCount: traces.filter((t) => t.costUsd === null).length,
  };
}
