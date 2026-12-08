// A single row of query result data
export type QueryDataRow = Record<string, string | number | null | undefined>;

// API request/response types
export interface QueryRequest {
  query: string;
  options?: {
    format?: 'table' | 'chart' | 'export';
    limit?: number;
    includeMetadata?: boolean;
  };
}

export interface QueryResponse {
  success: boolean;
  message: string;
  data?: QueryDataRow[];
  metadata?: {
    queryTime: number;
    totalRecords: number;
    dataSource: string;
    /** Only set when a real statistic backs it; never a placeholder. */
    confidenceLevel?: number;
    marginOfError?: number;
    analysis?: QueryAnalysis;
    dataFreshness?: DataFreshness;
    /** True when the AI-generated SQL could not run as-is and was patched or replaced with a generic query. */
    usedFallbackQuery?: boolean;
    /** Plain-language explanation of what was corrected, shown to the user when usedFallbackQuery is true. */
    fallbackReason?: string;
    /** The SQL that actually ran, which may differ from analysis.sqlQuery when usedFallbackQuery is true. */
    executedSqlQuery?: string;
  };
  error?: string;
  suggestions?: string[];
}

// Data freshness types
export interface DataFreshness {
  overallStatus: 'fresh' | 'stale' | 'mixed' | 'error';
  lastGlobalRefresh?: Date;
  relevantDatasets: Array<{
    name: string;
    age: string;
    status: 'fresh' | 'stale' | 'refreshing' | 'error';
  }>;
  recommendations: string[];
}

// Query analysis types (matching backend)
export interface QueryAnalysis {
  intent: 'demographics' | 'geography' | 'comparison' | 'unknown';
  entities: {
    locations?: string[];
    demographics?: string[];
    ageGroups?: string[];
    incomeRanges?: string[];
    insuranceTypes?: string[];
  };
  filters: {
    minAge?: number;
    maxAge?: number;
    minIncome?: number;
    maxIncome?: number;
    state?: string;
    counties?: string[];
    zipCodes?: string[];
  };
  outputFormat: 'table' | 'summary' | 'export';
  confidence: number;
}

// Enhanced message interface for ChatInterface
export interface ChatMessage {
  id: string;
  type: 'user' | 'assistant';
  content: string;
  timestamp: Date;
  data?: QueryDataRow[];
  isLoading?: boolean;
  error?: boolean;
  suggestions?: string[];
  metadata?: {
    queryTime?: number;
    totalRecords?: number;
    dataSource?: string;
    analysis?: QueryAnalysis;
    dataFreshness?: DataFreshness;
    usedFallbackQuery?: boolean;
    fallbackReason?: string;
    executedSqlQuery?: string;
  };
}