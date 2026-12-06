/**
 * What happens to a running turn when its side panel goes away.
 *
 * "Goes away" covers two different events that used to be one behaviour:
 *
 * - the side panel **document** is destroyed (the user closed the panel, or
 *   switched to another window's panel), and
 * - the panel's React subtree is **unmounted** while the document survives
 *   (the split view collapsed because the panel got narrower, or the user
 *   switched to another conversation).
 *
 * Both used to abort the turn, because the turn ran in that document. Now that
 * a turn runs in the extension's offscreen host, "closed the panel" and "abort
 * the answer" are no longer the same thing — a long browsing task can keep
 * working while the user reads the page, and the result is waiting when the
 * panel comes back.
 *
 * Free of i18next and browser APIs on purpose — `store/storage-schema.ts`
 * imports it, and that module is on the background worker's startup path.
 */

/**
 * - `'continue'` (default) — the turn keeps running in the background host; the
 *   panel only detaches its view. Completion raises the usual notification.
 * - `'stop'` — the turn is aborted as soon as the panel goes away, and its
 *   partial reply is persisted as interrupted (the historical behaviour).
 */
export type ClosePanelBehavior = 'continue' | 'stop';

export const DEFAULT_CLOSE_PANEL_BEHAVIOR: ClosePanelBehavior = 'continue';

/** Every valid value, in display order, shared by the options dropdown. */
export const CLOSE_PANEL_BEHAVIORS: readonly ClosePanelBehavior[] = ['continue', 'stop'];

/**
 * Coerces a stored or imported value into a behaviour.
 *
 * A config written before this setting existed (and a hand-edited export) must
 * land on `'continue'`: that is the behaviour this build is designed around, and
 * a missing value is not a user choice to throw work away.
 */
export function normalizeClosePanelBehavior(raw: unknown): ClosePanelBehavior {
  return CLOSE_PANEL_BEHAVIORS.includes(raw as ClosePanelBehavior)
    ? (raw as ClosePanelBehavior)
    : DEFAULT_CLOSE_PANEL_BEHAVIOR;
}
