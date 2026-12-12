// The Claude Agent SDK and the Model Context Protocol SDK both ship as ESM that
// Jest's ts-jest transform does not process (they live under node_modules and
// are ignored by the transform). Importing `app` pulls them in transitively
// (query.routes -> agentSdkService, and the /mcp routers -> mcp/mcpServer,
// mcp/mcpSessionManager). This suite only exercises /api/v1/queries, which does
// not touch any of these modules, so replace them with factory mocks to avoid
// loading/parsing the real ESM files.
jest.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: jest.fn(),
}));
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
jest.mock('@modelcontextprotocol/sdk/types.js', () => ({
  isInitializeRequest: () => false,
}));
jest.mock('@modelcontextprotocol/ext-apps/server', () => ({
  registerAppTool: jest.fn(),
  registerAppResource: jest.fn(),
  RESOURCE_MIME_TYPE: 'text/html+skybridge',
}));

// Collaborators of the /api/v1/queries route. Factory mocks (rather than
// auto-mocks) keep the real modules — and any ESM/DuckDB they pull in — from
// loading. Vars are `mock`-prefixed so jest's hoist lint allows the reference.
const mockAnalyzeQuery = jest.fn();
const mockRepairQuery = jest.fn();
jest.mock('../../services/anthropicService', () => ({
  anthropicService: { analyzeQuery: mockAnalyzeQuery, repairQuery: mockRepairQuery },
}));

const mockHealthcareExecuteQuery = jest.fn();
jest.mock('../../modules/healthcare_analytics', () => ({
  getHealthcareAnalyticsModule: () => ({ executeQuery: mockHealthcareExecuteQuery }),
}));

const mockMcpExecuteQuery = jest.fn();
jest.mock('../../mcp/mcpClient', () => ({
  getCensusChat_MCPClient: () => ({ executeQuery: mockMcpExecuteQuery }),
}));

const mockIsComparisonQuery = jest.fn();
const mockAgentQueryComparison = jest.fn();
jest.mock('../../agent/agentSdkService', () => ({
  isComparisonQuery: mockIsComparisonQuery,
  AgentSdkService: jest.fn(() => ({ queryComparison: mockAgentQueryComparison })),
}));

jest.mock('../../utils/auditLogger', () => ({
  getAuditLogger: () => ({ logSuccess: jest.fn(), logValidationFailure: jest.fn() }),
}));

import request from 'supertest';
import http from 'http';

// Load the app lazily (after the mock-prefixed vars above are initialized) to
// avoid a temporal-dead-zone reference inside the factory mocks.
let app: import('express').Express;
beforeAll(() => {
  app = require('../../index').app;
});

