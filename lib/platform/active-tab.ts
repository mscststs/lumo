/**
 * The active tab of one browser window, as a subscribable value.
 *
 * The side panel is a **document that lives across tab switches** — switching
 * tabs does not reload it. So when the panel follows the active tab it needs a
 * signal the panel document does not otherwise have: `document.visibilityState`
 * stays `'visible'` while the user moves between tabs, and nothing in the DOM
 * changes.
 *
 * ## Why a module-level fan-out
 *
 * One `chrome.tabs.onActivated` listener per panel mount would install the same
 * listener two or three times (split view) and, worse, would re-query on every
 * mount of a panel that never needed the answer. This keeps one listener per
 * window for the lifetime of the document, shared by every consumer.
 *
 * ## Ordering
 *
 * `onChange` runs **synchronously from the Chrome event**, before React sees
 * anything. That is load-bearing: `useChatStream`'s unmount cleanup decides
 * between "detach, keep the turn running" and "release, stop the turn" by
 * comparing the scope it mounted with the current scope, and the two must not be
 * able to observe a half-updated document.
 *
 * Failures are non-fatal: without `chrome.tabs` events the caller simply never
 * gets an answer, and a panel that cannot resolve its scope falls back to window
 * scope (see `lib/platform/panel-scope-store.ts`).
 */

type ActiveTabListener = (tabId: number | null) => void;

interface Watch {
  listeners: Set<ActiveTabListener>;
  /** Last value emitted, so a no-op tab event does not re-render anything. */
  last: number | null;
  reading: boolean;
}

const watches = new Map<number, Watch>();
let installed = false;

function tabsApi(): typeof chrome.tabs | undefined {
  return typeof chrome !== 'undefined' ? chrome.tabs : undefined;
}

/** The active tab of `windowId`, or `null` when it cannot be determined. */
export async function readActiveTabId(windowId: number): Promise<number | null> {
  const tabs = tabsApi();
  if (!tabs?.query) return null;
  try {
    const [tab] = await tabs.query({ active: true, windowId });
    return typeof tab?.id === 'number' ? tab.id : null;
  } catch {
    return null;
  }
}

function emit(windowId: number, tabId: number | null): void {
  const watch = watches.get(windowId);
  if (!watch || watch.last === tabId) return;
  watch.last = tabId;
  for (const listener of [...watch.listeners]) {
    try {
      listener(tabId);
    } catch (error) {
      console.error('[Lumo] Active tab listener failed:', error);
    }
  }
}

/** Re-read one window's active tab and emit only when it actually changed. */
function refresh(windowId: number): void {
  const watch = watches.get(windowId);
  if (!watch || watch.reading) return;
  watch.reading = true;
  void readActiveTabId(windowId)
    .then((tabId) => emit(windowId, tabId))
    .finally(() => {
      watch.reading = false;
    });
}

function install(): void {
  if (installed) return;
  const tabs = tabsApi();
  if (!tabs?.onActivated) return;
  installed = true;

  tabs.onActivated.addListener(({ tabId, windowId }) => {
    if (!watches.has(windowId)) return;
    emit(windowId, tabId);
  });

  // A closed tab can be the active one; Chrome usually activates a neighbour
  // first, but not when the whole window is closing or the removal races the
  // activation. Re-reading covers both orders.
  tabs.onRemoved?.addListener((tabId, removeInfo) => {
    const watch = watches.get(removeInfo.windowId);
    if (!watch) return;
    if (watch.last === tabId) {
      watch.last = null;
    }
    refresh(removeInfo.windowId);
  });

  // Prerendered navigation can swap a tab's id in place (`onReplaced`), which is
  // exactly the case where a stale tab id would point at nothing. The event
  // carries no window id, so the replacement tab is looked up.
  tabs.onReplaced?.addListener((addedTabId, removedTabId) => {
    void (async () => {
      let windowId: number | undefined;
      try {
        windowId = (await tabs.get(addedTabId)).windowId;
      } catch {
        return;
      }
      if (windowId === undefined) return;
      const watch = watches.get(windowId);
      if (!watch) return;
      if (watch.last === removedTabId) {
        emit(windowId, addedTabId);
      }
    })();
  });
}

/**
 * Subscribe to the active tab of `windowId`.
 *
 * The first emit is the current value, delivered asynchronously (the query is
 * async); the returned function stops this listener. The last unsubscribe for a
 * window drops that window's watch entirely.
 */
/**
 * Be told when a tab closes, for the state that belongs to it.
 *
 * Tab-scoped panels keep a pointer, a model choice and a layout per tab in session
 * storage; nothing else would ever collect them, and a long browsing session would
 * accumulate one set per tab it ever opened.
 */
export function watchClosedTabs(listener: (tabId: number, windowId: number) => void): () => void {
  const tabs = tabsApi();
  if (!tabs?.onRemoved) return () => {};
  const handler = (
    tabId: number,
    removeInfo: { windowId: number; isWindowClosing: boolean },
  ) => {
    try {
      listener(tabId, removeInfo.windowId);
    } catch (error) {
      console.error('[Lumo] Closed-tab listener failed:', error);
    }
  };
  tabs.onRemoved.addListener(handler);
  return () => tabs.onRemoved.removeListener(handler);
}

export function watchActiveTab(windowId: number, listener: ActiveTabListener): () => void {
  install();
  let watch = watches.get(windowId);
  if (!watch) {
    watch = { listeners: new Set(), last: null, reading: false };
    watches.set(windowId, watch);
  }
  watch.listeners.add(listener);
  refresh(windowId);

  return () => {
    const current = watches.get(windowId);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) watches.delete(windowId);
  };
}
