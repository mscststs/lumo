/**
 * Who owns a window's side panel surface: the window, or the tab.
 *
 * Chrome gives a window **one** panel surface, and its owner is decided by how
 * the extension registers it — not by anything the panel document does:
 *
 * - **Window-owned (the shipped default).** The manifest's
 *   `side_panel.default_path` is enabled extension-wide, so the panel is a window
 *   surface: it stays open across tab switches and one document serves every tab
 *   (`lib/platform/panel-scope.ts` decides what that document is *about*).
 * - **Tab-owned.** The extension-wide entry is disabled and each tab gets its own
 *   entry (`setOptions({ tabId, path })`). Chrome then remembers, **per tab**,
 *   whether the panel is open. A tab that never opened one shows nothing, and
 *   returning to a tab that had one brings it back — with the same document, no
 *   reload, and no `open()` call (which would need a user gesture).
 *
 * That per-tab memory is the whole mechanism behind the `isolated` new-tab mode
 * ("a new tab starts without it, coming back restores it"); nothing here calls
 * `close()` or `open()`. Measured on
 * Chrome 156 (see `doc/panel-scope.md`):
 *
 * | action | result |
 * |---|---|
 * | switch to a tab without an entry | panel closes, its document stays alive (`visibilityState: 'hidden'`) |
 * | switch back to a tab whose panel was open | panel reappears, same document |
 * | register a tab, never open it | no panel on that tab |
 * | user closes the panel, then returns | stays closed (Chrome clears the tab's state) |
 * | `setOptions({ enabled: false })` | closes the open panel immediately |
 * | toolbar action click | still opens/toggles the panel for the active tab |
 *
 * ## Why registration is eager — and why it cannot be undone
 *
 * Every tab is registered as it appears, even though registering does not open
 * anything. That is not an optimisation: `sidePanel.open()` needs a user gesture,
 * and **the gesture does not survive an `await`** — measured: an `onClicked`
 * handler that registers the tab and then opens it is rejected with "may only be
 * called in response to a user gesture". So the entry has to exist *before* the
 * click, which is exactly what registering on creation/activation does, and it is
 * what keeps Chrome's own `openPanelOnActionClick` behaviour (and therefore the
 * toolbar toggle) working with no gesture handled by us.
 *
 * The price is that a registered tab is tab-owned **for the rest of its life**:
 * Chrome has no API to remove a per-tab entry (navigation, reload, discard and
 * moving the tab between windows all keep it; only closing the tab or restarting
 * the browser drops it). See "One session, one owner" below.
 *
 * ## Leaving needs a reload
 *
 * The one thing that does drop them is reloading the extension — measured: after
 * a reload, `getOptions({ tabId })` no longer carries a `tabId` and the
 * extension-wide entry is back to the manifest default. That is what "switch back
 * to a window-owned panel" does: restore the window entry, then reload, so the
 * window is never left with some tabs per-tab and some window-wide (that mixed
 * state is what turns one chat into several unsynchronised views).
 *
 * The cost is deliberate and visible: the offscreen turn host goes with the
 * reload, so a reply that is streaming right now stops. Nothing else can put the
 * window back in charge inside the same session, and the options row warns before
 * the switch (`options.ui.panelNewTabReloadWarning`). The applied mode is recorded
 * in `chrome.storage.session` so a failed reload cannot leave the session
 * half-transitioned:
 *
 * | applied this session | setting says | what happens |
 * |---|---|---|
 * | nothing yet (fresh browser session) | either | applied as-is |
 * | window-owned | tab-owned | tab-owned, live — no tab carries an entry yet |
 * | tab-owned | window-owned | reload, then window-owned |
 */

import { usesTabOwnedPanels } from '@/lib/settings/panel-scope-mode';
import { storage } from '@/lib/platform/storage';
import { SIDE_PANEL_PATH } from '@/lib/shared/constants';

function sidePanelApi(): typeof chrome.sidePanel | undefined {
  return typeof chrome !== 'undefined' ? chrome.sidePanel : undefined;
}

/**
 * Session-storage key holding the mode this browser session actually applied.
 *
 * Deliberately `storage.session`: it disappears with the browser, which is when
 * the per-tab entries it describes disappear too. A worker restart keeps it, so
 * the answer survives Chrome evicting the worker.
 */
const APPLIED_KEY = 'panelOwnership';

/** Whether the setting wants tab-owned panels, read fresh. */
async function wantsTabOwnership(): Promise<boolean> {
  try {
    return usesTabOwnedPanels(await storage.getUISettings());
  } catch {
    // An unreadable settings blob means the shipped default: window-owned.
    return false;
  }
}

/** The mode this session applied, or `null` before the first application. */
async function readAppliedOwnership(): Promise<boolean | null> {
  try {
    const stored = await chrome.storage.session.get(APPLIED_KEY);
    const record = stored?.[APPLIED_KEY] as { tabOwned?: unknown } | undefined;
    return typeof record?.tabOwned === 'boolean' ? record.tabOwned : null;
  } catch {
    return null;
  }
}

async function writeAppliedOwnership(tabOwned: boolean): Promise<void> {
  try {
    await chrome.storage.session.set({ [APPLIED_KEY]: { tabOwned } });
  } catch (error) {
    console.warn('[Lumo] Failed to record the side panel ownership:', error);
  }
}

/**
 * The mode in force right now.
 *
 * A session that is tab-owned stays tab-owned until the reset below runs, because
 * until then some tabs still carry an entry. That is what keeps a half-applied
 * switch from leaving the window with one document per tab.
 */
