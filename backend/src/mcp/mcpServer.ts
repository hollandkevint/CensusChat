/**
 * MCP Server Implementation with HTTP Transport
 * Implements JSON-RPC 2.0 protocol for Model Context Protocol
 * Uses StreamableHTTPServerTransport for HTTP-based client connections
 * Supports MCP Apps for interactive UI rendering
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { getDuckDBPool } from '../utils/duckdbPool';
import { getSQLValidator } from '../validation/sqlValidator';
import { CENSUS_SCHEMA } from '../validation/sqlSecurityPolicies';
import { registerDocumentTools } from './documentTools';
import { registerListeningBriefTool } from './listeningBriefTool';
import { getAuditLogger } from '../utils/auditLogger';

/**
 * Every census tool only reads. Annotations let clients skip confirmation
 * prompts for safe calls and show the right trust level.
 */
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** Shown with every validation failure so the caller knows how to fix it. */
const SQL_FIX_HINT =
  "Write one SELECT over county_data or block_group_data_expanded with a LIMIT of 1000 or less. " +
  "Call get_information_schema for the allowed columns. " +
  "Example: SELECT county_name, population, median_income FROM county_data WHERE state_name = 'Florida' ORDER BY population DESC LIMIT 20";

const SQL_DESCRIPTION =
  "One DuckDB SELECT statement. Use full state names (state_name = 'Florida', not 'FL'). " +
  'Include a LIMIT of 1000 or less. No comments or multiple statements.';

/**
 * UI resource configuration for MCP Apps
 */
interface UIResource {
  name: string;
  uri: string;
  description: string;
}

/**
 * Available UI resources for MCP Apps
 * Built by vite in mcp-apps/ and output to this directory
 */
const UI_RESOURCES: UIResource[] = [
  {
    name: 'data-table.html',
    uri: 'ui://censuschat/data-table.html',
    description: 'Interactive data table with sorting and filtering',
  },
  {
    name: 'bar-chart.html',
    uri: 'ui://censuschat/bar-chart.html',
    description: 'Bar chart visualization for categorical data',
  },
  {
    name: 'line-chart.html',
    uri: 'ui://censuschat/line-chart.html',
    description: 'Line chart visualization for time series data',
  },
];

/**
 * Load UI resource HTML from disk
 * Returns null if file doesn't exist (graceful degradation)
 */
function loadUIResource(filename: string): string | null {
  const resourcePath = join(__dirname, 'mcpApps', filename);
  if (existsSync(resourcePath)) {
    return readFileSync(resourcePath, 'utf-8');
  }
  console.warn(`[MCP] UI resource not found: ${filename} (path: ${resourcePath})`);
  return null;
}

/**
 * JSON stringify replacer that handles BigInt values
 * Converts BigInt to number if safe, otherwise to string
 */
function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') {
    // Convert to number if it's safe (within Number.MAX_SAFE_INTEGER)
    if (value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) {
      return Number(value);
    }
    // Otherwise convert to string to preserve precision
    return value.toString();
  }
  return value;
}

/**
 * Handle get_information_schema tool call
 * Returns database schema and security policy information
 */
async function handleGetInformationSchema(): Promise<{
  content: Array<{ type: 'text'; text: string }>;
}> {
  const validator = getSQLValidator();
  const schema = validator.getInformationSchema();

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            schema: CENSUS_SCHEMA,
            security_policy: schema,
          },
          null,
          2
        ),
      },
    ],
  };
}

/**
 * Handle validate_sql_query tool call
 * Validates SQL against security policies without execution
 */
async function handleValidateSQLQuery(query: string): Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}> {
  if (!query) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              valid: false,
              errors: [{ message: 'Query parameter is required' }],
              how_to_fix: SQL_FIX_HINT,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  const validator = getSQLValidator();
  const result = await validator.validateSQL(query);

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(result.valid ? result : { ...result, how_to_fix: SQL_FIX_HINT }, null, 2),
      },
    ],
    isError: !result.valid,
  };
}

/**
 * Handle execute_query tool call
 * Validates and executes SQL against the census database
 * Includes pagination metadata for UI rendering
 */
