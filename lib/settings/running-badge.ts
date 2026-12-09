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

/**
 * What the count needs to know about one running turn.
 *
 * Deliberately the same shape the host reports to every panel (`RunningTurnInfo`,
 * structurally): the badge and the history list's running markers are two views of
 * one list, so they cannot disagree about how much work is in flight. A second
 * predicate over raw slot state used to be the risk — it counted slots, this
 * counts conversations.
 */
interface BadgeTurnState {
  /** One unit of work: the conversation being answered. */
  conversationId: string;
  /** Whether the user can see it right now (panel attached *and* on screen). */
  visible: boolean;
}

/**
 * How many turns the badge should count.
 *
 * One per **conversation**, not per slot: a reply is a unit of work, and a
 * conversation has one, however many slots happen to reference it. Compaction
 * counts too — it can take a while, shows nothing in the transcript, and a user who
 * closed the panel should still see that something is happening.
 *
 * `'background'` skips the visible ones: a reply the user is watching already has
 * its own spinner, and a badge next to it would say the same thing twice. Visibility
 * is the slot's own report, so a panel in a background window counts as background
 * here — the same answer the completion notification gives.
 */
export function countBadgedTurns(
  mode: RunningBadgeMode,
  turns: Iterable<BadgeTurnState>,
): number {
  if (mode === 'never') return 0;
  const conversations = new Set<string>();
  for (const turn of turns) {
    if (mode === 'background' && turn.visible) continue;
    conversations.add(turn.conversationId);
  }
  return conversations.size;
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
