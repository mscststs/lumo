/**
 * Compact token counts for form labels.
 *
 * Shared by the context-window and max-output-token fields because both label a
 * token quantity the same way model cards do: `32K`, `128K`, `1M`. Keeping one
 * formatter means the two dropdowns cannot drift into `128K` and `128,000` for
 * the same number.
 *
 * This is deliberately not the debug view's formatter: that one prints exact
 * counts for auditing, while a dropdown label is a glance and rounding to one
 * decimal is all the precision that reads.
 */

/** Format a token count as `512`, `1.6K`, `128K` or `1.5M`. */
export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count < 1_000) return String(Math.round(count));
  if (count < 1_000_000) {
    const k = count / 1_000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`;
  }
  const m = count / 1_000_000;
  return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
}
