/**
 * Resolve which scope a window's side panel is showing, from outside the panel.
 *
 * The side panel resolves its own scope reactively (`use-panel-scope.ts`); this
 * is the same question asked by a page that has no panel — the options page's
 * debug view, which needs to name a panel by position and read its conversation.
 *
 * It exists so the answer is spelled once. The debug view used to hardcode
 * `w${windowId}_splitViewVisible`, which silently stopped matching as soon as a
 * panel could be tab-scoped: it fell back to the global layout and labelled the
 * columns of whichever scope it found last.
 */

import { readActiveTabId } from '@/lib/platform/active-tab';
import { resolveScope, type PanelScope } from '@/lib/platform/panel-scope';
import { storage } from '@/lib/platform/storage';
import {
  DEFAULT_PANEL_SCOPE_MODE,
  normalizePanelScopeMode,
  type PanelScopeMode,
} from '@/lib/settings/panel-scope-mode';

/** Whether this platform's side panel can follow the active tab at all. */
export function supportsTabScopedPanel(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.sidePanel?.setOptions);
}

/**
 * The scope `windowId`'s panel is (or would be) showing.
 *
 * Falls back to window scope when the setting is window-scoped, when the platform
 * cannot follow tabs, or when the tab query fails — never `null`: callers are
 * describing a window that exists, and a best-effort answer beats no answer.
 */
export async function resolveWindowPanelScope(windowId: number): Promise<PanelScope> {
  let mode: PanelScopeMode = DEFAULT_PANEL_SCOPE_MODE;
  try {
    const settings = await storage.getUISettings();
    mode = normalizePanelScopeMode(settings.panelScope);
  } catch {
    // An unreadable settings blob means the shipped default.
  }

  const supported = supportsTabScopedPanel();
  if (mode !== 'tab' || !supported) {
    return resolveScope({ windowId, mode, activeTabId: null, supported })!;
  }

  const activeTabId = await readActiveTabId(windowId);
  return resolveScope({ windowId, mode, activeTabId, supported })!;
}
