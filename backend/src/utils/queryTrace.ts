/**
 * One trace record per /queries request: what ran, how it ended, and what it
 * cost in tokens, dollars and time. Input contents are omitted by default;
 * an explicitly enabled preview is bounded before it is written.
 *
 * Records are appended as JSON lines to `<QUERY_TRACE_DIR or ./logs>/query-trace.jsonl`.
 * Set QUERY_TRACE=off to disable. Under NODE_ENV=test nothing is written
 * unless QUERY_TRACE_DIR is set. QUERY_TRACE_INCLUDE_QUESTION and
 * QUERY_TRACE_INCLUDE_SQL enable bounded previews for local debugging only;
 * fingerprints and lengths remain available without those flags.
 */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'fs';
import { createHash, randomUUID } from 'crypto';
import path from 'path';

export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  latencyMs: number;
}

export type TraceOutcome =
  | 'answered'
  | 'refused'
  | 'unavailable'
  | 'timeout'
  | 'cancelled'
  | 'invalid_input'
  | 'error';

export interface QueryTrace {
  traceId: string;
  timestamp: string;
  /** Kept only when QUERY_TRACE_INCLUDE_QUESTION=true, and then truncated. */
  question?: string;
  /** Length of the original question, retained without its contents. */
  questionLength?: number;
  questionFingerprint?: string;
  questionTruncated?: boolean;
  outcome: TraceOutcome;
  httpStatus: number;
  latencyMs: number;
  usage?: ModelUsage;
  /** Null when the model's price is not in PRICES_PER_MTOK; never guessed. */
  costUsd: number | null;
  executedSql?: string;
  executedSqlFingerprint?: string;
  executedSqlTruncated?: boolean;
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
    case 499:
      return 'cancelled';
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

const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_TEXT_CHARS = 256;
const TRACE_FILE_NAME = 'query-trace.jsonl';

/** Stable correlation without retaining the original text. */
export function fingerprintText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function positiveNumberEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function maxTextChars(): number {
  return Math.floor(positiveNumberEnv('QUERY_TRACE_MAX_TEXT_CHARS', DEFAULT_MAX_TEXT_CHARS));
}

function boundedText(text: string): { value: string; truncated: boolean } {
  const limit = maxTextChars();
  return text.length > limit
    ? { value: text.slice(0, limit), truncated: true }
    : { value: text, truncated: false };
}

function sanitizedTrace(trace: QueryTrace): QueryTrace {
  const question = trace.question;
  const copy: QueryTrace = { ...trace };
  delete copy.question;
  delete copy.questionTruncated;
  delete copy.executedSql;
  delete copy.executedSqlTruncated;

  if (typeof question === 'string') {
    copy.questionLength = question.length;
    copy.questionFingerprint = fingerprintText(question);
    if (process.env.QUERY_TRACE_INCLUDE_QUESTION === 'true') {
      const bounded = boundedText(question);
      copy.question = bounded.value;
      copy.questionTruncated = bounded.truncated;
    }
  }

  if (typeof trace.executedSql === 'string') {
    copy.executedSqlFingerprint = fingerprintText(trace.executedSql);
    if (process.env.QUERY_TRACE_INCLUDE_SQL === 'true') {
      const bounded = boundedText(trace.executedSql);
      copy.executedSql = bounded.value;
      copy.executedSqlTruncated = bounded.truncated;
    }
  }

  return copy;
}

function traceLogFiles(dir: string): string[] {
  return readdirSync(dir).filter(
    (file) => file === TRACE_FILE_NAME || /^query-trace-\d+(?:-[a-f0-9-]+)?\.jsonl$/.test(file)
  );
}

/** Keep the active file and rotated files within explicit size and age bounds. */
function prepareTraceFile(file: string, nextLineBytes: number): void {
  const dir = path.dirname(file);
  const retentionMs = positiveNumberEnv('QUERY_TRACE_RETENTION_DAYS', DEFAULT_RETENTION_DAYS) * 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - retentionMs;

  for (const name of traceLogFiles(dir)) {
    const candidate = path.join(dir, name);
    const stats = statSync(candidate);
    if (stats.mtimeMs < cutoff) unlinkSync(candidate);
  }

  let currentSize = 0;
  try {
    currentSize = statSync(file).size;
  } catch {
    currentSize = 0;
  }

  const maxBytes = Math.floor(positiveNumberEnv('QUERY_TRACE_MAX_BYTES', DEFAULT_MAX_BYTES));
  if (currentSize > 0 && currentSize + nextLineBytes > maxBytes) {
    const rotated = path.join(dir, `query-trace-${Date.now()}-${randomUUID()}.jsonl`);
    renameSync(file, rotated);
  }
}

/** Append one trace. A write failure is logged, never thrown into the request. */
export function recordQueryTrace(trace: QueryTrace): void {
  const file = traceFile();
  if (!file) return;
  try {
    const safeTrace = sanitizedTrace(trace);
    const line = JSON.stringify(safeTrace) + '\n';
    mkdirSync(path.dirname(file), { recursive: true });
    prepareTraceFile(file, Buffer.byteLength(line, 'utf8'));
    appendFileSync(file, line, 'utf8');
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
