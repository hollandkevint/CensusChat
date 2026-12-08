import { Router } from 'express';
import { anthropicService } from '../services/anthropicService';
import { queryRateLimit, censusApiUserRateLimit } from '../middleware/rateLimiting';
import { FallbackService, CensusApiErrorType } from '../services/fallbackService';
import { getVintageLabelForQuery, tablesReferencedBy } from '../utils/dataVintage';
import { QueryReceipt } from '../models/query.models';
import { HealthcareMeasure, measuresUsed } from '../measures/healthcareMeasures';
import { randomUUID } from 'crypto';
import { ModelUsage, addUsage, estimateCostUsd, outcomeForStatus, recordQueryTrace } from '../utils/queryTrace';
import { getDuckDBPool } from '../utils/duckdbPool';
import { mapStateAbbreviationsInQuery } from '../utils/stateMapper';
import { getCensusChat_MCPClient } from '../mcp/mcpClient';
import { getHealthcareAnalyticsModule } from '../modules/healthcare_analytics';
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

// Feature flag for Agent SDK usage (gradual rollout)
const USE_AGENT_SDK = process.env.USE_AGENT_SDK === 'true';

// Healthcare analytics helper function using FDB-MCP module
async function tryHealthcareAnalytics(query: string, analysis: any): Promise<any> {
  try {
    console.log('🏥 Initializing healthcare analytics module...');

    // Get the healthcare analytics module instance
    const healthcareModule = getHealthcareAnalyticsModule({
      enableCaching: true,
      cacheTTLSeconds: 300,
      maxConcurrentQueries: 5,
      queryTimeoutSeconds: 10,
      enableExternalDataSources: false // Start with internal data
    });

    // Extract geographic parameters from analysis
    const locations = analysis?.analysis?.entities?.locations ||
                     analysis?.entities?.geography ||
                     ['Florida']; // Default fallback

    // Build query request for the healthcare analytics module
    const queryRequest = {
      naturalLanguageQuery: query,
      parameters: {
        geography_type: 'state' as const, // Start with state level for broader coverage
        geography_codes: locations,
        // Add other parameters based on query content
        ...(query.toLowerCase().includes('medicare') && { focus_area: 'medicare' }),
        ...(query.toLowerCase().includes('health') && { focus_area: 'population_health' }),
        ...(query.toLowerCase().includes('facility') && { focus_area: 'facility_adequacy' })
      }
    };

    console.log('📊 Executing healthcare analytics query:', {
      query: query.substring(0, 100) + '...',
      geography: locations,
      queryType: queryRequest.parameters.focus_area || 'general'
    });

    // Execute the query through the healthcare analytics module
    const result = await healthcareModule.executeQuery(queryRequest);

    if (result.success && result.data.length > 0) {
      console.log(`✅ Healthcare analytics successful: ${result.metadata.recordCount} records`);

      return {
        success: true,
        data: result.data,
        metadata: {
          recordCount: result.metadata.recordCount,
          dataSource: result.metadata.federatedSources.join(', '),
          executionTime: result.metadata.executionTime,
          confidenceLevel: result.metadata.confidenceLevel,
          queryPattern: result.metadata.queryPattern
        }
      };
    } else {
      console.log('⚠️ Healthcare analytics returned no data');
      return {
        success: false,
        error: result.error || 'No data returned from healthcare analytics'
      };
    }

  } catch (error) {
    console.error('❌ Healthcare analytics execution failed:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown healthcare analytics error'
    };
  }
}

