/**
 * Window identity for per-window state isolation.
 *
 * Each browser window gets its own side panel instance, but `chrome.storage` is
 * extension-wide. This module provides the window ID that keys per-window state,
 * plus a React context so any component in the side panel tree can read it.
 *
 * ## Obtaining the window ID
 *
 * The side panel runs in a trusted extension context, so `chrome.windows.getCurrent()`
 * is available directly. This is simpler than routing through the background.
 *
 * ## Lifecycle
 *
 * The window ID is fetched once at mount time and never changes (a side panel
 * cannot migrate between windows). Components that depend on it gate their
 * initialization on the value being available (non-null).
 *
 * ## Failure is unresolved, not invented
 *
 * If the query fails, the value stays `null` and the panel renders nothing, the
 * same rule `use-panel-scope` follows for an unresolved scope. A fabricated id
 * would key the conversation pointer, the composer draft, the layout and the
 * turn host's slot under a scope no other context can derive, so the data would
 * be written and never read again — a broken panel that also leaks state.
 */

import { createContext, useContext, useEffect, useState } from 'react';

export const WindowIdContext = createContext<number | null>(null);

/**
 * Read the current window's ID. Returns `null` until the async query resolves.
 */
export function useWindowIdInit(): number | null {
  const [windowId, setWindowId] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    chrome.windows
      .getCurrent()
      .then((win) => {
        if (!cancelled && win.id != null) setWindowId(win.id);
      })
      .catch((error: unknown) => {
        // Leave the value unresolved: see "Failure is unresolved, not invented".
        console.error('[Lumo] Could not read the current window id:', error);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return windowId;
}

/**
 * Read the window ID from context. Returns `null` before initialization.
 */
export function useWindowId(): number | null {
  return useContext(WindowIdContext);
}
