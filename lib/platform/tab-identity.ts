/**
 * The identity of one tab, read on demand.
 *
 * A tab-scoped panel knows *which* tab it is about (`PanelScope.tabId`) but not
 * what that tab currently shows, and the `page-context` chip needs all three of
 * `tabId`, `title` and `url`. This is the one place that reads them, so the
 * "the browser would not describe this tab" case is handled once instead of at
 * every call site.
 *
 * Failures are `null`, never a throw: a tab closed between the panel resolving
 * its scope and this read is an ordinary race, not an error worth surfacing. The
 * caller then simply leaves the composer alone.
 */

import type { PageContext } from '@/lib/conversation/page-context';

/**
 * Reads `tabId` as a {@link PageContext}, or `null` when the browser cannot
 * describe it (closed tab, no `chrome.tabs` surface, a permission gap).
 */
export async function readTabPageContext(tabId: number): Promise<PageContext | null> {
  const tabs = typeof chrome === 'undefined' ? undefined : chrome.tabs;
  if (!tabs?.get) return null;
  try {
    const tab = await tabs.get(tabId);
    if (!tab) return null;
    return { tabId, title: tab.title ?? '', url: tab.url ?? '' };
  } catch (error) {
    // A tab that went away between the scope and this read is expected; anything
    // else is the same non-answer as far as the composer is concerned.
    console.warn('[Lumo] Could not read the panel tab:', error);
    return null;
  }
}
