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
    receipt?: QueryReceipt;
  };
  error?: string;
  suggestions?: string[];
}

/** What actually produced an answer (mirrors the backend QueryReceipt). */
export interface QueryReceipt {
  executedSql: string;
  source: 'model';
  table: string;
  /** Null when the data carries no single stamped vintage. */
  vintage: string | null;
  rowCount: number;
  measures: Array<{ id: string; name: string; definition: string }>;
  /** SQL drafts run: 1, or 2 when a validator rejection was repaired. */
  attempts: number;
  caveats: string[];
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
    receipt?: QueryReceipt;
  };
}