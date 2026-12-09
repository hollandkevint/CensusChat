/**
 * Error classification and user-facing suggestions for failed queries.
 * This service never substitutes data: a failed query is reported, not
 * answered with sample rows.
 */
export enum CensusApiErrorType {
  RATE_LIMIT_EXCEEDED = 'rate_limit_exceeded',
  API_UNAVAILABLE = 'api_unavailable',
  AUTHENTICATION_FAILED = 'authentication_failed',
  INVALID_QUERY = 'invalid_query',
  TIMEOUT = 'timeout',
  NETWORK_ERROR = 'network_error',
  UNKNOWN_ERROR = 'unknown_error'
}

export class FallbackService {
  /**
   * Determine error type from error message or status
   */
  static determineErrorType(error: Error | string, statusCode?: number): CensusApiErrorType {
    const errorMessage = typeof error === 'string' ? error : error.message;
    const lowerMessage = errorMessage.toLowerCase();

    if (statusCode === 429 || lowerMessage.includes('rate limit')) {
      return CensusApiErrorType.RATE_LIMIT_EXCEEDED;
    }

    if (
      statusCode === 401 ||
      statusCode === 403 ||
      lowerMessage.includes('authentication') ||
      lowerMessage.includes('unauthorized') ||
      lowerMessage.includes('forbidden')
    ) {
      return CensusApiErrorType.AUTHENTICATION_FAILED;
    }

    if (statusCode === 400 || lowerMessage.includes('invalid') || lowerMessage.includes('bad request')) {
      return CensusApiErrorType.INVALID_QUERY;
    }

    if (lowerMessage.includes('timeout') || statusCode === 408) {
      return CensusApiErrorType.TIMEOUT;
    }

    if (statusCode === 500 || statusCode === 502 || statusCode === 503 || statusCode === 504) {
      return CensusApiErrorType.API_UNAVAILABLE;
    }

    if (lowerMessage.includes('network') || lowerMessage.includes('connection')) {
      return CensusApiErrorType.NETWORK_ERROR;
    }

    return CensusApiErrorType.UNKNOWN_ERROR;
  }

  /**
   * Get suggested actions based on error type
   */
  static getSuggestions(errorType: CensusApiErrorType): string[] {
    switch (errorType) {
      case CensusApiErrorType.RATE_LIMIT_EXCEEDED:
        return [
          'Wait a few minutes before making another request',
          'Try using cached data if available',
          'Consider simplifying your query'
        ];

      case CensusApiErrorType.INVALID_QUERY:
        return [
          'Be more specific about geographic areas (e.g., "Florida" instead of "south")',
          'Specify clear age ranges (e.g., "seniors over 65")',
          'Include specific demographics (e.g., "Medicare eligible")',
          'Try asking about population, income, or housing data'
        ];

      case CensusApiErrorType.TIMEOUT:
        return [
          'Try a simpler query with fewer variables',
          'Focus on a smaller geographic area',
          'Break complex queries into smaller parts'
        ];

      default:
        return [
          'Try again in a few minutes',
          'Simplify your query if possible',
          'Contact support if the issue persists'
        ];
    }
  }
}