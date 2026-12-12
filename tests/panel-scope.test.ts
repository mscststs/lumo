import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  bindingKey,
  draftScopeKey,
  isTabScope,
  observeActiveTab,
  parseScopeKey,
  resolveScope,
  sameScope,
  scopeForMode,
  scopeKey,
  tabScope,
  windowScope,
} from '@/lib/platform/panel-scope';
import {
  copyScopeState,
  scopeConversationKey,
  scopeLayoutKey,
  scopeModelKey,
  scopeOrderKey,
} from '@/lib/platform/panel-storage';

describe('panel scope keys', () => {
  it('keeps the shipped window-scoped keys byte-identical', () => {
    // The compatibility contract: window scope is the default, and an install
    // upgrading in place must find its session pointers where it left them.
    const scope = windowScope(12);
    expect(scopeKey(scope)).toBe('w12');
    expect(scopeConversationKey(scope, 0)).toBe('w12_currentConversationId');
    expect(scopeConversationKey(scope, 2)).toBe('w12_currentConversationId_2');
    expect(scopeModelKey(scope, 1)).toBe('w12_selectedModel_1');
    expect(scopeLayoutKey(scope)).toBe('w12_splitViewVisible');
    // The turn host's slot table uses the same shape it always did.
    expect(bindingKey(scope, 0)).toBe('w12:p0');
  });

  it('resolves a mode and a subject into the scope a panel would take', () => {
    // The worker addresses a right-click action with this: `panelScope` alone
    // decides what a panel is about, so the key it writes must be the one the
    // panel resolves for itself.
    expect(scopeForMode('window', 12, 34)).toEqual(windowScope(12));
    expect(scopeForMode('tab', 12, 34)).toEqual(tabScope(12, 34));
    expect(scopeKey(scopeForMode('tab', 12, 34))).toBe('w12.t34');
  });

  it('gives a tab its own namespace in the same format', () => {
    const scope = tabScope(12, 34);
    expect(scopeKey(scope)).toBe('w12.t34');
    expect(scopeConversationKey(scope, 0)).toBe('w12.t34_currentConversationId');
    expect(scopeModelKey(scope, 0)).toBe('w12.t34_selectedModel');
    expect(scopeOrderKey(scope)).toBe('w12.t34_splitViewOrder');
    expect(bindingKey(scope, 1)).toBe('w12.t34:p1');
    // Two tabs of one window must never share a slot, or one tab's running turn
    // would be handed to the other tab's panel.
    expect(bindingKey(tabScope(12, 34), 0)).not.toBe(bindingKey(tabScope(12, 35), 0));
    expect(bindingKey(tabScope(12, 34), 0)).not.toBe(bindingKey(windowScope(12), 0));
  });

  it('keeps the draft key shape that already exists on disk', () => {
    // Drafts are IndexedDB records keyed `${scope}:${slot}`; a new window form
    // would orphan every stored draft.
    expect(draftScopeKey(windowScope(7))).toBe('7');
    expect(draftScopeKey(tabScope(7, 34))).toBe('7.t34');
  });

  it('round-trips scope keys and rejects anything else', () => {
    expect(parseScopeKey('w12')).toEqual({ windowId: 12, tabId: null });
    expect(parseScopeKey('w12.t34')).toEqual({ windowId: 12, tabId: 34 });
    expect(parseScopeKey('w12.tx')).toBeNull();
    expect(parseScopeKey('12')).toBeNull();
    expect(parseScopeKey('w12.t34.t5')).toBeNull();
  });

  it('compares by value, and null only equals null', () => {
    expect(sameScope(windowScope(1), windowScope(1))).toBe(true);
    expect(sameScope(tabScope(1, 2), tabScope(1, 2))).toBe(true);
    expect(sameScope(tabScope(1, 2), tabScope(1, 3))).toBe(false);
    expect(sameScope(windowScope(1), tabScope(1, 2))).toBe(false);
    expect(sameScope(null, null)).toBe(true);
    expect(sameScope(windowScope(1), null)).toBe(false);
    expect(isTabScope(windowScope(1))).toBe(false);
    expect(isTabScope(tabScope(1, 2))).toBe(true);
  });
});

