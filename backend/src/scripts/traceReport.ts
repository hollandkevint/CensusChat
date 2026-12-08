/**
 * Summarize query traces: outcome mix, p50/p95 latency, and cost per answer.
 * Usage: npm run trace:report [-- path/to/query-trace.jsonl]
 */
import path from 'path';
import { existsSync } from 'fs';
import { readQueryTraces, summarizeTraces } from '../utils/queryTrace';

const file =
  process.argv[2] ||
  path.join(process.env.QUERY_TRACE_DIR || path.join(process.cwd(), 'logs'), 'query-trace.jsonl');

if (!existsSync(file)) {
  console.error(`No trace file at ${file}. Run some queries first.`);
  process.exit(1);
}

const s = summarizeTraces(readQueryTraces(file));
const usd = (n: number | null) => (n === null ? 'n/a' : `$${n.toFixed(4)}`);
const ms = (n: number | null) => (n === null ? 'n/a' : `${(n / 1000).toFixed(2)}s`);

console.log(`Queries: ${s.count}`);
console.log(`Outcomes: ${Object.entries(s.outcomes).map(([k, v]) => `${k} ${v}`).join(', ')}`);
console.log(`Latency: p50 ${ms(s.latencyP50Ms)}, p95 ${ms(s.latencyP95Ms)}`);
console.log(`Cost: median ${usd(s.medianCostUsd)} per query, total ${usd(s.totalCostUsd)}`);
if (s.unpricedCount > 0) {
  console.log(`Unpriced: ${s.unpricedCount} queries used a model with no price entry; their cost is excluded.`);
}
