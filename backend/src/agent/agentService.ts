/**
 * Agent Service - Anthropic SDK wrapper for CensusChat with structured outputs
 * Uses @anthropic-ai/sdk with Zod schema validation for type-safe responses
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import {
  CLAUDE_MODEL,
  ClaudeStopError,
  assertUsableStop,
  refusalFallbackParams,
} from "../services/claudeClient";
import { z } from "zod";
import { QueryResponseSchema, QueryResponse } from "./schemas";
import { regionAnalyzerConfig, RegionAnalysisResultSchema } from "./agents";
import { getMcpConfig, CENSUS_TOOLS } from "./mcpConfig";
import { getSessionManager, SessionContext } from "./sessionManager";

const anthropic = new Anthropic();

// Re-export for external use
export { regionAnalyzerConfig, RegionAnalysisResultSchema, getMcpConfig, CENSUS_TOOLS };

export interface AgentQueryOptions {
  model?: string;
  maxTokens?: number;
  systemPrompt?: string;
}

export interface AgentQueryResult<T> {
  success: boolean;
  data?: T;
  error?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
}

/**
 * Query with structured output and schema validation
 * Uses Anthropic API with Zod schema converted to JSON Schema
 */
export async function queryWithSchema<T extends z.ZodType>(
  prompt: string,
  schema: T,
  options: AgentQueryOptions = {}
): Promise<AgentQueryResult<z.infer<T>>> {
  return parseWithSchema(
    prompt,
    schema,
    options.systemPrompt ?? "You are a helpful census data analyst.",
    options
  );
}

/**
 * One structured-output call. The API constrains the reply to the schema,
 * so there is no JSON scraping or retry-on-parse-failure.
 */
async function parseWithSchema<T extends z.ZodType>(
  prompt: string,
  schema: T,
  system: string,
  options: AgentQueryOptions
): Promise<AgentQueryResult<z.infer<T>>> {
  try {
    const response = await anthropic.beta.messages.parse({
      model: options.model || CLAUDE_MODEL,
      max_tokens: options.maxTokens || 16000,
      ...refusalFallbackParams(options.model || CLAUDE_MODEL),
      output_config: { format: betaZodOutputFormat(schema) },
      system,
      messages: [{ role: "user", content: prompt }],
    });

    assertUsableStop(response);
    if (response.parsed_output == null) {
      return { success: false, error: "No structured output in response" };
    }

    return {
      success: true,
      data: response.parsed_output as z.infer<T>,
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof ClaudeStopError || error instanceof Error
          ? error.message
          : "Unknown error",
    };
  }
}

// Comparison response schema
export const ComparisonResponseSchema = z.object({
  success: z.boolean(),
  comparison: z.object({
    regions: z.array(
      z.object({
        region_name: z.string(),
        total_population: z.number(),
        seniors_65_plus: z.number().optional(),
        median_income: z.number().optional(),
        key_metrics: z.record(z.string(), z.unknown()).optional(),
      })
    ),
    summary: z.string(),
    differences: z.array(z.string()).optional(),
  }),
  explanation: z.string(),
});

export type ComparisonResponse = z.infer<typeof ComparisonResponseSchema>;

/**
 * Detect if a query is a comparison request
 */
export function isComparisonQuery(prompt: string): boolean {
  const comparisonPatterns = [
    /\bcompare\b/i,
    /\bvs\.?\b/i,
    /\bversus\b/i,
    /\bdifference between\b/i,
    /\bhow does.*compare\b/i,
    /\bwhich.*better\b/i,
  ];
  return comparisonPatterns.some((pattern) => pattern.test(prompt));
}

/**
 * @deprecated Not grounded: the model gets no data access here, so any
 * numbers it returns are recalled, not queried. The query route uses
 * AgentSdkService (MCP tools) for comparisons instead.
 *
 * Compare multiple regions
 * Example: "Compare Tampa Bay vs Phoenix for Medicare eligible population"
 */
export async function queryComparison(
  prompt: string,
  options: AgentQueryOptions = {}
): Promise<AgentQueryResult<ComparisonResponse>> {
  const systemPrompt = `You are a census data analyst for CensusChat specializing in regional comparisons.
Fill the comparison schema. Put the notable differences in "differences" and a short narrative in "explanation".`;

  return parseWithSchema(
    `Compare the following regions: ${prompt}`,
    ComparisonResponseSchema,
    systemPrompt,
    { ...options, maxTokens: options.maxTokens || 16000 }
  );
}