async function handleExecuteQuery(query: string): Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}> {
  if (!query) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              success: false,
              error: 'Query parameter is required',
              how_to_fix: SQL_FIX_HINT,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  const auditLogger = getAuditLogger();
  const startTime = Date.now();

  try {
    // Step 1: Validate SQL
    const validator = getSQLValidator();
    const validationResult = await validator.validateSQL(query);

    if (!validationResult.valid) {
      auditLogger.logValidationFailure(query, query, validationResult.errors || []);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                success: false,
                validationErrors: validationResult.errors,
                message: 'SQL validation failed',
                how_to_fix: SQL_FIX_HINT,
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }

    // Step 2: Execute validated SQL
    const pool = getDuckDBPool();
    const data = await pool.query(validationResult.sanitizedSQL!);

    auditLogger.logSuccess(
      query,
      query,
      validationResult.sanitizedSQL!,
      data.length,
      (Date.now() - startTime) / 1000
    );

    // Determine if there might be more rows (based on LIMIT in query)
    const limitMatch = query.match(/\bLIMIT\s+(\d+)/i);
    const limit = limitMatch ? parseInt(limitMatch[1], 10) : null;
    const hasMore = limit !== null && data.length >= limit;

    // Get cursor for pagination (last geoid if available)
    const lastRow = data[data.length - 1];
    const nextCursor = lastRow && (lastRow.geoid || lastRow.county_fips)
      ? String(lastRow.geoid || lastRow.county_fips)
      : undefined;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              success: true,
              data,
              metadata: {
                rowCount: data.length,
                hasMore,
                nextCursor: hasMore ? nextCursor : undefined,
                tables: validationResult.tables,
                columns: validationResult.columns,
              },
              note: hasMore
                ? `Returned ${data.length} rows, the query's LIMIT. More rows may exist. Narrow with WHERE, or aggregate with GROUP BY, instead of raising the LIMIT.`
                : undefined,
            },
            jsonReplacer,
            2
          ),
        },
      ],
    };
  } catch (error) {
    console.error('[MCP] Query execution error:', error);
    auditLogger.logError(query, query, error instanceof Error ? error.message : 'Unknown error');
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              success: false,
              error: error instanceof Error ? error.message : 'Unknown error',
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
}

/**
 * Handle execute_drill_down_query tool call
 * Returns block groups within a specific county
 * Uses cursor-based pagination for efficient paging through results
 */
async function handleDrillDownQuery(
  countyFips: string,
  cursor?: string
): Promise<{
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}> {
  if (!countyFips) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              success: false,
              error: 'countyFips parameter is required',
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  // Validate FIPS code format (5 digits: 2 state + 3 county)
  if (!/^\d{5}$/.test(countyFips)) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              success: false,
              error: 'Invalid county FIPS code format. Expected 5 digits.',
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  // The cursor is interpolated into the SQL below, and this query does not pass
  // through the SQL validator. A block group geoid is exactly 12 digits, so
  // reject anything else rather than let a caller inject SQL.
  if (cursor !== undefined && !/^\d{12}$/.test(cursor)) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              success: false,
              error: 'Invalid cursor format. Expected a 12-digit block group geoid.',
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  try {
    const pool = getDuckDBPool();

    // Build query for block groups within county
    // Fetch 101 rows to detect if there are more
    const cursorCondition = cursor ? `AND geoid > '${cursor}'` : '';
    const query = `
      SELECT
        geoid,
        name,
        total_population,
        median_household_income,
        pct_65_and_over,
        pct_with_health_insurance
      FROM block_group_data_expanded
      WHERE LEFT(geoid, 5) = '${countyFips}'
      ${cursorCondition}
      ORDER BY geoid
      LIMIT 101
    `;

    const data = await pool.query(query);

    // Check if there are more results
    const hasMore = data.length > 100;
    const results = hasMore ? data.slice(0, 100) : data;

    // Get next cursor from last returned row
    const lastRow = results[results.length - 1];
    const nextCursor = hasMore && lastRow ? String(lastRow.geoid) : undefined;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              success: true,
              data: results,
              metadata: {
                rowCount: results.length,
                hasMore,
                nextCursor,
                countyFips,
                tables: ['block_group_data_expanded'],
                columns: [
                  'geoid',
                  'name',
                  'total_population',
                  'median_household_income',
                  'pct_65_and_over',
                  'pct_with_health_insurance',
                ],
              },
            },
            jsonReplacer,
            2
          ),
        },
      ],
    };
  } catch (error) {
    console.error('[MCP] Drill-down query error:', error);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              success: false,
              error: error instanceof Error ? error.message : 'Unknown error',
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
}

/**
 * Create a new MCP server instance with all tools registered
 * Each session gets its own server instance
 */
