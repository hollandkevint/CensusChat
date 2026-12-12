/**
 * Shared Claude client and request conventions for CensusChat.
 *
 * One place owns the model choice, refusal handling, and how untrusted user
 * text enters a prompt, so every call site follows the same rules.
 */
import Anthropic from '@anthropic-ai/sdk';

/** Model for all Claude calls. Override with CLAUDE_MODEL. */
export const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5';

/**
 * Server-side refusal fallback. On a policy decline the API re-runs the same
 * request on a fallback model inside the same call. Only these models accept
 * the `fallbacks: "default"` form; other models run without it.
 */
export const REFUSAL_FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const FALLBACK_MODELS = new Set([
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-sonnet-5-5',
]);

export function refusalFallbackParams(model: string = CLAUDE_MODEL): {
  betas?: string[];
  fallbacks?: 'default';
} {
  return FALLBACK_MODELS.has(model)
    ? { betas: [REFUSAL_FALLBACK_BETA], fallbacks: 'default' }
    : {};
}

const PLACEHOLDER_KEY = 'sk-ant-api03-PLACEHOLDER-ADD-YOUR-KEY-HERE';

/** True when a real credential is configured. */
export function isClaudeConfigured(): boolean {
  const key = process.env.ANTHROPIC_API_KEY;
  return Boolean(key && key !== PLACEHOLDER_KEY);
}

let client: Anthropic | null = null;

/** Lazily built client, or null when no credential is configured. */
export function getClaudeClient(): Anthropic | null {
  if (!isClaudeConfigured()) return null;
  if (!client) client = new Anthropic();
  return client;
}

/** Thrown when Claude stops for a reason that leaves no usable answer. */
export class ClaudeStopError extends Error {
  constructor(
    public readonly stopReason: string,
    detail?: string
  ) {
    super(
      stopReason === 'refusal'
        ? `Claude declined this request${detail ? ` (${detail})` : ''}`
        : `Claude stopped early: ${stopReason}${detail ? ` (${detail})` : ''}`
    );
    this.name = 'ClaudeStopError';
  }
}

/**
 * Check stop_reason before reading content. A refusal or a truncated answer
 * must surface as an error, not as a half-parsed result.
 */
export function assertUsableStop(message: {
  stop_reason: string | null;
  stop_details?: { category?: string | null } | null;
}): void {
  if (message.stop_reason === 'refusal') {
    throw new ClaudeStopError('refusal', message.stop_details?.category ?? undefined);
  }
  if (message.stop_reason === 'max_tokens') {
    throw new ClaudeStopError('max_tokens', 'raise max_tokens or narrow the request');
  }
}

/**
 * Wrap untrusted text in a named XML tag so the prompt separates the user's
 * words from our instructions. Closing tags inside the text are neutralized.
 */
export function wrapUntrusted(tag: string, text: string): string {
  const safe = text.replace(new RegExp(`</?${tag}>`, 'gi'), '');
  return `<${tag}>\n${safe}\n</${tag}>`;
}
