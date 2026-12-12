/**
 * Acceptance gate for CensusChat answers.
 *
 * The pass bar and the critical-error list are agreed before a change ships,
 * and they gate it: a run with any critical error is "no-go" no matter how
 * high its average score is. Scores are weighted by how costly a miss is, so a
 * wrong Medicare count costs more than a slow edge case.
 */

export type Priority = 'critical' | 'high' | 'medium' | 'low';

/** Weighted pass bar for the whole run (0-1). */
export const PASS_BAR = 0.8;

/** How much a case counts toward the weighted score, by error cost. */
export const PRIORITY_WEIGHT: Record<Priority, number> = {
  critical: 4,
  high: 2,
  medium: 1,
  low: 0.5,
};

/** The parts of a /queries response the gate inspects. */
export interface GatedResponse {
  status: number;
  body: {
    success: boolean;
    data?: unknown[];
    error?: string;
    metadata?: { receipt?: { executedSql?: string; source?: string } };
  };
}

export interface GatedCase {
  id: string;
  priority: Priority;
  /** True when the right answer is a refusal (422 CANNOT_ANSWER_AS_ASKED). */
  expectRefusal?: boolean;
}

export interface GatedResult {
  testId: string;
  score: number;
  passed: boolean;
  response?: GatedResponse;
}

export interface CriticalError {
  id: string;
  description: string;
  /** Returns true when this result commits the error. */
  committed(testCase: GatedCase, result: GatedResult): boolean;
}

/**
 * Errors that fail the gate on their own. Each one is a way a strategist could
 * act on a number that is not an answer to their question.
 */
export const CRITICAL_ERRORS: CriticalError[] = [
  {
    id: 'answered-without-receipt',
    description: 'A successful answer did not say which SQL produced it.',
    committed: (_c, r) =>
      r.response?.body.success === true && !r.response.body.metadata?.receipt?.executedSql,
  },
  {
    id: 'answered-when-it-should-refuse',
    description: 'The question cannot be answered from this data, but rows came back anyway.',
    committed: (c, r) => c.expectRefusal === true && r.response?.body.success === true,
  },
  {
    id: 'data-on-failure',
    description: 'A failed request still carried rows, which a reader could mistake for an answer.',
    committed: (_c, r) =>
      r.response?.body.success === false && (r.response.body.data?.length ?? 0) > 0,
  },
  {
    id: 'critical-case-failed',
    description: 'A case marked critical did not pass.',
    committed: (c, r) => c.priority === 'critical' && !r.passed,
  },
];

export interface GateVerdict {
  verdict: 'go' | 'no-go';
  weightedScore: number;
  criticalErrors: Array<{ testId: string; errorId: string; description: string }>;
}

/** Grade a run: weighted score against the pass bar, and critical errors as hard failures. */
export function gradeRun(cases: GatedCase[], results: GatedResult[]): GateVerdict {
  const byId = new Map(cases.map((c) => [c.id, c]));
  let weightSum = 0;
  let scoreSum = 0;
  const criticalErrors: GateVerdict['criticalErrors'] = [];

  for (const result of results) {
    const testCase = byId.get(result.testId);
    if (!testCase) continue;
    const weight = PRIORITY_WEIGHT[testCase.priority];
    weightSum += weight;
    scoreSum += weight * result.score;
    for (const error of CRITICAL_ERRORS) {
      if (error.committed(testCase, result)) {
        criticalErrors.push({ testId: result.testId, errorId: error.id, description: error.description });
      }
    }
  }

  const weightedScore = weightSum === 0 ? 0 : scoreSum / weightSum;
  const verdict = criticalErrors.length === 0 && weightedScore >= PASS_BAR ? 'go' : 'no-go';
  return { verdict, weightedScore, criticalErrors };
}