describe('resolveScope', () => {
  it('is unresolved until the window, the setting and (in tab mode) the tab are known', () => {
    const base = { windowId: 3, mode: 'tab' as const, activeTabId: 9, supported: true };
    expect(resolveScope({ ...base, windowId: null })).toBeNull();
    expect(resolveScope({ ...base, mode: null })).toBeNull();
    // No panel may mount against a guessed scope: wait for the tab query.
    expect(resolveScope({ ...base, activeTabId: undefined })).toBeNull();
  });

  it('follows the tab once everything is known', () => {
    expect(
      resolveScope({ windowId: 3, mode: 'tab', activeTabId: 9, supported: true }),
    ).toEqual({ windowId: 3, tabId: 9 });
  });

  it('degrades to window scope instead of leaving the panel unmounted', () => {
    // A platform without a `sidePanel` API (Firefox's window-level sidebar).
    expect(
      resolveScope({ windowId: 3, mode: 'tab', activeTabId: 9, supported: false }),
    ).toEqual({ windowId: 3, tabId: null });
    // A tab query that answered "nothing" (a window mid-close).
    expect(
      resolveScope({ windowId: 3, mode: 'tab', activeTabId: null, supported: true }),
    ).toEqual({ windowId: 3, tabId: null });
    // The default setting: one panel per window.
    expect(
      resolveScope({ windowId: 3, mode: 'window', activeTabId: 9, supported: true }),
    ).toEqual({ windowId: 3, tabId: null });
  });
});

// ─── scope freeze ───────────────────────────────────────────────────────────

describe('observeActiveTab', () => {
  it('follows the strip while the panel document is on screen', () => {
    expect(observeActiveTab(undefined, 9, true)).toBe(9);
    expect(observeActiveTab(9, 10, true)).toBe(10);
    expect(observeActiveTab(9, null, true)).toBeNull();
  });

  it('keeps the tab it had while hidden, so a tab-owned panel cannot be repointed', () => {
    // The panel is closed on this tab; the window moved on to somebody else's
    // tab, and following it would move this document (and its host slot) there.
    expect(observeActiveTab(9, 10, false)).toBe(9);
    expect(observeActiveTab(9, null, false)).toBe(9);
    // A document that mounted hidden has no tab yet and must not guess one.
    expect(observeActiveTab(undefined, 10, false)).toBeUndefined();
  });
});

// ─── copyScopeState ─────────────────────────────────────────────────────────

let session: Record<string, unknown> = {};
let local: Record<string, unknown> = {};

function area(store: () => Record<string, unknown>) {
  return {
    get: async (keys: string | string[] | null) => {
      const all = store();
      if (keys == null) return { ...all };
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((key) => key in all).map((key) => [key, all[key]]));
    },
    set: async (values: Record<string, unknown>) => {
      Object.assign(store(), values);
    },
    remove: async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete store()[key];
    },
  };
}

