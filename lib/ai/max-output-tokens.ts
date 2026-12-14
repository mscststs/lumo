/**
 * Declared maximum output tokens for a model.
 *
 * Kept as a plain optional number shared by the model form's presets and its
 * free-form entry, the same way `context-window.ts` shares a window. Unlike the
 * context window, this one is *not* a UI denominator: every request to this
 * model carries it (main turn, compaction summaries, wire compaction, OCR). An
 * absent value omits the field so the provider default applies; Anthropic is
 * the exception, where `max_tokens` is required and the SDK uses its own model
 * default instead.
 *
 * The value bounds the whole generated response, thinking included. That is why
 * a model left on a small default can truncate a long tool call (a `file_write`
 * body, for example) after its reasoning has consumed most of the budget — the
 * reason this field is configurable at all.
 *
 * See `lib/ai/max-output-tokens.ts` tests for the normalization contract.
 */

/** Formatting is shared with the context-window field. */
export { formatTokenCount as formatMaxOutputTokens } from './token-count';

/**
 * Presets offered by the model form, largest first.
 *
 * Decimal thousands for the same reason as the context window: model cards state
 * `384K`, not 393216. 384K is the largest output a current DeepSeek model
 * declares; the smaller rows cover the common gateway defaults.
 */
export const MAX_OUTPUT_TOKENS_PRESETS = [
  384_000,
  128_000,
  64_000,
  32_000,
  16_000,
  8_000,
] as const;

/**
 * Lower bound on a custom value. A smaller output budget cannot answer a normal
 * request, so it is far more likely to be a typo than an intentional setting.
 */
export const MIN_MAX_OUTPUT_TOKENS = 1_000;

/**
 * Upper bound. Guards a hand-edited export from carrying a number no provider
 * accepts; the form still lets any real model's declared limit through.
 */
const MAX_MAX_OUTPUT_TOKENS = 1_000_000;

/** Whether `value` is one of the dropdown presets rather than a custom count. */
export function isMaxOutputTokensPreset(value: number): boolean {
  return (MAX_OUTPUT_TOKENS_PRESETS as readonly number[]).includes(value);
}

/**
 * Coerces a stored or user-typed output budget into a usable token count.
 *
 * Anything that is not a positive count at or above `MIN_MAX_OUTPUT_TOKENS`
 * reads as "not declared", so a config written before this field existed does
 * not acquire a limit it never asked for — and an imported `0` cannot turn every
 * response into an empty one.
 */
export function normalizeMaxOutputTokens(raw: unknown): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return undefined;
  const tokens = Math.trunc(n);
  if (tokens < MIN_MAX_OUTPUT_TOKENS) return undefined;
  return Math.min(tokens, MAX_MAX_OUTPUT_TOKENS);
}
