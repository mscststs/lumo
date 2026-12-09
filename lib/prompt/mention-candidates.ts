/**
 * Mention candidate ordering — the order the `@` picker offers browser tabs in.
 *
 * The picker is a personal index of the browser, and a multi-window session
 * holds several "current" tabs at once: one per window. Ordering therefore
 * cannot be a single boolean ("is the tab active"). That predicate is true N
 * times, and the browser's own array order (`windowId` ascending, then tab strip
 * `index`) has nothing to do with the window the user is typing in — so the head
 * of the list was whichever *other* window happened to have the lowest id. That
 * is the regression this module exists to make unrepeatable.
 *
 * The order is a **total order** over four keys, so it never depends on the
 * browser's array order:
 *
 * 1. the picker's own window first — the user is asking about *this* window;
 * 2. that window's active tab first — "the page I am on" is the answer to most
 *    mentions;
 * 3. most recently active first (`lastAccessed`) — "the tab I was just on";
 * 4. tab strip order (`index`), then `id` as the final tiebreak.
 *
 * Other windows' tabs are kept, at the tail, never interleaved: mentioning a page
 * from another window is a legitimate request, but it must never outrank the
 * window the user is looking at.
 *
 * Pure data — no React, no `chrome.*` runtime — so the rule is unit-testable
 * against plain fixtures and shared by any surface that needs the same list.
 */

/** The tab fields the ordering reads. `chrome.tabs.Tab` satisfies it as-is. */
export interface RankableTab {
  id?: number;
  windowId?: number;
  index?: number;
  active?: boolean;
  /** Milliseconds since epoch; Chrome 121+. */
  lastAccessed?: number;
}

export interface MentionTabScope {
  /**
   * The window the picker is open in (the side panel's own window).
   *
   * `null` until it resolves — the id arrives from an async
   * `chrome.windows.getCurrent`. Ordering then degrades to "active, then most
   * recently active" and is recomputed once the id is known, which is why callers
   * *derive* the list through this function instead of caching its output.
   */
  windowId: number | null;
}

/** Sort key for "is this the picker's window": 0 for own, 1 for everything else. */
function windowRank(tab: RankableTab, windowId: number | null): number {
  if (windowId == null) return 0;
  return tab.windowId === windowId ? 0 : 1;
}

function compareTabs(a: RankableTab, b: RankableTab, windowId: number | null): number {
  const byWindow = windowRank(a, windowId) - windowRank(b, windowId);
  if (byWindow !== 0) return byWindow;

  const byActive = Number(Boolean(b.active)) - Number(Boolean(a.active));
  if (byActive !== 0) return byActive;

  const byRecency = (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0);
  if (byRecency !== 0) return byRecency;

  const byStripOrder = (a.index ?? 0) - (b.index ?? 0);
  if (byStripOrder !== 0) return byStripOrder;

  // Distinct tabs always differ in id, so the order is total and stable even
  // when two tabs share every other field.
  return (a.id ?? 0) - (b.id ?? 0);
}

/**
 * Returns a ranked **copy** of `tabs`; the caller's array is never reordered in
 * place, because the browser's own order is the input to every tiebreak.
 */
export function rankMentionTabs<T extends RankableTab>(
  tabs: readonly T[],
  scope: MentionTabScope,
): T[] {
  return [...tabs].sort((a, b) => compareTabs(a, b, scope.windowId));
}