export function createMcpServer(sessionId: string): McpServer {
  const server = new McpServer({
    name: 'censuschat-mcp-server',
    version: '1.0.0',
  });

  console.log(`[MCP] Creating server for session: ${sessionId}`);

  // Register get_information_schema tool
  server.registerTool(
    'get_information_schema',
    {
      description:
        'List the census tables, their columns and types, and the SQL security policy (allowed tables, row limit). ' +
        'Call this first when you do not know a column name. Tables: county_data (3,144 US counties) and ' +
        'block_group_data_expanded (about 240,000 neighborhoods with 84 ACS variables).',
      inputSchema: {},
      annotations: { title: 'Census schema', ...READ_ONLY_ANNOTATIONS },
    },
    async () => {
      return handleGetInformationSchema();
    }
  );

  // Register validate_sql_query tool
  server.registerTool(
    'validate_sql_query',
    {
      description:
        'Check a SQL query against the security policy without running it. Returns valid: true with the sanitized SQL, ' +
        'or the errors and how to fix them. Use it to test a query before execute_query; execute_query also validates.',
      inputSchema: {
        query: z.string().describe(SQL_DESCRIPTION),
      },
      annotations: { title: 'Validate census SQL', ...READ_ONLY_ANNOTATIONS },
    },
    async (args) => {
      return handleValidateSQLQuery(args.query);
    }
  );

  // Register execute_query tool with UI resource for interactive display
  // Uses registerAppTool to enable MCP Apps rendering
  registerAppTool(
    server,
    'execute_query',
    {
      description:
        'Validate and run a read-only SQL query on the census database and return the rows as JSON (at most 1,000). ' +
        'Use for any question answered by a table of rows. Invalid SQL returns the errors and how to fix them.',
      inputSchema: {
        query: z.string().describe(SQL_DESCRIPTION),
      },
      annotations: { title: 'Run census query', ...READ_ONLY_ANNOTATIONS },
      _meta: {
        ui: {
          resourceUri: 'ui://censuschat/data-table.html',
          // Tool visible to both model and app (for drill-down)
          visibility: ['model', 'app'],
        },
      },
    },
    async (args) => {
      return handleExecuteQuery(args.query);
    }
  );

  // Register execute_drill_down_query tool for block group exploration
  // Enables drilling from county to block groups with cursor-based pagination
  registerAppTool(
    server,
    'execute_drill_down_query',
    {
      description:
        'List the block groups (neighborhoods) inside one county with population, income, age 65+ share and insurance coverage. ' +
        'Pages through results; pass nextCursor from the previous page to get the next one.',
      inputSchema: {
        countyFips: z.string().describe('5-digit county FIPS code: 2-digit state + 3-digit county, for example 12103 for Pinellas County, Florida'),
        cursor: z.string().optional().describe('nextCursor from the previous page. Omit for the first page.'),
      },
      annotations: { title: 'Drill into a county', ...READ_ONLY_ANNOTATIONS },
      _meta: {
        ui: {
          resourceUri: 'ui://censuschat/data-table.html',
          visibility: ['model', 'app'],
        },
      },
    },
    async (args) => {
      return handleDrillDownQuery(args.countyFips, args.cursor);
    }
  );

  // Register execute_comparison_query tool for bar chart visualization
  // Wraps execute_query with bar chart UI resource
  registerAppTool(
    server,
    'execute_comparison_query',
    {
      description:
        'Same as execute_query, but the client draws the rows as a bar chart. Use when comparing a few categories ' +
        '(regions, age groups) on a numeric measure. Return one label column and one or more numeric columns.',
      inputSchema: {
        query: z.string().describe(SQL_DESCRIPTION),
      },
      annotations: { title: 'Compare as bar chart', ...READ_ONLY_ANNOTATIONS },
      _meta: {
        ui: {
          resourceUri: 'ui://censuschat/bar-chart.html',
          visibility: ['model', 'app'],
        },
      },
    },
    async (args) => {
      return handleExecuteQuery(args.query);
    }
  );

  // Register execute_trend_query tool for line chart visualization
  // Wraps execute_query with line chart UI resource
  registerAppTool(
    server,
    'execute_trend_query',
    {
      description:
        'Same as execute_query, but the client draws the rows as a line chart. Use only when the rows have a time column ' +
        '(year or date) and numeric values. Most census tables hold one vintage, so prefer execute_comparison_query otherwise.',
      inputSchema: {
        query: z.string().describe(SQL_DESCRIPTION),
      },
      annotations: { title: 'Trend as line chart', ...READ_ONLY_ANNOTATIONS },
      _meta: {
        ui: {
          resourceUri: 'ui://censuschat/line-chart.html',
          visibility: ['model', 'app'],
        },
      },
    },
    async (args) => {
      return handleExecuteQuery(args.query);
    }
  );

  // Register UI resources for MCP Apps
  registerUIResources(server);

  // Register document generation tools (Excel, CSV, PDF)
  registerDocumentTools(server);

  // Register the narrow, read-only public listening brief separately from SQL.
  registerListeningBriefTool(server);

  return server;
}

/**
 * Register UI resources for MCP Apps
 * These are single-file HTML bundles built by Vite
 * If resources don't exist yet, tools still work but return JSON only
 */
function registerUIResources(server: McpServer): void {
  for (const resource of UI_RESOURCES) {
    const html = loadUIResource(resource.name);

    if (html) {
      registerAppResource(
        server,
        resource.description,
        resource.uri,
        {
          description: resource.description,
          mimeType: RESOURCE_MIME_TYPE,
        },
        async () => ({
          contents: [
            {
              uri: resource.uri,
              mimeType: RESOURCE_MIME_TYPE,
              text: html,
            },
          ],
        })
      );
      console.log(`[MCP] Registered UI resource: ${resource.uri}`);
    } else {
      console.log(`[MCP] UI resource not available: ${resource.uri} (will use JSON fallback)`);
    }
  }
}

/**
 * Close all MCP sessions (for graceful shutdown)
 * Delegates to session manager for cleanup
 */
export async function closeCensusChat_MCPServer(): Promise<void> {
  // Import here to avoid circular dependency at module load time
  const { shutdownSessionManager } = await import('./mcpSessionManager');
  await shutdownSessionManager();
  console.log('[MCP] All sessions closed');
}