async function sessionTabOwned(): Promise<boolean> {
  const applied = await readAppliedOwnership();
  // `null` (fresh session) and `false` both follow the setting; only `true` has
  // registrations behind it.
  return applied === true || (await wantsTabOwnership());
}

/** Whether this browser session is running tab-owned panels (for the options UI). */
export async function isTabOwnedInSession(): Promise<boolean> {
  return (await readAppliedOwnership()) === true;
}

/** Registers one tab's panel entry. Idempotent; never opens anything. */
async function registerTab(tabId: number): Promise<void> {
  const sidePanel = sidePanelApi();
  if (!sidePanel?.setOptions) return;
  try {
    await sidePanel.setOptions({ tabId, path: SIDE_PANEL_PATH, enabled: true });
  } catch (error) {
    console.warn(`[Lumo] Failed to register the side panel for tab ${tabId}:`, error);
  }
}

/**
 * Make sure `tabId` can show the panel.
 *
 * Called on every tab creation and activation, because the toolbar click has no
 * way to register first (`open()` rejects once the gesture has been awaited away).
 * A no-op unless this session is tab-owned.
 */
export async function ensureTabPanel(tabId: number): Promise<void> {
  if (!(await sessionTabOwned())) return;
  await registerTab(tabId);
}

/**
 * Register the active tab of every window.
 *
 * The one tab that must be openable right now: the user is looking at it and the
 * toolbar icon is one click away. Registering the whole strip would be a wider
 * one-way door than the feature needs.
 */
async function registerActiveTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({ active: true }).catch(() => []);
  await Promise.all(tabs.map((tab) => (tab.id == null ? undefined : registerTab(tab.id))));
}

/**
 * Hand the window back to a single, window-owned panel.
 *
 * Reloading is the only way to drop the per-tab entries Chrome is holding (see the
 * header). The window entry is restored first so the panel that comes back after
 * the reload is the shared one; the session record is corrected before the reload
 * so a failure to restart cannot leave the extension believing it is still
 * tab-owned.
 */
async function resetToWindowOwned(): Promise<void> {
  console.info('[Lumo] Reloading the extension to give the side panel back to the window.');
  try {
    await sidePanelApi()?.setOptions({ enabled: true });
  } catch (error) {
    console.warn('[Lumo] Failed to restore the window-wide side panel entry:', error);
  }
  await writeAppliedOwnership(false);
  // Extension pages — the panel and the options page that asked for this — reload
  // with it. The panel comes back on the next toolbar click, as one document for
  // the whole window.
  chrome.runtime.reload();
}

/**
 * Push the session's ownership into Chrome's registration.
 *
 * Idempotent and safe to call at any time: startup, and whenever the panel
 * settings change. Disabling the extension-wide entry is what flips the panel from
 * a window surface to a per-tab one, and it closes an open panel — so entering
 * tab-owned mode is visible, which is the honest outcome for a change of owner.
 */
export async function applyPanelOwnership(): Promise<void> {
  const sidePanel = sidePanelApi();
  if (!sidePanel?.setOptions) return;

  const desired = await wantsTabOwnership();
  const applied = await readAppliedOwnership();
  if (applied === true && !desired) {
    await resetToWindowOwned();
    return;
  }
  if (applied === desired) {
    // Already in force. Registration is idempotent and the tab strip may have
    // moved on (a worker restart carries no state of its own).
    if (desired) await registerActiveTabs();
    return;
  }

  try {
    await sidePanel.setOptions({ enabled: !desired });
  } catch (error) {
    console.warn('[Lumo] Failed to set the side panel entry for this mode:', error);
    return;
  }
  await writeAppliedOwnership(desired);
  if (desired) await registerActiveTabs();
}

/**
 * Keep registration in step with the settings and the tab strip.
 *
 * Registered synchronously from the background worker so a cold start answers
 * the first tab event; every listener re-reads the setting rather than trusting
 * module state that a worker restart would have cleared.
 */
export function installPanelOwnership(): void {
  const sidePanel = sidePanelApi();
  if (!sidePanel?.setOptions) return;

  void applyPanelOwnership();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const change = changes.uiSettings;
    if (!change) return;
    const before = change.oldValue as
      | { panelScope?: unknown; panelNewTab?: unknown }
      | undefined;
    const after = change.newValue as typeof before;
    // Every other UI setting writes this key too; only a change of owner needs a
    // sweep over the tab strip.
    if (
      before?.panelScope === after?.panelScope &&
      before?.panelNewTab === after?.panelNewTab
    ) {
      return;
    }
    void applyPanelOwnership();
  });

  // A tab can be clicked the moment it exists, and the click cannot register it
  // first (see the header), so registration cannot wait for the next activation.
  chrome.tabs.onCreated?.addListener((tab) => {
    if (tab.id != null) void ensureTabPanel(tab.id);
  });
  chrome.tabs.onActivated?.addListener(({ tabId }) => {
    void ensureTabPanel(tabId);
  });
  // A prerendered or BFCache-restored tab replaces its predecessor under a new
  // id, and Chrome does not carry a panel entry across. Nothing activates it
  // either, so without this the toolbar icon on that tab would have nothing to
  // open until the user switched away and back.
  chrome.tabs.onReplaced?.addListener((addedTabId) => {
    void ensureTabPanel(addedTabId);
  });
}