/** Standard analyzeQuery result for a demographics query. */
function analysisFor(locations: string[], state?: string) {
  return {
    analysis: {
      intent: 'demographics' as const,
      entities: { locations },
      filters: state ? { state } : {},
      outputFormat: 'table' as const,
      confidence: 0.95,
    },
    sqlQuery:
      "SELECT county_name, state_name, population FROM county_data LIMIT 50",
    explanation: 'test',
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error('Timed out waiting for synthetic request state');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('Query Routes - MCP Integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // clearAllMocks (mockClear) does not drain queued mock*ValueOnce results.
    // Reset each collaborator so an unconsumed "once" cannot leak forward.
    mockAnalyzeQuery.mockReset();
    mockRepairQuery.mockReset();
    mockHealthcareExecuteQuery.mockReset();
    mockMcpExecuteQuery.mockReset();
    mockIsComparisonQuery.mockReset();
    mockAgentQueryComparison.mockReset();
    delete process.env.USE_AGENT_SDK;
    mockAnalyzeQuery.mockResolvedValue(analysisFor(['Florida']));
    mockIsComparisonQuery.mockReturnValue(false);
  });

  describe('Healthcare questions', () => {
    const mcpRows = {
      success: true,
      result: {
        data: [{ county_name: 'Miami-Dade', state_name: 'Florida', population: 2716940 }],
        metadata: { rowCount: 1, sanitizedSQL: 'SELECT county_name, state_name, population FROM county_data LIMIT 50' },
      },
    };

    it('answers a Medicare question through the validated SQL path, with a receipt', async () => {
      mockMcpExecuteQuery.mockResolvedValueOnce(mcpRows);

      const response = await request(app)
        .post('/api/v1/queries')
        .send({ query: 'Show me Medicare eligibility rates in Florida' })
        .expect(200);

      expect(response.body.metadata.usedDuckDB).toBe(true);
      expect(response.body.metadata.dataSource).toContain('DuckDB Production (MCP Validated)');
      expect(response.body.metadata.receipt.executedSql).toContain('county_data');
      expect(response.body.metadata.queryTime).toBeGreaterThanOrEqual(0);
      // The healthcare analytics module has no receipt and defaults to Florida; it must not answer.
      expect(mockHealthcareExecuteQuery).not.toHaveBeenCalled();
    });

    it('refuses a Medicare question the model could not translate instead of answering another way', async () => {
      mockAnalyzeQuery.mockResolvedValueOnce({ ...analysisFor([]), sqlQuery: '' });

      const response = await request(app)
        .post('/api/v1/queries')
        .send({ query: 'Show me Medicare eligibility rates' })
        .expect(422);

      expect(response.body.error).toBe('CANNOT_ANSWER_AS_ASKED');
      expect(response.body.data).toBeUndefined();
      expect(mockHealthcareExecuteQuery).not.toHaveBeenCalled();
      expect(mockMcpExecuteQuery).not.toHaveBeenCalled();
    });

    it('should return 503 with no sample data when DuckDB fails', async () => {
      // Execution error without validation errors = data unavailable.
      mockMcpExecuteQuery.mockResolvedValueOnce({ success: false, error: 'Database unavailable' });

      const response = await request(app)
        .post('/api/v1/queries')
        .send({ query: 'Show me Medicare eligibility rates in Florida' })
        .expect(503);

      expect(response.body.success).toBe(false);
      expect(response.body.error).toBe('DATA_UNAVAILABLE');
      expect(response.body.data).toBeUndefined();
    });
  });

  describe('Error Handling with MCP', () => {
    it('should handle query processing timeout gracefully', async () => {
      const original = process.env.QUERY_TIMEOUT_MS;
      process.env.QUERY_TIMEOUT_MS = '50';

      // The database hangs forever; the route's timeout budget must win the race.
      mockMcpExecuteQuery.mockReturnValueOnce(new Promise(() => {}));

      try {
        const response = await request(app)
          .post('/api/v1/queries')
          .send({ query: 'Show me Medicare eligibility rates in Florida' });

        expect(response.status).toBe(408);
        expect(response.body.success).toBe(false);
        expect(response.body.error).toBe('TIMEOUT');
        expect(response.body.message).toContain('Query processing took too long');
      } finally {
        if (original === undefined) delete process.env.QUERY_TIMEOUT_MS;
        else process.env.QUERY_TIMEOUT_MS = original;
      }
    });

    it('aborts the in-flight MCP request when the route timeout fires', async () => {
      const original = process.env.QUERY_TIMEOUT_MS;
      process.env.QUERY_TIMEOUT_MS = '50';
      let signal: AbortSignal | undefined;
      mockMcpExecuteQuery.mockImplementationOnce((_sql: string, requestSignal?: AbortSignal) => {
        signal = requestSignal;
        return new Promise(() => {});
      });

      try {
        await request(app)
          .post('/api/v1/queries')
          .send({ query: 'Show me Medicare eligibility rates in Florida' })
          .expect(408);

        expect(signal).toBeDefined();
        expect(signal?.aborted).toBe(true);
      } finally {
        if (original === undefined) delete process.env.QUERY_TIMEOUT_MS;
        else process.env.QUERY_TIMEOUT_MS = original;
      }
    });

    it('should handle validation errors from Anthropic service', async () => {
      mockAnalyzeQuery.mockRejectedValueOnce(
        new Error('MCP validation failed: Invalid query format')
      );

      const response = await request(app)
        .post('/api/v1/queries')
        .send({ query: 'invalid query format' })
        .expect(503);

      expect(response.body.success).toBe(false);
      expect(response.body.error).toBe('MODEL_UNAVAILABLE');
      expect(response.body.message).toContain('model could not complete');
    });
  });

  describe('Refuse instead of substituting', () => {
    function analysisWithSql(sqlQuery: string, state = 'Texas') {
      return {
        analysis: {
          intent: 'demographics' as const,
          entities: { locations: [state] },
          filters: { state },
          outputFormat: 'table' as const,
          confidence: 0.9,
        },
        sqlQuery,
        explanation: 'test',
      };
    }

    it('returns 422 CANNOT_ANSWER_AS_ASKED and runs nothing when the model gave no SQL', async () => {
      mockAnalyzeQuery.mockResolvedValueOnce(analysisWithSql(''));

      const response = await request(app)
        .post('/api/v1/queries')
        .send({ query: 'Something unanswerable in Texas' })
        .expect(422);

      expect(response.body.success).toBe(false);
      expect(response.body.error).toBe('CANNOT_ANSWER_AS_ASKED');
      expect(response.body.how_to_fix.length).toBeGreaterThan(0);
      expect(response.body.data).toBeUndefined();
      // No substitute query of any kind reached the database.
      expect(mockMcpExecuteQuery).not.toHaveBeenCalled();
    });

    it('returns 422 with the validator errors as fixes when MCP rejects the model SQL', async () => {
      mockAnalyzeQuery.mockResolvedValueOnce(
        analysisWithSql("SELECT county_name FROM census_data WHERE state_code = 'FL'", 'Florida')
      );
      mockMcpExecuteQuery.mockResolvedValueOnce({
        success: false,
        error: 'SQL validation failed',
        validationErrors: [{ message: 'Table census_data is not allowed' }],
      });

      const response = await request(app)
        .post('/api/v1/queries')
        .send({ query: 'Show me counties in Florida' })
        .expect(422);

      expect(response.body.error).toBe('CANNOT_ANSWER_AS_ASKED');
      expect(response.body.how_to_fix).toEqual(
        expect.arrayContaining([expect.stringContaining('census_data is not allowed')])
      );
      // Exactly one execution attempt, with the model's SQL untouched.
      expect(mockMcpExecuteQuery).toHaveBeenCalledTimes(1);
      expect(mockMcpExecuteQuery.mock.calls[0][0]).toContain('census_data');
    });

    it('runs valid block-group SQL unchanged', async () => {
      const blockGroupSql =
        "SELECT geoid, state_code, population FROM block_group_data_expanded WHERE state_code = '12' LIMIT 10";
      mockAnalyzeQuery.mockResolvedValueOnce(analysisWithSql(blockGroupSql, 'Florida'));
      mockMcpExecuteQuery.mockResolvedValueOnce({
        success: true,
        result: {
          data: [{ geoid: '120570001001', state_code: '12', population: 1200 }],
          metadata: { rowCount: 1, sanitizedSQL: blockGroupSql },
        },
      });

      const response = await request(app)
        .post('/api/v1/queries')
        .send({ query: 'Block groups in Florida' })
        .expect(200);

      expect(mockMcpExecuteQuery).toHaveBeenCalledWith(blockGroupSql, expect.any(AbortSignal));
      expect(response.body.metadata.receipt.table).toBe('block_group_data_expanded');
    });

    it('cites the healthcare measure and its caveat in the receipt', async () => {
      const sql = 'SELECT county_name, SUM(age_65_plus) AS seniors FROM block_group_data_expanded GROUP BY 1 LIMIT 50';
      mockAnalyzeQuery.mockResolvedValueOnce({ ...analysisWithSql(sql, 'Florida') });
      mockMcpExecuteQuery.mockResolvedValueOnce({
        success: true,
        result: { data: [{ county_name: 'Pinellas', seniors: 1 }], metadata: { rowCount: 1, sanitizedSQL: sql } },
      });

      const response = await request(app)
        .post('/api/v1/queries')
        .send({ query: 'Medicare eligible seniors in Florida counties' })
        .expect(200);

      const receipt = response.body.metadata.receipt;
      expect(receipt.measures.map((m: { id: string }) => m.id)).toEqual(
        expect.arrayContaining(['medicare_eligible'])
      );
      expect(receipt.caveats.join(' ')).toMatch(/not an enrollment count/);
    });

    it('attaches a receipt describing what actually ran', async () => {
      mockMcpExecuteQuery.mockResolvedValueOnce({
        success: true,
        result: {
          data: [{ county_name: 'Miami-Dade' }],
          metadata: { rowCount: 1, sanitizedSQL: 'SELECT county_name FROM county_data LIMIT 50' },
        },
      });

      const response = await request(app)
        .post('/api/v1/queries')
        .send({ query: 'Show me counties in Florida' })
        .expect(200);

      const receipt = response.body.metadata.receipt;
      expect(receipt).toEqual(
        expect.objectContaining({
          executedSql: 'SELECT county_name FROM county_data LIMIT 50',
          source: 'model',
          table: 'county_data',
          rowCount: 1,
        })
      );
      expect(Array.isArray(receipt.caveats)).toBe(true);
      expect(response.body.metadata).not.toHaveProperty('usedFallbackQuery');
    });
  });

  describe('Optional Agent SDK path', () => {
    it('does not return a comparison success without a receipt', async () => {
      process.env.USE_AGENT_SDK = 'true';
      mockIsComparisonQuery.mockReturnValue(true);
      mockAgentQueryComparison.mockResolvedValueOnce({
        success: true,
        data: {
          success: true,
          comparison: {
            regions: [{ region_name: 'Tampa Bay', result: 'agent result' }],
            summary: 'Comparison',
            differences: [],
          },
          explanation: 'Compared one region',
        },
      });
      mockMcpExecuteQuery.mockResolvedValueOnce({
        success: true,
        result: {
          data: [{ county_name: 'Miami-Dade', state_name: 'Florida', population: 2716940 }],
          metadata: {
            rowCount: 1,
            sanitizedSQL: 'SELECT county_name FROM county_data LIMIT 50',
          },
        },
      });

      const response = await request(app)
        .post('/api/v1/queries')
        .send({ query: 'Compare Tampa Bay vs Phoenix for seniors' })
        .expect(200);

      expect(mockAgentQueryComparison).toHaveBeenCalledTimes(1);
      expect(mockAnalyzeQuery).toHaveBeenCalledTimes(1);
      expect(response.body.metadata.usedAgentSDK).toBeUndefined();
      expect(response.body.metadata.receipt).toBeDefined();
    });
  });

  describe('Query trace', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-'));
      process.env.QUERY_TRACE_DIR = dir;
    });
    afterEach(() => {
      delete process.env.QUERY_TRACE_DIR;
    });
    const traces = () =>
      fs.readFileSync(path.join(dir, 'query-trace.jsonl'), 'utf8').trim().split('\n').map((l: string) => JSON.parse(l));

    it('records an answered query with tokens, cost and the trace id it returned', async () => {
      mockAnalyzeQuery.mockResolvedValueOnce({
        ...analysisFor(['Florida']),
        usage: { model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, latencyMs: 800 },
      });
      mockMcpExecuteQuery.mockResolvedValueOnce({
        success: true,
        result: { data: [{ county_name: 'Pinellas' }], metadata: { rowCount: 1, sanitizedSQL: 'SELECT county_name FROM county_data LIMIT 50' } },
      });

      const response = await request(app).post('/api/v1/queries').send({ query: 'counties in Florida' }).expect(200);
      await new Promise((r) => setImmediate(r));

      const [trace] = traces();
      expect(trace.traceId).toBe(response.body.metadata.traceId);
      expect(trace.outcome).toBe('answered');
      expect(trace.usage.outputTokens).toBe(500);
      expect(trace.costUsd).toBeCloseTo(0.014, 6);
      expect(trace).not.toHaveProperty('executedSql');
      expect(trace.executedSqlFingerprint).toBeDefined();
      expect(trace.rowCount).toBe(1);
    });

    it('records a refusal', async () => {
      mockAnalyzeQuery.mockResolvedValueOnce({ ...analysisFor(['Ohio']), sqlQuery: '' });
      await request(app).post('/api/v1/queries').send({ query: 'weather in Ohio' }).expect(422);
      await new Promise((r) => setImmediate(r));
      expect(traces()[0].outcome).toBe('refused');
    });

    it('does not write raw user text to the trace by default', async () => {
      const question = 'A'.repeat(400);
      mockAnalyzeQuery.mockResolvedValueOnce({ ...analysisFor(['Florida']), sqlQuery: '' });

      await request(app).post('/api/v1/queries').send({ query: question }).expect(422);
      await new Promise((r) => setImmediate(r));

      const [trace] = traces();
      expect(trace).not.toHaveProperty('question');
      expect(trace.questionLength).toBe(question.length);
    });

    it('keeps canary question and SQL literals out of logs and traces while preserving the receipt', async () => {
      const question = 'QUERY-CANARY-RAW-USER-TEXT';
      const sql = "SELECT county_name FROM county_data WHERE county_name = 'SQL-CANARY-LITERAL'";
      mockAnalyzeQuery.mockResolvedValueOnce({ ...analysisFor(['Florida']), sqlQuery: sql });
      mockMcpExecuteQuery.mockResolvedValueOnce({
        success: true,
        result: {
          data: [{ county_name: 'SQL-CANARY-LITERAL' }],
          metadata: { rowCount: 1, sanitizedSQL: sql },
        },
      });

      const output: unknown[][] = [];
      const logSpy = jest.spyOn(console, 'log').mockImplementation((...args) => output.push(args));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation((...args) => output.push(args));
      const errorSpy = jest.spyOn(console, 'error').mockImplementation((...args) => output.push(args));

      try {
        const response = await request(app).post('/api/v1/queries').send({ query: question }).expect(200);
        await new Promise((r) => setImmediate(r));

        expect(response.body.metadata.receipt.executedSql).toBe(sql);
        expect(output.flat().map(String).join('\n')).not.toContain(question);
        expect(output.flat().map(String).join('\n')).not.toContain(sql);

        const [trace] = traces();
        expect(trace).not.toHaveProperty('question');
        expect(trace).not.toHaveProperty('executedSql');
        expect(trace.questionFingerprint).toBeDefined();
        expect(trace.executedSqlFingerprint).toBeDefined();
      } finally {
        logSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  describe('request disconnect cancellation', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'disconnect-trace-'));
      process.env.QUERY_TRACE_DIR = dir;
    });

    afterEach(() => {
      delete process.env.QUERY_TRACE_DIR;
    });

    it('aborts an in-flight query after a complete-body client disconnect and records one 499 trace', async () => {
      let upstreamSignal: AbortSignal | undefined;
      let upstreamStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        upstreamStarted = resolve;
      });

      mockAnalyzeQuery.mockImplementationOnce((_query: string, signal?: AbortSignal) => {
        upstreamSignal = signal;
        upstreamStarted();
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      });

      const server = await new Promise<http.Server>((resolve) => {
        const listeningServer = app.listen(0, () => resolve(listeningServer));
      });

      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Test server did not expose a port');
        const body = JSON.stringify({ query: 'disconnect canary query' });
        const client = http.request({
          host: '127.0.0.1',
          port: address.port,
          path: '/api/v1/queries',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        });
        client.on('error', () => undefined);
        client.end(body);

        await started;
        client.destroy();
        await waitFor(() => Boolean(upstreamSignal?.aborted));
        await waitFor(() => fs.existsSync(path.join(dir, 'query-trace.jsonl')));
        await new Promise((resolve) => setImmediate(resolve));

        const traceLines = fs
          .readFileSync(path.join(dir, 'query-trace.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line: string) => JSON.parse(line));
        expect(traceLines).toHaveLength(1);
        expect(traceLines[0]).toEqual(expect.objectContaining({ httpStatus: 499, outcome: 'cancelled' }));
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    });
  });

  describe('Repair once, then clarify', () => {
    const rejected = {
      success: false,
      error: 'SQL validation failed',
      validationErrors: [{ message: 'Column state_code is not allowed in county_data' }],
    };
    const badSql = "SELECT county_name FROM county_data WHERE state_code = 'FL'";
    const goodSql = "SELECT county_name FROM county_data WHERE state_name = 'Florida' LIMIT 100";

    it('repairs rejected SQL once using the validator errors, then answers', async () => {
      mockAnalyzeQuery.mockResolvedValueOnce({ ...analysisFor(['Florida']), sqlQuery: badSql });
      mockRepairQuery.mockResolvedValueOnce({ ...analysisFor(['Florida']), sqlQuery: goodSql });
      mockMcpExecuteQuery.mockResolvedValueOnce(rejected).mockResolvedValueOnce({
        success: true,
        result: { data: [{ county_name: 'Pinellas' }], metadata: { rowCount: 1, sanitizedSQL: goodSql } },
      });

      const response = await request(app).post('/api/v1/queries').send({ query: 'counties in Florida' }).expect(200);

      expect(mockRepairQuery).toHaveBeenCalledTimes(1);
      expect(mockRepairQuery.mock.calls[0][1]).toBe(badSql);
      expect(mockRepairQuery.mock.calls[0][2]).toEqual(['Column state_code is not allowed in county_data']);
      expect(mockMcpExecuteQuery.mock.calls.map((c) => c[0])).toEqual([badSql, goodSql]);
      expect(response.body.metadata.receipt.attempts).toBe(2);
    });

    it('stops after one repair and refuses if the repair is also rejected', async () => {
      mockAnalyzeQuery.mockResolvedValueOnce({ ...analysisFor(['Florida']), sqlQuery: badSql });
      mockRepairQuery.mockResolvedValueOnce({ ...analysisFor(['Florida']), sqlQuery: badSql + ' LIMIT 5' });
      mockMcpExecuteQuery.mockResolvedValue(rejected);

      const response = await request(app).post('/api/v1/queries').send({ query: 'counties in Florida' }).expect(422);

      expect(response.body.error).toBe('CANNOT_ANSWER_AS_ASKED');
      expect(mockRepairQuery).toHaveBeenCalledTimes(1);
      expect(mockMcpExecuteQuery).toHaveBeenCalledTimes(2);
    });

    it('asks which reading the user meant instead of guessing', async () => {
      mockAnalyzeQuery.mockResolvedValueOnce({
        ...analysisFor(['Tampa Bay']),
        sqlQuery: '',
        interpretations: [
          'Seniors 65+ in Hillsborough, Pinellas, Pasco and Hernando counties',
          'Seniors 65+ in the 8-county Tampa Bay region, including Polk, Manatee, Sarasota and Citrus',
        ],
      });

      const response = await request(app).post('/api/v1/queries').send({ query: 'seniors in Tampa Bay' }).expect(422);

      expect(response.body.error).toBe('NEEDS_CLARIFICATION');
      expect(response.body.interpretations).toHaveLength(2);
      expect(mockRepairQuery).not.toHaveBeenCalled();
      expect(mockMcpExecuteQuery).not.toHaveBeenCalled();
    });

    it('does not spend a repair call when the model judged the question unanswerable', async () => {
      mockAnalyzeQuery.mockResolvedValueOnce({ ...analysisFor(['Ohio']), sqlQuery: '' });
      await request(app).post('/api/v1/queries').send({ query: 'weather in Ohio' }).expect(422);
      expect(mockRepairQuery).not.toHaveBeenCalled();
    });
  });
});