/**
 * @deprecated Not grounded: asks the model for rows without data access.
 * Use the standard query flow (anthropicService + MCP execute_query).
 */
export async function queryCensus(
  prompt: string,
  options: AgentQueryOptions = {}
): Promise<AgentQueryResult<QueryResponse>> {
  const systemPrompt = `You are a census data analyst for CensusChat.
When answering queries about census data, respond with JSON in this exact format:
{
  "success": true/false,
  "data": [array of data records],
  "metadata": {
    "rowCount": number,
    "hasMore": boolean,
    "tables": ["table names used"],
    "columns": ["column names"]
  },
  "explanation": "Brief explanation of results",
  "suggestedRefinements": ["optional array of follow-up suggestions"]
}`;

  return queryWithSchema(prompt, QueryResponseSchema, {
    ...options,
    systemPrompt,
  });
}

/**
 * @deprecated Built on queryCensus/queryComparison, which are not grounded.
 * Kept for API compatibility; the query route no longer calls it.
 *
 * AgentService class for stateful usage with session management
 * Sessions enable follow-up queries like "Now filter to income > $75K" that reference prior context
 */
export class AgentService {
  private model: string;
  private systemPrompt?: string;
  private userId: string;
  private sessionManager = getSessionManager();

  constructor(options?: { model?: string; systemPrompt?: string; userId?: string }) {
    this.model = options?.model || CLAUDE_MODEL;
    this.systemPrompt = options?.systemPrompt;
    this.userId = options?.userId || `anonymous-${Date.now()}`;
  }

  async query(
    prompt: string
  ): Promise<AgentQueryResult<QueryResponse | ComparisonResponse>> {
    // Retrieve session context for conversational follow-up
    const sessionId = this.sessionManager.getSessionIdForUser(this.userId);
    let contextPrompt = prompt;

    if (sessionId) {
      const session = this.sessionManager.getSession(sessionId);
      if (session?.lastQuery && session?.lastResult) {
        // Inject prior context for follow-up queries
        contextPrompt = this.buildContextualPrompt(prompt, session);
      }
    }

    // Detect comparison queries and route appropriately
    if (isComparisonQuery(contextPrompt)) {
      const result = await queryComparison(contextPrompt, {
        model: this.model,
      });

      // Store session for conversational context
      if (result.success) {
        this.sessionManager.storeSession(
          this.userId,
          `session-${Date.now()}`,
          prompt,
          result.data
        );
      }

      return result as AgentQueryResult<QueryResponse | ComparisonResponse>;
    }

    // Standard query
    const result = await queryCensus(contextPrompt, {
      model: this.model,
      systemPrompt: this.systemPrompt,
    });

    // Store session for conversational context
    if (result.success) {
      this.sessionManager.storeSession(
        this.userId,
        `session-${Date.now()}`,
        prompt,
        result.data
      );
    }

    return result;
  }

  /**
   * Build a prompt with prior context for follow-up queries
   * Enables conversational patterns like "Now filter to income > $75K"
   */
  private buildContextualPrompt(prompt: string, session: SessionContext): string {
    const priorContext = `
Previous query: "${session.lastQuery}"
Previous result summary: ${this.summarizeResult(session.lastResult)}

Current query: "${prompt}"

If the current query references "it", "that", "these", or uses refinement language like "now filter", "also show", "but only", interpret in context of the previous query.`;

    return priorContext;
  }

  /**
   * Summarize a result for context injection
   */
  private summarizeResult(result: unknown): string {
    if (!result) return "No prior result";
    const r = result as Record<string, unknown>;
    if (r.data && Array.isArray(r.data)) {
      return `${r.data.length} rows of data`;
    }
    if (r.comparison && typeof r.comparison === "object") {
      const comp = r.comparison as { regions?: unknown[] };
      return `Comparison of ${comp.regions?.length || 0} regions`;
    }
    return "Prior query completed";
  }

  async queryWithSchema<T extends z.ZodType>(
    prompt: string,
    schema: T
  ): Promise<AgentQueryResult<z.infer<T>>> {
    return queryWithSchema(prompt, schema, {
      model: this.model,
      systemPrompt: this.systemPrompt,
    });
  }

  /**
   * Get session ID for current user
   */
  getSessionId(): string | undefined {
    return this.sessionManager.getSessionIdForUser(this.userId);
  }

  /**
   * Clear session (for logout or session reset)
   */
  clearSession(): void {
    this.sessionManager.clearUserSessions(this.userId);
  }
}
