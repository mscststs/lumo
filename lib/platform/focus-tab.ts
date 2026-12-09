/**
 * Bring a tab (and its window) to the front.
 *
 * Used when the user picks a conversation whose turn is running in another tab:
 * the honest action is to go there rather than to steal a live turn into this
 * panel. The side panel follows the active tab when it is tab-scoped, so the user
 * lands on the stream exactly where it is being written.
 *
 * `false` means the tab no longer exists (it was closed while the turn kept
 * running), which is the signal for the caller to adopt the conversation instead.
 */

export async function focusTab(tabId: number): Promise<boolean> {
  if (typeof chrome === 'undefined' || !chrome.tabs?.update) return false;
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (!tab) return false;
    if (tab.windowId !== undefined && chrome.windows?.update) {
      try {
        await chrome.windows.update(tab.windowId, { focused: true });
      } catch {
        // The window can refuse focus (another app is frontmost); the tab is
        // still the active one inside its window.
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Bring a browser window to the front.
 *
 * The fallback for a conversation held by a window-scoped panel: there is no tab to
 * activate, and focusing the window is where the user has to look anyway.
 */
export async function focusWindow(windowId: number): Promise<boolean> {
  if (typeof chrome === 'undefined' || !chrome.windows?.update) return false;
  try {
    await chrome.windows.update(windowId, { focused: true });
    return true;
  } catch {
    return false;
  }
}
