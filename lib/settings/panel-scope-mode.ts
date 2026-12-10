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

/**
 * What opening a tab does to a tab-scoped panel.
 *
 * - `'isolated'` (default) — the panel belongs to the tabs that opened it.
 *   Chrome's own per-tab side panel state does the whole job: a tab that never
 *   opened the panel has none, so a new tab starts without it, and returning to
 *   a tab that had it brings it back — no `close()`/`open()` call, and therefore
 *   no user gesture. See `lib/platform/panel-ownership.ts`.
 * - `'sync'` — one panel state for every tab: a new tab keeps showing the panel,
 *   with its own (blank) conversation. This is how every build before this
 *   option behaved.
 *
 * Only meaningful with `panelScope: 'tab'`: a window-scoped panel is one shared
 * workspace, so "which tab owns it" has no meaning there.
 */
export type PanelNewTabMode = 'isolated' | 'sync';

/**
 * Isolation is the default, and the first entry in the dropdown: a tab the user
 * never opened the panel on keeps showing the page, not a chat it did not ask
 * for. It is only reachable with `panelScope: 'tab'`, so the shipped window
 * scope is unaffected.
 */
export const DEFAULT_PANEL_NEW_TAB_MODE: PanelNewTabMode = 'isolated';

/** Every valid value, in display order, shared by the options dropdown. */
export const PANEL_NEW_TAB_MODES: readonly PanelNewTabMode[] = ['isolated', 'sync'];

/** Coerces a stored or imported value; anything unknown means the default. */
export function normalizePanelNewTabMode(raw: unknown): PanelNewTabMode {
  return PANEL_NEW_TAB_MODES.includes(raw as PanelNewTabMode)
    ? (raw as PanelNewTabMode)
    : DEFAULT_PANEL_NEW_TAB_MODE;
}

/**
 * Whether this install's panel belongs to individual tabs rather than to the
 * window.
 *
 * Chrome has exactly one answer to this per extension (the registration of the
 * panel entry), so the two settings are resolved into one verdict in one place:
 * the background worker applies it, and nothing else may infer it differently.
 */
export function usesTabOwnedPanels(settings: {
  panelScope: PanelScopeMode;
  panelNewTab: PanelNewTabMode;
}): boolean {
  return settings.panelScope === 'tab' && settings.panelNewTab === 'isolated';
}

/**
 * What applying this pair does to the panel that exists right now.
 *
 * - `'reload'` — this session is already running tab-owned panels and the pair
 *   leaves that mode. Chrome keeps a tab's entry for the tab's whole life, so
 *   only reloading the extension gives the window its single panel back.
 * - `'close-panel'` — the pair enters tab-owned panels, which disables the
 *   window-wide entry; a panel open right now closes, and the toolbar icon opens
 *   it again. Not a reload, but the user should be told before it happens.
 * - `null` — nothing the user can see changes.
 *
 * The settings page turns this into a confirmation, and only when the effect is
 * actually observable: `'close-panel'` is worth asking about only while a panel
 * is open (see `UISettings`).
 */
export type PanelChangeEffect = 'reload' | 'close-panel' | null;

/**
 * Resolve a settings change against the mode this session already applied.
 *
 * `sessionTabOwned`, not the stored setting, is the input: a session that went
 * tab-owned stays tab-owned until it reloads, whatever the setting says.
 */
export function panelChangeEffect(
  sessionTabOwned: boolean,
  next: { panelScope: PanelScopeMode; panelNewTab: PanelNewTabMode },
): PanelChangeEffect {
  if (usesTabOwnedPanels(next)) return sessionTabOwned ? null : 'close-panel';
  return sessionTabOwned ? 'reload' : null;
}
