/**
 * What happens to a running turn when its side panel goes away.
 *
 * This is about the side panel **document** being destroyed — the user closed the
 * panel, or another window's panel took the surface. Nothing smaller applies it:
 * a split column squeezed out by the width, a column closed with X and the user
 * switching conversations are all part of the split-view feature, and they keep
 * their turns running regardless (`doc/panel-scope.md`). Those events used to be
 * one behaviour only because the turn itself ran in that document.
 *
 * Free of i18next and browser APIs on purpose — `store/storage-schema.ts`
 * imports it, and that module is on the background worker's startup path.
 */

/**
 * - `'continue'` (default) — the turn keeps running in the background host; the
 *   panel only detaches its view. Completion raises the usual notification.
 * - `'stop'` — the turn is aborted as soon as the panel document goes away, and
 *   its partial reply is persisted as interrupted (the historical behaviour).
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
