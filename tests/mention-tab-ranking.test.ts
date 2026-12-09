/**
 * Mention ordering is a *total* order over window, activity, recency and tab
 * strip position.
 *
 * The regression this pins: the picker used to sort with a single boolean
 * ("active first") over a `chrome.tabs.query({})` result, which spans every
 * window. In a multi-window session that predicate is true once per window, and
 * `Array.prototype.sort` is stable — so the head of the list was whichever other
 * window had the lowest id, i.e. "the tab you are looking at" was the one place
 * it could not be. Typing `@` in window B offered window A's tab first.
 */

import { describe, expect, it } from 'vitest';
import { rankMentionTabs, type RankableTab } from '@/lib/prompt/mention-candidates';

/** Browser order as `chrome.tabs.query({})` returns it: window id, then index. */
function tab(
  id: number,
  windowId: number,
  index: number,
  overrides: Partial<RankableTab> = {},
): RankableTab {
  return { id, windowId, index, active: false, lastAccessed: 0, ...overrides };
}

const labels = (tabs: RankableTab[]) => tabs.map((t) => t.id);

describe('rankMentionTabs', () => {
  it('leads with the picker window, not with the lowest window id', () => {
    const tabs = [
      tab(101, 1, 0, { active: true, lastAccessed: 900 }),
      tab(102, 1, 1, { lastAccessed: 800 }),
      tab(201, 2, 0, { lastAccessed: 500 }),
      tab(202, 2, 1, { active: true, lastAccessed: 950 }),
    ];

    expect(labels(rankMentionTabs(tabs, { windowId: 2 }))).toEqual([202, 201, 101, 102]);
  });

  it('orders the picker window by activity, then recency, then strip order', () => {
    const tabs = [
      tab(1, 7, 0, { lastAccessed: 100 }),
      tab(2, 7, 1, { lastAccessed: 900 }),
      tab(3, 7, 2, { active: true, lastAccessed: 50 }),
      tab(4, 7, 3, { lastAccessed: 900 }),
    ];

    // Active first; equal recency falls back to strip order (2 before 4).
    expect(labels(rankMentionTabs(tabs, { windowId: 7 }))).toEqual([3, 2, 4, 1]);
  });

  it('appends other windows after the picker window, however recent they are', () => {
    const tabs = [
      tab(1, 3, 0, { lastAccessed: 200 }),
      tab(2, 9, 0, { active: true, lastAccessed: 9_999 }),
    ];

    expect(labels(rankMentionTabs(tabs, { windowId: 3 }))).toEqual([1, 2]);
  });

  it('orders the other windows among themselves by recency, each active tab first', () => {
    const tabs = [
      tab(1, 3, 0, { active: true, lastAccessed: 100 }),
      tab(2, 4, 0, { lastAccessed: 400 }),
      tab(3, 5, 1, { lastAccessed: 700 }),
      tab(4, 5, 0, { active: true, lastAccessed: 10 }),
    ];

    expect(labels(rankMentionTabs(tabs, { windowId: 3 }))).toEqual([1, 4, 3, 2]);
  });

  it('degrades to activity + recency while the window is still resolving', () => {
    const tabs = [
      tab(1, 1, 0, { lastAccessed: 100 }),
      tab(2, 2, 0, { active: true, lastAccessed: 10 }),
      tab(3, 1, 1, { lastAccessed: 300 }),
    ];

    expect(labels(rankMentionTabs(tabs, { windowId: null }))).toEqual([2, 3, 1]);
  });

  it('keeps tabs whose window or recency is unknown instead of dropping them', () => {
    const tabs: RankableTab[] = [
      { id: 1 },
      { id: 2, windowId: 2, active: true },
      { id: 3, active: true, lastAccessed: 5 },
    ];

    expect(labels(rankMentionTabs(tabs, { windowId: 2 }))).toEqual([2, 3, 1]);
  });

  it('is a total order, so equal inputs keep a deterministic order', () => {
    const a = tab(5, 1, 2);
    const b = tab(6, 1, 2);

    expect(labels(rankMentionTabs([a, b], { windowId: 1 }))).toEqual([5, 6]);
    expect(labels(rankMentionTabs([b, a], { windowId: 1 }))).toEqual([5, 6]);
  });

  it('does not reorder the caller array', () => {
    const tabs = [tab(2, 1, 1), tab(1, 1, 0, { active: true })];
    const snapshot = labels(tabs);

    rankMentionTabs(tabs, { windowId: 1 });

    expect(labels(tabs)).toEqual(snapshot);
  });
});
