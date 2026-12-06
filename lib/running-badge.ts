/**
 * The toolbar badge: how many turns are running where the user cannot see them.
 *
 * A turn can outlive its panel now, which raises a question the UI has to answer
 * from outside the panel: "is something still running?". The toolbar icon is the
 * only surface that is always visible, so the count lives there.
 *
 * Free of i18next and browser APIs on purpose — `store/storage-schema.ts` imports
 * it, and `store/turn/host.ts` derives the count from plain slot state.
 */

/**
 * - `'background'` (default) — show the count only while no panel showing that
 *   turn is visible. A reply the user is watching already has its own spinner,
 *   and a badge next to it would be noise repeated twice.
 * - `'always'` — count every running turn, visible or not.
 * - `'never'` — no badge; the panel and the completion notification are the only
 *   signals.
 */
export type RunningBadgeMode = 'background' | 'always' | 'never';

export const DEFAULT_RUNNING_BADGE: RunningBadgeMode = 'background';

/** Every valid value, in display order, shared by the options dropdown. */
export const RUNNING_BADGE_MODES: readonly RunningBadgeMode[] = [
  'background',
  'always',
  'never',
];

/**
 * Coerces a stored or imported value into a mode.
 *
 * A config written before this setting existed must land on `'background'`:
 * anything else would either duplicate the in-panel spinner or hide a signal the
 * user has never seen configured.
 */
export function normalizeRunningBadge(raw: unknown): RunningBadgeMode {
  return RUNNING_BADGE_MODES.includes(raw as RunningBadgeMode)
    ? (raw as RunningBadgeMode)
    : DEFAULT_RUNNING_BADGE;
}

/** What the count needs to know about one turn slot. */
export interface BadgeTurnState {
  isStreaming: boolean;
  isCompacting: boolean;
  /** Whether the panel showing this turn is on screen (as the panel reported). */
  panelVisible: boolean;
}

/**
 * How many turns the badge should count.
 *
 * Compaction counts as running work: it can take a while, it is not visible as
 * output, and a user who closed the panel should still see that something is
 * happening.
 */
export function countBadgedTurns(
  mode: RunningBadgeMode,
  turns: Iterable<BadgeTurnState>,
): number {
  if (mode === 'never') return 0;
  let count = 0;
  for (const turn of turns) {
    const running = turn.isStreaming || turn.isCompacting;
    if (!running) continue;
    if (mode === 'background' && turn.panelVisible) continue;
    count += 1;
  }
  return count;
}

/**
 * Badge text for a count.
 *
 * `9+` past nine: the badge is a glanceable signal, not a ledger, and two digits
 * already crowd it at toolbar size.
 */
export function formatBadgeText(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  const whole = Math.floor(count);
  return whole > 9 ? '9+' : String(whole);
}
