import { QueryAnalysis } from '../services/anthropicService';

export interface QueryRequest {
  query: string;
  options?: {
    format?: 'table' | 'chart' | 'export';
    limit?: number;
    includeMetadata?: boolean;
  };
}

/**
 * What actually produced an answer: the SQL that ran, the tables it read, the
 * data vintage (null when the data carries no single stamped vintage), and
 * plain-language caveats a reader needs before acting on the numbers.
 */
export interface QueryReceipt {
  executedSql: string;
  source: 'model';
  table: string;
  vintage: string | null;
  rowCount: number;
  /** Healthcare measures the question asked about and the SQL computed. */
  measures: Array<{ id: string; name: string; definition: string }>;
  /** SQL drafts run: 1, or 2 when a validator rejection was repaired. */
  attempts: number;
  caveats: string[];
}

export interface QueryResponse {
  success: boolean;
  message: string;
  data?: any[];
  metadata?: {
    queryTime: number;
    totalRecords: number;
    dataSource: string;
    /** Only set when a real statistic backs it; never a placeholder. */
    confidenceLevel?: number;
    marginOfError?: number;
    analysis?: QueryAnalysis;
    receipt?: QueryReceipt;
  };
  error?: string;
  suggestions?: string[];
}

export interface QueryErrorResponse {
  success: false;
  message: string;
  error:
    | 'INVALID_INPUT'
    | 'TIMEOUT'
    | 'VALIDATION_ERROR'
    | 'CANNOT_ANSWER_AS_ASKED'
    | 'NEEDS_CLARIFICATION'
    | 'DATA_UNAVAILABLE'
    | 'MODEL_UNAVAILABLE'
    | 'CANCELLED'
    | 'INTERNAL_ERROR';
  suggestions?: string[];
  /** Set with CANNOT_ANSWER_AS_ASKED: what the user can change to get an answer. */
  how_to_fix?: string[];
  /** Set with NEEDS_CLARIFICATION: unambiguous rewrites to pick from. */
  interpretations?: string[];
  queryTime?: number;
}
