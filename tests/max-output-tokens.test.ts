import { describe, it, expect } from 'vitest';
import {
  MAX_OUTPUT_TOKENS_PRESETS,
  isMaxOutputTokensPreset,
  normalizeMaxOutputTokens,
} from '@/lib/ai/max-output-tokens';

/**
 * `undefined` is the single "not declared" value: it is what keeps
 * `max_output_tokens` out of the request body so the provider default applies.
 * The fragile part is everything that could slip a bogus number past that rule —
 * an empty form string, a hand-edited export, or a zero — because a bad budget
 * would cap or empty every response.
 */

describe('MAX_OUTPUT_TOKENS_PRESETS', () => {
  it('is ordered largest first and every row counts as a preset', () => {
    for (let i = 1; i < MAX_OUTPUT_TOKENS_PRESETS.length; i++) {
      expect(MAX_OUTPUT_TOKENS_PRESETS[i]!).toBeLessThan(MAX_OUTPUT_TOKENS_PRESETS[i - 1]!);
    }
    for (const preset of MAX_OUTPUT_TOKENS_PRESETS) {
      expect(isMaxOutputTokensPreset(preset)).toBe(true);
    }
  });

  it('distinguishes a custom count from a preset', () => {
    expect(isMaxOutputTokensPreset(100_000)).toBe(false);
  });
});

describe('normalizeMaxOutputTokens', () => {
  it('reads "nothing" as not declared', () => {
    expect(normalizeMaxOutputTokens(undefined)).toBeUndefined();
    expect(normalizeMaxOutputTokens(null)).toBeUndefined();
    expect(normalizeMaxOutputTokens('')).toBeUndefined();
  });

  it('treats a non-numeric, zero or too-small value as not declared', () => {
    expect(normalizeMaxOutputTokens('abc')).toBeUndefined();
    expect(normalizeMaxOutputTokens(NaN)).toBeUndefined();
    expect(normalizeMaxOutputTokens(0)).toBeUndefined();
    expect(normalizeMaxOutputTokens(-1)).toBeUndefined();
    expect(normalizeMaxOutputTokens(999)).toBeUndefined();
  });

  it('keeps a usable budget, truncating fractions', () => {
    expect(normalizeMaxOutputTokens(64_000)).toBe(64_000);
    expect(normalizeMaxOutputTokens(1_000)).toBe(1_000);
    expect(normalizeMaxOutputTokens('65536')).toBe(65_536);
    expect(normalizeMaxOutputTokens(128_000.9)).toBe(128_000);
  });

  it('caps an absurd budget at the upper bound', () => {
    expect(normalizeMaxOutputTokens(9_999_999)).toBe(1_000_000);
    expect(normalizeMaxOutputTokens(Infinity)).toBeUndefined();
  });
});