beforeEach(() => {
  session = {};
  local = {};
  vi.stubGlobal('chrome', {
    storage: {
      session: area(() => session),
      local: area(() => local),
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  });
});

describe('copyScopeState', () => {
  it('carries the conversation, model and layout over when the setting switches', async () => {
    const from = windowScope(1);
    const to = tabScope(1, 5);
    session[scopeConversationKey(from, 0)] = 'conv-a';
    session[scopeModelKey(from, 0)] = { providerId: 'p', modelId: 'm' };
    session[scopeLayoutKey(from)] = { order: [1, 0] };

    await copyScopeState(from, to);

    expect(session[scopeConversationKey(to, 0)]).toBe('conv-a');
    expect(session[scopeModelKey(to, 0)]).toEqual({ providerId: 'p', modelId: 'm' });
    expect(session[scopeLayoutKey(to)]).toEqual({ order: [1, 0] });
    // The source is left alone: switching back must find it intact.
    expect(session[scopeConversationKey(from, 0)]).toBe('conv-a');
  });

  it('never overwrites what the target scope already has', async () => {
    const from = windowScope(1);
    const to = tabScope(1, 5);
    session[scopeConversationKey(from, 0)] = 'window-chat';
    session[scopeConversationKey(to, 0)] = 'tab-chat';

    await copyScopeState(from, to);

    expect(session[scopeConversationKey(to, 0)]).toBe('tab-chat');
  });

  it('does nothing when the scope did not actually change', async () => {
    const scope = tabScope(1, 5);
    session[scopeConversationKey(scope, 0)] = 'conv';
    session[scopeConversationKey(scope, 1)] = 'other';

    await copyScopeState(scope, tabScope(1, 5));

    expect(session[scopeConversationKey(scope, 0)]).toBe('conv');
    expect(session[scopeConversationKey(scope, 1)]).toBe('other');
  });
});

// ─── the published scope ────────────────────────────────────────────────────

describe('published panel scope', () => {
  it('notifies only on a real change, so an unchanged tab event cannot re-render', async () => {
    const { getPanelScope, setPanelScope, subscribePanelScope } = await import(
      '@/lib/platform/panel-scope-store'
    );
    const seen = vi.fn();
    const stop = subscribePanelScope(seen);

    setPanelScope(windowScope(4));
    const published = getPanelScope();
    expect(published).toEqual({ windowId: 4, tabId: null });

    // A new but equal object is not a change.
    setPanelScope(windowScope(4));
    expect(getPanelScope()).toBe(published);
    expect(seen).toHaveBeenCalledTimes(1);

    setPanelScope(tabScope(4, 9));
    expect(seen).toHaveBeenCalledTimes(2);
    expect(getPanelScope()).toEqual({ windowId: 4, tabId: 9 });

    stop();
    setPanelScope(windowScope(5));
    expect(seen).toHaveBeenCalledTimes(2);
    // Leave the module-level value inert for the rest of this file.
    setPanelScope(null);
  });
});

// ─── split-view layout, per scope ───────────────────────────────────────────

describe('scope layout helpers', () => {
  it('gives a tab scope its own order and a new tab a single panel', async () => {
    const { readScopeOrder } = await import('@/lib/platform/panel-storage');
    const windowDefault = [1, 0];

    // A window scope keeps the global default.
    expect(await readScopeOrder(windowScope(1), windowDefault)).toEqual([1, 0]);

    // A tab that has never been seen is a clean workspace.
    expect(await readScopeOrder(tabScope(1, 5), windowDefault)).toEqual([0]);

    session['w1.t5_splitViewOrder'] = { order: [2, 1, 0] };
    expect(await readScopeOrder(tabScope(1, 5), windowDefault)).toEqual([2, 1, 0]);
  });

  it('persists a tab scope in session storage and a window scope globally', async () => {
    const { writeScopeOrder } = await import('@/lib/platform/panel-storage');

    await writeScopeOrder(tabScope(1, 5), [1, 0]);
    expect(session['w1.t5_splitViewOrder']).toEqual({ order: [1, 0] });
    // One tab must never move another's split, so the global default is untouched.
    expect(local['splitViewLayout']).toBeUndefined();

    await writeScopeOrder(windowScope(1), [2, 0]);
    expect(local['splitViewLayout']).toEqual({ order: [2, 0] });
  });

  it('publishes the visible layout per scope, with the global copy for windows', async () => {
    const { writeVisibleLayout } = await import('@/lib/platform/panel-storage');

    await writeVisibleLayout(tabScope(1, 5), [2, 1, 0]);
    expect(session['w1.t5_splitViewVisible']).toEqual({ order: [2, 1, 0] });
    expect(local['splitViewVisible']).toBeUndefined();

    await writeVisibleLayout(windowScope(1), [1, 0]);
    expect(session['w1_splitViewVisible']).toEqual({ order: [1, 0] });
    expect(local['splitViewVisible']).toEqual({ order: [1, 0] });
  });
});

describe('scope pointer ownership', () => {
  it('clears only pointers, leaving records and model choices alone', async () => {
    const { clearConversationPointers, scopeConversationKey, scopeModelKey } = await import(
      '@/lib/platform/panel-storage'
    );
    const scope = tabScope(1, 5);
    session[scopeConversationKey(scope, 0)] = 'gone';
    session[scopeConversationKey(windowScope(2), 1)] = 'gone';
    session[scopeConversationKey(scope, 2)] = 'kept';
    session[scopeModelKey(scope, 0)] = { providerId: 'p', modelId: 'm' };

    await clearConversationPointers('gone');

    expect(session[scopeConversationKey(scope, 0)]).toBeUndefined();
    expect(session[scopeConversationKey(windowScope(2), 1)]).toBeUndefined();
    expect(session[scopeConversationKey(scope, 2)]).toBe('kept');
    expect(session[scopeModelKey(scope, 0)]).toEqual({ providerId: 'p', modelId: 'm' });
  });

  it('forgets every key of a closed scope', async () => {
    const { clearScopeState, scopeConversationKey, scopeLayoutKey, scopeModelKey, scopeOrderKey } =
      await import('@/lib/platform/panel-storage');
    const scope = tabScope(1, 5);
    session[scopeConversationKey(scope, 0)] = 'x';
    session[scopeModelKey(scope, 2)] = { providerId: 'p', modelId: 'm' };
    session[scopeLayoutKey(scope)] = { order: [0] };
    session[scopeOrderKey(scope)] = { order: [1, 0] };
    session[scopeConversationKey(tabScope(1, 6), 0)] = 'other tab';

    await clearScopeState(scope);

    for (const key of [
      scopeConversationKey(scope, 0),
      scopeModelKey(scope, 2),
      scopeLayoutKey(scope),
      scopeOrderKey(scope),
    ]) {
      expect(session[key]).toBeUndefined();
    }
    expect(session[scopeConversationKey(tabScope(1, 6), 0)]).toBe('other tab');
  });
});
