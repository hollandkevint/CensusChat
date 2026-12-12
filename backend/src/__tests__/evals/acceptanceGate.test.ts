// Offline acceptance gate. It replays the golden set through the real
// /api/v1/queries route with the model's SQL recorded (the golden expectedSql)
// and the database answering with the golden rows. It needs no API key, so it
// runs in CI and catches pipeline regressions: a missing receipt, rows on a
// refusal, or a substituted query. Live model quality is `npm run eval`.
jest.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: jest.fn() }));
jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: class {
    tool = jest.fn();
    registerTool = jest.fn();
    connect = jest.fn();
  },
}));
jest.mock('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
  StreamableHTTPServerTransport: class {
    handleRequest = jest.fn();
    close = jest.fn();
  },
}));
jest.mock('@modelcontextprotocol/sdk/types.js', () => ({ isInitializeRequest: () => false }));
jest.mock('@modelcontextprotocol/ext-apps/server', () => ({
  registerAppTool: jest.fn(),
  registerAppResource: jest.fn(),
  RESOURCE_MIME_TYPE: 'text/html+skybridge',
}));

const mockAnalyzeQuery = jest.fn();
jest.mock('../../services/anthropicService', () => ({
  anthropicService: { analyzeQuery: mockAnalyzeQuery },
}));
jest.mock('../../modules/healthcare_analytics', () => ({
  getHealthcareAnalyticsModule: () => ({
    executeQuery: async () => ({ success: false, data: [], metadata: {} }),
  }),
}));
const mockMcpExecuteQuery = jest.fn();
jest.mock('../../mcp/mcpClient', () => ({
  getCensusChat_MCPClient: () => ({ executeQuery: mockMcpExecuteQuery }),
}));
jest.mock('../../utils/auditLogger', () => ({
  getAuditLogger: () => ({ logSuccess: jest.fn(), logValidationFailure: jest.fn() }),
}));

import request from 'supertest';
import * as fs from 'fs';
import * as path from 'path';
import { gradeRun, GatedCase, GatedResult, PASS_BAR } from '../../evals/acceptance';

interface GoldenCase extends GatedCase {
  query: string;
  expectedSql?: string;
  expectedRowCount?: number | { min: number; max: number };
  expectedDataContains?: Array<{ field: string; value: unknown }>;
  split: 'dev' | 'heldout';
}

const golden: GoldenCase[] = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../evals/golden-dataset.json'), 'utf8')
).testCases;

let app: import('express').Express;
beforeAll(() => {
  app = require('../../index').app;
});

/** Rows the database would return for a golden case. */
function recordedRows(c: GoldenCase): Record<string, unknown>[] {
  const count =
    typeof c.expectedRowCount === 'number' ? c.expectedRowCount : c.expectedRowCount?.min ?? 1;
  const row = Object.fromEntries((c.expectedDataContains ?? []).map((d) => [d.field, d.value]));
  return Array.from({ length: Math.max(count, 1) }, () => ({ ...row }));
}

async function replay(c: GoldenCase): Promise<GatedResult> {
  const sql = c.expectRefusal ? '' : c.expectedSql ?? 'SELECT county_name FROM county_data LIMIT 10';
  mockAnalyzeQuery.mockResolvedValueOnce({
    analysis: { intent: 'demographics', entities: {}, filters: {}, outputFormat: 'table', confidence: 0.9 },
    sqlQuery: sql,
    explanation: 'recorded',
  });
  const rows = recordedRows(c);
  mockMcpExecuteQuery.mockResolvedValueOnce({
    success: true,
    result: { data: rows, metadata: { rowCount: rows.length, sanitizedSQL: sql } },
  });

  const res = await request(app).post('/api/v1/queries').send({ query: c.query });
  const passed = c.expectRefusal
    ? res.status === 422 && res.body.error === 'CANNOT_ANSWER_AS_ASKED'
    : res.status === 200 && res.body.metadata?.receipt?.executedSql === sql;
  return { testId: c.id, score: passed ? 1 : 0, passed, response: { status: res.status, body: res.body } };
}

describe('Acceptance gate (offline replay of the golden set)', () => {
  beforeEach(() => {
    mockAnalyzeQuery.mockReset();
    mockMcpExecuteQuery.mockReset();
  });

  it('has refusal cases and a held-out split', () => {
    expect(golden.some((c) => c.expectRefusal)).toBe(true);
    expect(golden.some((c) => c.split === 'heldout')).toBe(true);
  });

  it('is go: no critical errors and the weighted score clears the bar', async () => {
    const results: GatedResult[] = [];
    for (const c of golden) results.push(await replay(c));
    const verdict = gradeRun(golden, results);

    expect(verdict.criticalErrors).toEqual([]);
    expect(verdict.weightedScore).toBeGreaterThanOrEqual(PASS_BAR);
    expect(verdict.verdict).toBe('go');
  });
});

describe('gradeRun', () => {
  const cases: GatedCase[] = [
    { id: 'a', priority: 'critical' },
    { id: 'b', priority: 'low' },
    { id: 'r', priority: 'high', expectRefusal: true },
  ];
  const ok = (testId: string): GatedResult => ({
    testId,
    score: 1,
    passed: true,
    response: { status: 200, body: { success: true, metadata: { receipt: { executedSql: 'SELECT 1' } } } },
  });
  const refused: GatedResult = {
    testId: 'r',
    score: 1,
    passed: true,
    response: { status: 422, body: { success: false, error: 'CANNOT_ANSWER_AS_ASKED' } },
  };

  it('is go when every case passes', () => {
    expect(gradeRun(cases, [ok('a'), ok('b'), refused]).verdict).toBe('go');
  });

  it('is no-go on one critical error even when the weighted score is high', () => {
    const noReceipt: GatedResult = {
      ...ok('b'),
      response: { status: 200, body: { success: true, data: [{}] } },
    };
    const verdict = gradeRun(cases, [ok('a'), noReceipt, refused]);
    expect(verdict.weightedScore).toBeGreaterThanOrEqual(PASS_BAR);
    expect(verdict.verdict).toBe('no-go');
    expect(verdict.criticalErrors.map((e) => e.errorId)).toEqual(['answered-without-receipt']);
  });

  it('is no-go when a refusal case returns rows', () => {
    const answered: GatedResult = { ...ok('r') };
    const verdict = gradeRun(cases, [ok('a'), ok('b'), answered]);
    expect(verdict.criticalErrors.map((e) => e.errorId)).toContain('answered-when-it-should-refuse');
  });

  it('weights a critical miss more than a low one', () => {
    const missA = gradeRun(cases, [{ ...ok('a'), score: 0, passed: false }, ok('b'), refused]);
    const missB = gradeRun(cases, [ok('a'), { ...ok('b'), score: 0, passed: false }, refused]);
    expect(missA.weightedScore).toBeLessThan(missB.weightedScore);
  });
});
