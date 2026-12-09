/**
 * Whether the side panel follows the active tab.
 *
 * Chrome gives a window exactly one side panel surface, so this is not about how
 * many panels exist — it is about what one panel is *about*:
 *
 * - `'window'` (default) — the panel belongs to the window. Every tab shares the
 *   same conversation, split layout and drafts, exactly as before this setting
 *   existed.
 * - `'tab'` — the panel belongs to the active tab. Each tab gets its own
 *   conversation, split layout and drafts; a tab's turn keeps running in the
 *   offscreen host after the user switches away, and comes back when they
 *   return. A brand-new tab starts on a blank conversation, which is the same
 *   experience a new *window* already gives.
 *
 * Free of i18next and browser APIs on purpose — `store/storage-schema.ts`
 * imports it, and that module is on the background worker's startup path.
 */

export type PanelScopeMode = 'window' | 'tab';

/**
 * Window scope by default: it is the behaviour every existing install already
 * has, and the one that cannot surprise a user by carrying a conversation away
 * from the tab they were reading.
 */
export const DEFAULT_PANEL_SCOPE_MODE: PanelScopeMode = 'window';

/** Every valid value, in display order, shared by the options dropdown. */
export const PANEL_SCOPE_MODES: readonly PanelScopeMode[] = ['window', 'tab'];

/** Coerces a stored or imported value; anything unknown means the default. */
export function normalizePanelScopeMode(raw: unknown): PanelScopeMode {
  return PANEL_SCOPE_MODES.includes(raw as PanelScopeMode)
    ? (raw as PanelScopeMode)
    : DEFAULT_PANEL_SCOPE_MODE;
}