// POST /api/v1/queries
router.post('/', queryRateLimit, censusApiUserRateLimit, async (req, res) => {
  const startTime = Date.now();
  const traceId = randomUUID();
  const traced: { usage?: ModelUsage; receipt?: QueryReceipt } = {};
  res.on('finish', () => {
    recordQueryTrace({
      traceId,
      timestamp: new Date(startTime).toISOString(),
      question: typeof req.body?.query === 'string' ? req.body.query : '',
      outcome: outcomeForStatus(res.statusCode),
      httpStatus: res.statusCode,
      latencyMs: Date.now() - startTime,
      usage: traced.usage,
      costUsd: estimateCostUsd(traced.usage),
      executedSql: traced.receipt?.executedSql,
      rowCount: traced.receipt?.rowCount,
      vintage: traced.receipt?.vintage,
      measures: traced.receipt?.measures.map((m) => m.id),
    });
  });
  console.log('🔍 Query route started, processing request...');

  try {
    console.log('📦 Parsing request body...');
    const { query } = req.body;
    console.log('📦 Request body parsed successfully, query:', query);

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
    // complete. Overridable via QUERY_TIMEOUT_MS for testing and tuning.
    const timeoutMs = parseInt(process.env.QUERY_TIMEOUT_MS || '30000', 10);
    console.log(`⏱️ Setting up ${timeoutMs}ms timeout...`);
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('Query processing timeout')), timeoutMs);
    });
    console.log('✅ Timeout configured');

    // Process query with MCP validation service
    const processQuery = async () => {
      try {
        console.log('🤖 Starting MCP validation service...');

        // Step 0: Map state abbreviations to full names (CA → California)
        const preprocessedQuery = mapStateAbbreviationsInQuery(query);
        console.log(`📝 Preprocessed query: "${preprocessedQuery}"`);

        // Agent SDK path (opt-in via feature flag)
        if (USE_AGENT_SDK) {
          console.log('🤖 Using Agent SDK for query processing...');

          // Comparisons go to the Agent SDK, which reads data only through MCP tools
          const isComparison = isComparisonQuery(preprocessedQuery);

          if (isComparison) {
            console.log('📊 Comparison query detected - using AgentSdkService with parallel execution');
            const agentSdkService = new AgentSdkService();
            const agentResult = await agentSdkService.queryComparison(preprocessedQuery);

            if (agentResult.success && agentResult.data) {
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
                },
              };
            }
            console.warn('AgentSdkService comparison failed, using the standard flow:', agentResult.error);
          }

          // Non-comparison queries use the standard flow below. The older
          // AgentService asked the model for rows without giving it data
          // access, so it could return invented numbers; it is not routed.
        }

        // Step 1: Use MCP service to analyze and validate the query
        let analysis;
        try {
          analysis = await anthropicService.analyzeQuery(preprocessedQuery);
        } catch (analysisError) {
          const message = analysisError instanceof Error ? analysisError.message : 'Unknown error';
          throw new Error(`MCP validation failed: ${message}`);
        }
        console.log('✅ MCP analysis complete:', analysis);
        traced.usage = analysis.usage;

        // An ambiguous question gets the readings back, not a guess.
        const interpretations = analysis.interpretations?.filter((i) => i.trim()) ?? [];
        if (!analysis.sqlQuery?.trim() && interpretations.length >= 2) {
          throw new NeedsClarificationError(interpretations);
        }

        // Step 1.5: Check if this is a healthcare analytics request that should use MCP tools
        const useHealthcareAnalytics = analysis.analysis.intent === 'demographics' &&
          (query.toLowerCase().includes('medicare') ||
           query.toLowerCase().includes('health') ||
           query.toLowerCase().includes('facility') ||
           query.toLowerCase().includes('eligibility'));

        console.log('🗄️ Starting data query section...');
        // Step 2: Try healthcare analytics first if applicable, then DuckDB
        let data: any[] = [];
        let totalRecords = 0;
        let dataSource = '';
        let usedDuckDB = false;
        let usedMCPAnalytics = false;
        let receipt: QueryReceipt | undefined;

        // Try MCP healthcare analytics first if applicable
        if (useHealthcareAnalytics) {
          try {
            console.log('🏥 Attempting MCP healthcare analytics...');

            const mcpResult = await tryHealthcareAnalytics(query, analysis);
            if (mcpResult.success) {
              data = mcpResult.data;
              totalRecords = mcpResult.metadata.recordCount;
              dataSource = mcpResult.metadata.dataSource;
              usedMCPAnalytics = true;
              console.log('✅ MCP healthcare analytics successful');
            } else {
              console.log('⚠️ MCP healthcare analytics failed, falling back to DuckDB');
            }
          } catch (mcpError) {
            console.warn('⚠️ MCP analytics error, falling back to DuckDB:', mcpError);
          }
        }

        // If MCP analytics didn't work, try regular DuckDB query with MCP validation
        if (!usedMCPAnalytics) {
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
              mcpResult = await mcpClient.executeQuery(sqlQuery);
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
              console.error('❌ MCP validation failed:', mcpResult.validationErrors);
              const problems: string[] = mcpResult.validationErrors.map(
                (e: { message?: string }) => e.message || String(e)
              );
              const refuse = () =>
                new CannotAnswerError('The generated SQL did not pass the security validator.', [
                  ...problems,
                  ...REPHRASE_HINTS,
                ]);
              if (attempts > MAX_REPAIRS) throw refuse();

              let repaired;
              try {
                repaired = await anthropicService.repairQuery(query, sqlQuery, problems);
              } catch (repairError) {
                console.warn('⚠️ SQL repair failed:', repairError);
                throw refuse();
              }
              traced.usage = addUsage(traced.usage, repaired?.usage);
              const next = repaired?.sqlQuery?.trim();
              if (!next) throw refuse();
              console.log('🔁 Retrying with repaired SQL');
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
            console.log(`   Sanitized SQL: ${mcpResult.result.metadata.sanitizedSQL?.substring(0, 100)}...`);

          } catch (duckDbError) {
            // Never substitute sample rows for real data. A failed lookup is
            // reported as unavailable so nobody acts on invented numbers.
            const reason = duckDbError instanceof Error ? duckDbError.message : String(duckDbError);
            if (duckDbError instanceof DataUnavailableError || duckDbError instanceof CannotAnswerError) {
              throw duckDbError;
            }
            throw new DataUnavailableError(reason);
          }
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
            usedMCPAnalytics,
            receipt,
            traceId,
            analysis
          }
        };
      } catch (error) {
        if (
          error instanceof DataUnavailableError ||
          error instanceof CannotAnswerError ||
          error instanceof NeedsClarificationError
        ) {
          throw error;
        }
        throw new Error(`Query processing failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    };

    // Race between query processing and timeout
    const result = await Promise.race([processQuery(), timeout]);

    // Convert BigInts to strings for JSON serialization
    const serializedResult = JSON.parse(JSON.stringify(result, (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value
    ));

    res.json(serializedResult);

  } catch (error) {
    const queryTime = (Date.now() - startTime) / 1000;

    // Handle timeout specifically
    if (error instanceof Error && error.message === 'Query processing timeout') {
      return res.status(408).json({
        success: false,
        message: 'Query processing took too long. Please try a simpler query or try again.',
        error: 'TIMEOUT',
        queryTime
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

    // Handle validation errors with helpful suggestions
    if (error instanceof Error && error.message.includes('MCP validation failed')) {
      const suggestions = FallbackService.getSuggestions(CensusApiErrorType.INVALID_QUERY);

      return res.status(400).json({
        success: false,
        message: 'I had trouble understanding your query. Please try rephrasing or being more specific.',
        error: 'VALIDATION_ERROR',
        suggestions,
        queryTime,
        fallbackUsed: false,
        errorType: CensusApiErrorType.INVALID_QUERY
      });
    }

    // Handle other errors with fallback
    console.error('Query processing error:', error);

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