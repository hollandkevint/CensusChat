import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  estimateCostUsd,
  fingerprintText,
  outcomeForStatus,
  recordQueryTrace,
  summarizeTraces,
  QueryTrace,
} from '../../utils/queryTrace';

const usage = { model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 500, cacheReadTokens: 10000, cacheWriteTokens: 0, latencyMs: 900 };

describe('query trace', () => {
  let traceDir: string;

  beforeEach(() => {
    traceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'query-trace-'));
    process.env.QUERY_TRACE_DIR = traceDir;
    delete process.env.QUERY_TRACE_INCLUDE_QUESTION;
    delete process.env.QUERY_TRACE_INCLUDE_SQL;
    delete process.env.QUERY_TRACE_MAX_TEXT_CHARS;
    delete process.env.QUERY_TRACE_MAX_BYTES;
    delete process.env.QUERY_TRACE_RETENTION_DAYS;
  });

  afterEach(() => {
    delete process.env.QUERY_TRACE_DIR;
    delete process.env.QUERY_TRACE_INCLUDE_QUESTION;
    delete process.env.QUERY_TRACE_INCLUDE_SQL;
    delete process.env.QUERY_TRACE_MAX_TEXT_CHARS;
    delete process.env.QUERY_TRACE_MAX_BYTES;
    delete process.env.QUERY_TRACE_RETENTION_DAYS;
  });

  it('prices tokens with cache reads at a tenth of input', () => {
    // (1000 + 10000 * 0.1) * $4/M + 500 * $20/M = 0.008 + 0.010
    expect(estimateCostUsd(usage)).toBeCloseTo(0.018, 6);
  });

  it('returns null rather than guessing for an unpriced model', () => {
    expect(estimateCostUsd({ ...usage, model: 'some-future-model' })).toBeNull();
  });

  it('maps HTTP status to outcome', () => {
    expect([200, 422, 503, 408, 499, 400, 500].map(outcomeForStatus)).toEqual([
      'answered', 'refused', 'unavailable', 'timeout', 'cancelled', 'invalid_input', 'error',
    ]);
  });

  it('omits raw questions by default and bounds opt-in question retention', () => {
    const question = 'A'.repeat(100);
    const sql = 'SELECT * FROM county_data WHERE county_name = \'SQL-CANARY\'';
    const base: QueryTrace = {
      traceId: 't',
      timestamp: new Date().toISOString(),
      question,
      outcome: 'answered',
      httpStatus: 200,
      latencyMs: 1,
      costUsd: 0,
      executedSql: sql,
    };

    recordQueryTrace(base);
    const defaultTrace = JSON.parse(
      fs.readFileSync(path.join(traceDir, 'query-trace.jsonl'), 'utf8')
    ) as QueryTrace;
    expect(defaultTrace).not.toHaveProperty('question');
    expect(defaultTrace.questionLength).toBe(question.length);
    expect(defaultTrace).not.toHaveProperty('executedSql');
    expect(defaultTrace.executedSqlFingerprint).toBe(fingerprintText(sql));

    process.env.QUERY_TRACE_INCLUDE_QUESTION = 'true';
    process.env.QUERY_TRACE_INCLUDE_SQL = 'true';
    process.env.QUERY_TRACE_MAX_TEXT_CHARS = '12';
    recordQueryTrace({ ...base, traceId: 't2' });
    const traces = fs
      .readFileSync(path.join(traceDir, 'query-trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as QueryTrace);
    expect(traces[1].question).toBe('A'.repeat(12));
    expect(traces[1].questionTruncated).toBe(true);
    expect(traces[1].executedSql).toBe(sql.slice(0, 12));
    expect(traces[1].executedSqlTruncated).toBe(true);
  });

  it('rotates the active trace and prunes entries outside the retention window', () => {
    process.env.QUERY_TRACE_MAX_BYTES = '100';
    process.env.QUERY_TRACE_RETENTION_DAYS = '1';
    const stale = path.join(traceDir, 'query-trace-100.jsonl');
    fs.writeFileSync(stale, '{"stale":true}\n', 'utf8');
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);

    const base: QueryTrace = {
      traceId: 't',
      timestamp: new Date().toISOString(),
      question: 'short question',
      outcome: 'answered',
      httpStatus: 200,
      latencyMs: 1,
      costUsd: 0,
    };
    recordQueryTrace(base);
    recordQueryTrace({ ...base, traceId: 't2' });

    const files = fs.readdirSync(traceDir).filter((file) => file.endsWith('.jsonl'));
    expect(files).not.toContain('query-trace-100.jsonl');
    expect(files).toContain('query-trace.jsonl');
    expect(files.some((file) => file.startsWith('query-trace-') && file !== 'query-trace-100.jsonl')).toBe(true);
  });

  it('summarizes latency percentiles, outcomes and cost', () => {
    const base: QueryTrace = { traceId: 't', timestamp: '', question: 'q', outcome: 'answered', httpStatus: 200, latencyMs: 0, costUsd: 0.01 };
    const traces = [100, 200, 300, 400, 5000].map((latencyMs, i) => ({ ...base, traceId: `t${i}`, latencyMs }));
    traces[4] = { ...traces[4], outcome: 'refused', costUsd: null };
    const s = summarizeTraces(traces);
    expect(s.count).toBe(5);
    expect(s.outcomes).toEqual({ answered: 4, refused: 1 });
    expect(s.latencyP50Ms).toBe(300);
    expect(s.latencyP95Ms).toBe(5000);
    expect(s.medianCostUsd).toBe(0.01);
    expect(s.unpricedCount).toBe(1);
  });
});
