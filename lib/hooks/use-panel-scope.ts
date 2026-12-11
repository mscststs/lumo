/**
 * The panel's scope, resolved once per document and published synchronously.
 *
 * Resolution has three inputs:
 *
 * 1. the window id (`chrome.windows.getCurrent`, from `useWindowIdInit`),
 * 2. the `panelScope` setting (`'window'` | `'tab'`),
 * 3. in tab mode, the window's active tab (`lib/platform/active-tab.ts`).
 *
 * `usePanelScopeSync` is mounted exactly once, at the side panel root, because
 * resolving is a document-level job and the value it publishes is what every
 * panel reads. Everything else — components, hooks, the turn host client — reads
 * `usePanelScope()`, which is a `useSyncExternalStore` view of the same value, or
 * `getPanelScope()` where a render is not available (unmount cleanups).
 *
 * Unresolved is a distinct state from "window scope": `null` means "not known
 * yet", and the panel renders nothing until it resolves. That keeps a window
 * build from ever mounting a panel against a guessed scope, which is what would
 * let a stale conversation pointer land on the wrong tab.
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import { readActiveTabId, watchActiveTab, watchClosedTabs } from '@/lib/platform/active-tab';
import {
  isTabScope,
  observeActiveTab,
  resolveScope,
  tabScope,
  windowScope,
  type PanelScope,
} from '@/lib/platform/panel-scope';
import { clearScopeState, copyScopeState } from '@/lib/platform/panel-storage';
import {
  getPanelScope,
  setPanelScope,
  subscribePanelScope,
} from '@/lib/platform/panel-scope-store';
import { storage } from '@/lib/platform/storage';
import { useWindowId } from '@/lib/platform/window-id';
import { useStorageWatch } from '@/lib/platform/use-storage-watch';
import {
  DEFAULT_PANEL_SCOPE_MODE,
  normalizePanelScopeMode,
  type PanelScopeMode,
} from '@/lib/settings/panel-scope-mode';
import type { UISettings } from '@/types';

/**
 * Read the resolved scope. `null` until the root has resolved it.
 *
 * Falls back to window scope when the published scope is still `null` but the
 * window is known. That value is *derivable* rather than invented — it is exactly
 * the key `windowScope` produces — so it cannot point at state no context can
 * find again. The side panel root publishes the resolved scope before the chat
 * tree mounts, so this branch serves the other supported shape: a chat tree
 * mounted without the root (component tests, and any surface that renders the
 * conversation on its own).
 *
 * A tab-scoped panel is never affected: the root publishes the tab scope first,
 * and its `{scope && …}` gate keeps the tree unmounted until it does.
 */
export function usePanelScope(): PanelScope | null {
  const published = useSyncExternalStore(subscribePanelScope, getPanelScope, getPanelScope);
  if (published) return published;
  const windowId = useWindowId();
  return windowId == null ? null : windowScope(windowId);
}

/**
 * Resolve and publish the scope. Mounted once, at the side panel root.
 *
 * Returns nothing on purpose: the resolved value is read through
 * {@link usePanelScope}, so a component cannot accidentally depend on a
 * component-local copy that lags the published one.
 */
export function usePanelScopeSync(windowId: number | null): void {
  /** `null` until the settings blob has been read. */
  const [mode, setMode] = useState<PanelScopeMode | null>(null);
  /**
   * `undefined` until the tab query has answered, `null` when it could not.
   *
   * The distinction matters only in tab mode: `undefined` keeps the scope
   * unresolved (so no panel mounts against a guess), while `null` degrades to
   * window scope — a browser where `chrome.tabs` is unavailable must still show
   * a working panel.
   */
  const [activeTabId, setActiveTabId] = useState<number | null | undefined>(undefined);

  /**
   * Tab scope needs the `sidePanel` API: on a platform whose side panel is a
   * window-level sidebar (Firefox) there is nothing to follow the tab with, so
   * the setting degrades to window scope instead of leaving the panel unmounted.
   */
  const supported = typeof chrome !== 'undefined' && Boolean(chrome.sidePanel?.setOptions);

  useEffect(() => {
    let cancelled = false;
    void storage
      .getUISettings()
      .then((settings) => {
        if (cancelled) return;
        setMode(normalizePanelScopeMode(settings.panelScope));
      })
      .catch(() => {
        // An unreadable settings blob leaves the shipped default in place.
        if (!cancelled) setMode(DEFAULT_PANEL_SCOPE_MODE);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useStorageWatch<UISettings>('uiSettings', (next) => {
    if (!next) return;
    setMode(normalizePanelScopeMode(next.panelScope));
  });

  /**
   * Tab-scoped state dies with its tab.
   *
   * Best effort and harmless when redundant: a panel that is open cleans up after
   * the tabs it sees close; a panel that is closed at the time leaves the keys to
   * the session's own lifetime (tab ids are never reused within a session).
   */
  useEffect(() => {
    return watchClosedTabs((tabId, windowId) => {
      if (tabId === getPanelScope()?.tabId) return;
      void clearScopeState(tabScope(windowId, tabId)).catch((error: unknown) => {
        console.error('[Lumo] Failed to clear a closed tab\'s panel state:', error);
      });
    });
  }, []);

  const resolvedMode: PanelScopeMode | null =
    mode == null ? null : supported ? mode : DEFAULT_PANEL_SCOPE_MODE;

  useEffect(() => {
    if (windowId == null || resolvedMode !== 'tab') {
      setActiveTabId(undefined);
      return;
    }
    let cancelled = false;
    /**
     * A hidden document keeps the tab it had.
     *
     * Tab-owned panels leave this document alive while the panel is closed on
     * another tab; following the strip then would point the view (and its host
     * slot) at a tab it does not belong to. See `observeActiveTab`.
     */
    const commit = (tabId: number | null) => {
      if (cancelled) return;
      const visible = document.visibilityState === 'visible';
      setActiveTabId((previous) => observeActiveTab(previous, tabId, visible));
    };
    void readActiveTabId(windowId).then(commit);
    const stop = watchActiveTab(windowId, commit);
    // Becoming visible is the one moment a frozen document must catch up: the
    // active tab now is its own, and the observations it ignored were somebody
    // else's.
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void readActiveTabId(windowId).then(commit);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [windowId, resolvedMode]);

  useEffect(() => {
    const next = resolveScope({
      windowId,
      mode: resolvedMode,
      activeTabId,
      supported,
    });
    if (!next) return;

    const previous = getPanelScope();
    // A change of *kind* is a change of setting, not a tab switch: carry the
    // per-panel state over so the conversation the user is looking at stays on
    // screen (and the host can re-bind its running turn to the new scope). Two
    // tabs, or two windows, never migrate into each other.
    if (previous && previous.windowId === next.windowId && isTabScope(previous) !== isTabScope(next)) {
      void copyScopeState(previous, next)
        .catch((error: unknown) => {
          console.error('[Lumo] Failed to carry the panel state across scopes:', error);
        })
        .finally(() => setPanelScope(next));
      return;
    }
    setPanelScope(next);
  }, [windowId, resolvedMode, activeTabId, supported]);
}
