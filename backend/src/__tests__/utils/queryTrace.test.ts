import { estimateCostUsd, outcomeForStatus, summarizeTraces, QueryTrace } from '../../utils/queryTrace';

const usage = { model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 500, cacheReadTokens: 10000, cacheWriteTokens: 0, latencyMs: 900 };

describe('query trace', () => {
  it('prices tokens with cache reads at a tenth of input', () => {
    // (1000 + 10000 * 0.1) * $4/M + 500 * $20/M = 0.008 + 0.010
    expect(estimateCostUsd(usage)).toBeCloseTo(0.018, 6);
  });

  it('returns null rather than guessing for an unpriced model', () => {
    expect(estimateCostUsd({ ...usage, model: 'some-future-model' })).toBeNull();
  });

  it('maps HTTP status to outcome', () => {
    expect([200, 422, 503, 408, 400, 500].map(outcomeForStatus)).toEqual([
      'answered', 'refused', 'unavailable', 'timeout', 'invalid_input', 'error',
    ]);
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
