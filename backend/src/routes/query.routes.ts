import { Router } from 'express';
import { anthropicService } from '../services/anthropicService';
import { queryRateLimit, censusApiUserRateLimit } from '../middleware/rateLimiting';
import { FallbackService } from '../services/fallbackService';
import { getVintageLabelForQuery, tablesReferencedBy } from '../utils/dataVintage';
import { QueryReceipt } from '../models/query.models';
import { HealthcareMeasure, measuresUsed } from '../measures/healthcareMeasures';
import { randomUUID } from 'crypto';
import {
  ModelUsage,
  addUsage,
  estimateCostUsd,
  fingerprintText,
  outcomeForStatus,
  recordQueryTrace,
} from '../utils/queryTrace';
import { getDuckDBPool } from '../utils/duckdbPool';
import { mapStateAbbreviationsInQuery } from '../utils/stateMapper';
import { getCensusChat_MCPClient } from '../mcp/mcpClient';
import { getAuditLogger } from '../utils/auditLogger';
import { censusChatSecurityPolicy } from '../validation/sqlSecurityPolicies';
import { isComparisonQuery } from '../agent/agentService';
import { AgentSdkService } from '../agent/agentSdkService';

const router = Router();

/** Raised when the census database cannot answer. Maps to HTTP 503. */
class DataUnavailableError extends Error {
  constructor(reason: string) {
    super(`Census data unavailable: ${reason}`);
    this.name = 'DataUnavailableError';
  }
}

/** Raised when the model service cannot complete analysis or repair. */
class ModelUnavailableError extends Error {
  constructor(reason: string) {
    super(`Query model unavailable: ${reason}`);
    this.name = 'ModelUnavailableError';
  }
}

/**
 * The model produced no SQL, or SQL the validator rejected. We refuse rather
 * than run a substitute query, because a substitute answers a different
 * question than the one asked.
 */
class CannotAnswerError extends Error {
  constructor(reason: string, readonly howToFix: string[]) {
    super(reason);
    this.name = 'CannotAnswerError';
  }
}

const ROW_CAP = censusChatSecurityPolicy.maxRowLimit;
/** Repair attempts after the validator rejects the model's SQL. */
const MAX_REPAIRS = 1;

/** The question has several readings that change the numbers. */
class NeedsClarificationError extends Error {
  constructor(readonly interpretations: string[]) {
    super('The question can be read more than one way.');
    this.name = 'NeedsClarificationError';
  }
}

class QueryTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Query processing timeout after ${timeoutMs}ms`);
    this.name = 'QueryTimeoutError';
  }
}

class RequestCancelledError extends Error {
  constructor() {
    super('Query request was cancelled by the client');
    this.name = 'RequestCancelledError';
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new RequestCancelledError();
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal);
}

/** Plain-language caveats a reader needs before acting on these numbers. */
function receiptCaveats(measures: HealthcareMeasure[], rowCount: number): string[] {
  const caveats = measures.flatMap((m) => (m.caveat ? [m.caveat] : []));
  if (rowCount >= ROW_CAP) {
    caveats.push(`Results stop at the ${ROW_CAP}-row limit; narrow the question to see everything.`);
  }
  return caveats;
}

const REPHRASE_HINTS = [
  'Name the geography (for example a state or county) and the measure you want.',
  'Ask about one measure at a time, such as population 65+ or median income.',
];

// Feature flag for Agent SDK usage (gradual rollout). Read at request time so
// a process can change the flag between requests without a stale module copy.
const useAgentSdk = (): boolean => process.env.USE_AGENT_SDK === 'true';

function textLogFields(value: unknown, prefix: string): Record<string, unknown> {
  if (typeof value !== 'string') return { [`${prefix}Type`]: typeof value };
  return {
    [`${prefix}Length`]: value.length,
    [`${prefix}Fingerprint`]: fingerprintText(value),
  };
}

function sqlLogFields(sql: unknown): Record<string, unknown> {
  return {
    hasSql: typeof sql === 'string' && sql.trim().length > 0,
    ...textLogFields(sql, 'sql'),
  };
}

function analysisLogFields(analysis: {
  analysis?: { intent?: unknown; outputFormat?: unknown; confidence?: unknown };
  sqlQuery?: unknown;
  interpretations?: unknown;
  usage?: unknown;
}): Record<string, unknown> {
  return {
    ...sqlLogFields(analysis.sqlQuery),
    interpretationCount: Array.isArray(analysis.interpretations) ? analysis.interpretations.length : 0,
    intent: analysis.analysis?.intent,
    outputFormat: analysis.analysis?.outputFormat,
    confidence: analysis.analysis?.confidence,
    hasUsage: Boolean(analysis.usage),
  };
}

function errorLogFields(error: unknown): Record<string, unknown> {
  return {
    errorName: error instanceof Error ? error.name : typeof error,
  };
}

// POST /api/v1/queries
router.post('/', queryRateLimit, censusApiUserRateLimit, async (req, res) => {
  const startTime = Date.now();
  const traceId = randomUUID();
  const traced: { usage?: ModelUsage; receipt?: QueryReceipt } = {};
  let timeoutHandle: NodeJS.Timeout | undefined;
  let onRequestAborted: (() => void) | undefined;
  let onResponseClosed: (() => void) | undefined;
  let traceRecorded = false;
  const recordFinishedTrace = (statusCode: number) => {
    if (traceRecorded) return;
    traceRecorded = true;
    recordQueryTrace({
      traceId,
      timestamp: new Date(startTime).toISOString(),
      question: typeof req.body?.query === 'string' ? req.body.query : '',
      outcome: outcomeForStatus(statusCode),
      httpStatus: statusCode,
      latencyMs: Date.now() - startTime,
      usage: traced.usage,
      costUsd: estimateCostUsd(traced.usage),
      executedSql: traced.receipt?.executedSql,
      rowCount: traced.receipt?.rowCount,
      vintage: traced.receipt?.vintage,
      measures: traced.receipt?.measures.map((m) => m.id),
    });
  };
  res.on('finish', () => recordFinishedTrace(res.statusCode));
  res.on('close', () => {
    if (!res.writableFinished) {
      onResponseClosed?.();
      recordFinishedTrace(499);
    }
  });
  console.log('🔍 Query route started, processing request...');

  try {
    console.log('📦 Parsing request body...');
    const { query } = req.body;
    console.log('📦 Request body parsed successfully:', textLogFields(query, 'query'));

    console.log('🔍 Starting input validation...');
    // Validate input
    if (!query || typeof query !== 'string') {
      console.log('❌ Input validation failed: query is invalid');
      return res.status(400).json({
        success: false,
        message: 'Query is required and must be a string',
        error: 'INVALID_INPUT'
      });
    }
    console.log('✅ Input validation passed');

    // Timeout budget (default 30s) allows MCP validation and Anthropic API to
    // complete. The same abort signal reaches every upstream call, so a 408
    // does not leave model or database work running after the response.
    const parsedTimeoutMs = Number.parseInt(process.env.QUERY_TIMEOUT_MS || '30000', 10);
    const timeoutMs = Number.isFinite(parsedTimeoutMs) && parsedTimeoutMs > 0 ? parsedTimeoutMs : 30000;
    const abortController = new AbortController();
    const timeoutError = new QueryTimeoutError(timeoutMs);
    let rejectRequestCancellation: ((reason: Error) => void) | undefined;
    const requestCancelled = new Promise<never>((_, reject) => {
      rejectRequestCancellation = reject;
    });
    const cancelRequest = () => {
      if (abortController.signal.aborted) return;
      const cancellation = new RequestCancelledError();
      abortController.abort(cancellation);
      rejectRequestCancellation?.(cancellation);
    };
    onRequestAborted = cancelRequest;
    onResponseClosed = () => {
      if (!res.writableFinished) cancelRequest();
    };
    req.once('aborted', onRequestAborted);
    if (req.aborted) onRequestAborted();
    console.log(`⏱️ Setting up ${timeoutMs}ms timeout...`);

    // Process query with MCP validation service
    const processQuery = async (signal: AbortSignal) => {
      try {
        throwIfAborted(signal);
        console.log('🤖 Starting MCP validation service...');

        // Step 0: Map state abbreviations to full names (CA → California)
        const preprocessedQuery = mapStateAbbreviationsInQuery(query);
        console.log('📝 Query preprocessed:', {
          ...textLogFields(query, 'query'),
          ...textLogFields(preprocessedQuery, 'preprocessedQuery'),
          changed: preprocessedQuery !== query,
        });

        // Agent SDK path (opt-in via feature flag)
        if (useAgentSdk()) {
          console.log('🤖 Using Agent SDK for query processing...');

          // Comparisons go to the Agent SDK, which reads data only through MCP tools
          const isComparison = isComparisonQuery(preprocessedQuery);

          if (isComparison) {
            console.log('📊 Comparison query detected - using AgentSdkService with parallel execution');
            const agentSdkService = new AgentSdkService();
            const agentResult = await agentSdkService.queryComparison(preprocessedQuery, { abortController });
            throwIfAborted(signal);

            // The comparison adapter currently does not expose the SQL, table,
            // vintage and row count needed for a receipt. Never report its
            // success as an answer until that provenance exists.
            if (agentResult.success && agentResult.data?.receipt) {
              traced.receipt = agentResult.data.receipt;
              const queryTime = (Date.now() - startTime) / 1000;
              return {
                success: true,
                message: `Comparison complete for ${agentResult.data.comparison.regions.length} regions`,
                data: agentResult.data.comparison.regions,
                comparison: agentResult.data.comparison,
                metadata: {
                  queryTime,
                  totalRecords: agentResult.data.comparison.regions.length,
                  dataSource: 'Agent SDK with parallel MCP',
                  usedAgentSDK: true,
                  parallelExecution: true,
                  analysis: { explanation: agentResult.data.explanation },
                  receipt: agentResult.data.receipt,
                },
              };
            }
            console.warn(
              'AgentSdkService comparison did not provide a receipt; using standard flow',
              { success: agentResult.success, hasData: Boolean(agentResult.data) }
            );
          }

          // Non-comparison queries use the standard flow below. The older
          // AgentService asked the model for rows without giving it data
          // access, so it could return invented numbers; it is not routed.
        }

        // Step 1: Use MCP service to analyze and validate the query
        let analysis;
        try {
          analysis = await anthropicService.analyzeQuery(preprocessedQuery, signal);
          throwIfAborted(signal);
        } catch (analysisError) {
          if (signal.aborted) throw abortReason(signal);
          const message = analysisError instanceof Error ? analysisError.message : 'Unknown error';
          throw new ModelUnavailableError(message);
        }
        console.log('✅ MCP analysis complete:', analysisLogFields(analysis));
        traced.usage = analysis.usage;

        // An ambiguous question gets the readings back, not a guess.
        const interpretations = analysis.interpretations?.filter((i) => i.trim()) ?? [];
        if (!analysis.sqlQuery?.trim() && interpretations.length >= 2) {
          throw new NeedsClarificationError(interpretations);
        }

        // Step 2: run the model's SQL through the MCP validator and DuckDB.
        let data: any[] = [];
        let totalRecords = 0;
        let dataSource = '';
        let usedDuckDB = false;
        let receipt: QueryReceipt | undefined;
        try {
          console.log('🐦 Attempting DuckDB query with MCP validation...');

          // Run the model's SQL as written. If there is none, refuse: never
          // patch or replace it with a query for a different question.
          let sqlQuery = analysis.sqlQuery?.trim();
          if (!sqlQuery) {
            throw new CannotAnswerError('No SQL was generated for this question.', REPHRASE_HINTS);
          }

          console.log('🔒 Validating SQL with MCP security layer...');
          const mcpClient = getCensusChat_MCPClient();

          // Execute, observe, and repair at most MAX_REPAIRS times. The model
          // sees exactly why the validator rejected its SQL; it never sees a
          // substitute query, and the loop never widens what is asked.
          let attempts = 0;
          let mcpResult;
          for (;;) {
            attempts++;
            throwIfAborted(signal);
            mcpResult = await mcpClient.executeQuery(sqlQuery, signal);
            throwIfAborted(signal);
            if (mcpResult.success) break;

            getAuditLogger().logValidationFailure(
              query,
              sqlQuery,
              mcpResult.validationErrors || [{ message: mcpResult.error }]
            );

            // Rejected SQL means we cannot answer as asked (422). Anything else,
            // such as a database or transport error, means the data is unavailable (503).
            if (!mcpResult.validationErrors?.length) {
              throw new DataUnavailableError(mcpResult.error || 'Unknown error');
            }
            console.error('❌ MCP validation failed:', {
              ...sqlLogFields(sqlQuery),
              errorCount: mcpResult.validationErrors.length,
              attempt: attempts,
            });
            const problems: string[] = mcpResult.validationErrors.map(
              (e: { message?: string }) => e.message || String(e)
            );
            const refuse = () =>
              new CannotAnswerError('The generated SQL did not pass the security validator.', [
                ...problems,
                ...REPHRASE_HINTS,
              ]);
            if (attempts > MAX_REPAIRS) throw refuse();
            // A repair is a second model call; skip it once half the time budget is gone.
            if (Date.now() - startTime > timeoutMs / 2) throw refuse();

            let repaired;
            try {
              repaired = await anthropicService.repairQuery(query, sqlQuery, problems, signal);
              throwIfAborted(signal);
            } catch (repairError) {
              if (signal.aborted) throw abortReason(signal);
              console.warn('⚠️ SQL repair failed:', errorLogFields(repairError));
              throw new ModelUnavailableError(
                repairError instanceof Error ? repairError.message : 'SQL repair failed'
              );
            }
            traced.usage = addUsage(traced.usage, repaired?.usage);
            const next = repaired?.sqlQuery?.trim();
            if (!next) throw refuse();
            console.log('🔁 Retrying with repaired SQL:', {
              attempt: attempts,
              ...sqlLogFields(next),
            });
            sqlQuery = next;
          }

          data = mcpResult.result.data;
          totalRecords = mcpResult.result.metadata.rowCount;
          const executedSql = mcpResult.result.metadata.sanitizedSQL || sqlQuery;
          // Label the vintage the DATA carries, not the one the code targets.
          // An unstamped DB predates vintage tracking, so claim nothing.
          const loadedVintage = await getVintageLabelForQuery(
            (vintageSql) => getDuckDBPool().query(vintageSql),
            sqlQuery
          );
          dataSource = loadedVintage
            ? `DuckDB Production (MCP Validated) · ${loadedVintage}`
            : 'DuckDB Production (MCP Validated)';
          usedDuckDB = true;
          const measures = measuresUsed(query, executedSql);
          receipt = {
            executedSql,
            source: 'model',
            table: tablesReferencedBy(executedSql).join(', '),
            vintage: loadedVintage,
            rowCount: totalRecords,
            measures: measures.map(({ id, name, definition }) => ({ id, name, definition })),
            attempts,
            caveats: receiptCaveats(measures, totalRecords),
          };
          traced.receipt = receipt;

          // Log successful execution
          const auditLogger = getAuditLogger();
          const queryTime = (Date.now() - startTime) / 1000;
          auditLogger.logSuccess(
            query,
            sqlQuery,
            mcpResult.result.metadata.sanitizedSQL,
            totalRecords,
            queryTime
          );

          console.log('✅ MCP validation passed, query executed successfully');
          console.log(`   Rows returned: ${totalRecords}`);
          console.log('   SQL metadata:', sqlLogFields(mcpResult.result.metadata.sanitizedSQL || sqlQuery));

        } catch (duckDbError) {
          // Never substitute sample rows for real data. A failed lookup is
          // reported as unavailable so nobody acts on invented numbers.
          if (signal.aborted) throw abortReason(signal);
          const reason = duckDbError instanceof Error ? duckDbError.message : String(duckDbError);
          if (duckDbError instanceof DataUnavailableError || duckDbError instanceof CannotAnswerError) {
            throw duckDbError;
          }
          throw new DataUnavailableError(reason);
        }

        const queryTime = (Date.now() - startTime) / 1000;

        return {
          success: true,
          message: `Found ${totalRecords} records matching your query`,
          data,
          metadata: {
            queryTime,
            totalRecords,
            dataSource,
            usedDuckDB,
            receipt,
            traceId,
            analysis
          }
        };
      } catch (error) {
        if (signal.aborted) throw abortReason(signal);
        if (
          error instanceof DataUnavailableError ||
          error instanceof CannotAnswerError ||
          error instanceof NeedsClarificationError ||
          error instanceof ModelUnavailableError ||
          error instanceof QueryTimeoutError ||
          error instanceof RequestCancelledError
        ) {
          throw error;
        }
        throw new Error(`Query processing failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    };

    // Race the work against the deadline and client cancellation. The work
    // promise is kept handled after the race so an aborted upstream rejection
    // cannot become an unhandled process error.
    const processPromise = processQuery(abortController.signal);
    void processPromise.catch(() => undefined);
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        if (!abortController.signal.aborted) abortController.abort(timeoutError);
        reject(timeoutError);
      }, timeoutMs);
    });
    const result = await Promise.race([processPromise, timeoutPromise, requestCancelled]);

    // Convert BigInts to strings for JSON serialization
    const serializedResult = JSON.parse(JSON.stringify(result, (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value
    ));

    res.json(serializedResult);
    clearTimeout(timeoutHandle);
    if (onRequestAborted) req.off('aborted', onRequestAborted);

  } catch (error) {
    const queryTime = (Date.now() - startTime) / 1000;
    clearTimeout(timeoutHandle);
    if (onRequestAborted) req.off('aborted', onRequestAborted);

    // Handle timeout specifically
    if (error instanceof QueryTimeoutError) {
      return res.status(408).json({
        success: false,
        message: 'Query processing took too long. Please try a simpler query or try again.',
        error: 'TIMEOUT',
        queryTime
      });
    }

    if (error instanceof RequestCancelledError) {
      recordFinishedTrace(499);
      // The client has already gone away when `aborted` fires; do not try to
      // write a 499 onto a destroyed socket. The trace still records the
      // cancellation through the request's final status when available.
      if (req.aborted || req.destroyed || res.headersSent || res.writableEnded || res.destroyed) return;
      return res.status(499).json({
        success: false,
        message: 'The query request was cancelled before it completed.',
        error: 'CANCELLED',
        queryTime,
      });
    }

    if (error instanceof DataUnavailableError) {
      return res.status(503).json({
        success: false,
        message: 'The census database could not answer this query right now. No sample data was substituted.',
        error: 'DATA_UNAVAILABLE',
        queryTime,
        fallbackUsed: false
      });
    }

    if (error instanceof ModelUnavailableError) {
      return res.status(503).json({
        success: false,
        message: 'The query model could not complete this request right now. Please try again.',
        error: 'MODEL_UNAVAILABLE',
        queryTime,
      });
    }

    if (error instanceof NeedsClarificationError) {
      return res.status(422).json({
        success: false,
        message: 'Your question can be read more than one way, and the readings give different numbers. Which one did you mean?',
        error: 'NEEDS_CLARIFICATION',
        interpretations: error.interpretations,
        how_to_fix: error.interpretations,
        queryTime,
      });
    }

    if (error instanceof CannotAnswerError) {
      return res.status(422).json({
        success: false,
        message: `I could not answer this question as asked. ${error.message} No substitute query was run.`,
        error: 'CANNOT_ANSWER_AS_ASKED',
        how_to_fix: error.howToFix,
        queryTime,
      });
    }

    // Handle other errors with fallback
    console.error('Query processing error:', errorLogFields(error));

    // Try to provide helpful fallback even for unexpected errors
    const errorType = FallbackService.determineErrorType(error instanceof Error ? error : new Error(String(error)));
    const suggestions = FallbackService.getSuggestions(errorType);

    res.status(500).json({
      success: false,
      message: 'An unexpected error occurred processing your query. Please try again.',
      error: 'INTERNAL_ERROR',
      suggestions,
      queryTime,
      fallbackUsed: false,
      errorType
    });
  }
});

// GET /api/v1/queries/test - Simple test endpoint for debugging
router.get('/test', async (_req, res) => {
  try {
    console.log('✅ Test endpoint called successfully');
    res.json({
      success: true,
      message: 'Test endpoint working',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('❌ Test endpoint error:', error);
    res.status(500).json({
      success: false,
      message: 'Test endpoint failed',
      error: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

// GET /api/v1/queries/history
router.get('/history', async (_req, res) => {
  res.json({
    message: 'Query history endpoint - to be implemented',
    history: []
  });
});

// GET /api/v1/queries/:id
router.get('/:id', async (req, res) => {
  res.json({
    message: 'Get query by ID - to be implemented',
    id: req.params.id
  });
});

export { router as queryRoutes };
