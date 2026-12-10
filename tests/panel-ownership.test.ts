/**
 * Who owns the panel surface, and what the worker tells Chrome about it.
 *
 * The behaviour this file pins is the whole feature: window-owned keeps the
 * shipped registration untouched, tab-owned disables the extension-wide entry and
 * registers tabs, and a tab event never opens anything. None of it can be observed
 * without a browser, so the contract worth guarding is the exact set of
 * `sidePanel.setOptions` calls — the one place where a mistake silently costs the
 * user the panel on a tab.
 *
 * The second half is the one-way door. Chrome cannot remove a tab's entry, so a
 * session that went tab-owned must *stay* tab-owned even after the setting says
 * otherwise; only a fresh browser session may follow the setting back. That rule
 * lives in `storage.session`, and these cases are what stop a future "just apply
 * the setting" refactor from quietly mixing two panel models in one window.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  DEFAULT_PANEL_NEW_TAB_MODE,
  DEFAULT_PANEL_SCOPE_MODE,
  PANEL_NEW_TAB_MODES,
  normalizePanelNewTabMode,
  usesTabOwnedPanels,
} from '@/lib/settings/panel-scope-mode';

const h = vi.hoisted(() => ({
  settings: { panelScope: 'window', panelNewTab: 'sync' } as {
    panelScope: 'window' | 'tab';
    panelNewTab: 'isolated' | 'sync';
  },
  setOptions: vi.fn(async (_options: { tabId?: number; path?: string; enabled?: boolean }) => {}),
  reload: vi.fn(() => {}),
  query: vi.fn(async (_query: { active?: boolean }) => [] as { id?: number }[]),
  session: {} as Record<string, unknown>,
  onChanged: [] as ((changes: unknown, area: string) => void)[],
  onCreated: [] as ((tab: { id?: number }) => void)[],
  onActivated: [] as ((info: { tabId: number; windowId: number }) => void)[],
  onReplaced: [] as ((addedTabId: number) => void)[],
}));

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getUISettings: async () => h.settings,
  },
}));

const { applyPanelOwnership, ensureTabPanel, installPanelOwnership, isTabOwnedInSession } =
  await import('@/lib/platform/panel-ownership');

/** Let the module's fire-and-forget promises settle. */
const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

/** The mode a previous part of this session already applied. */
const appliedInSession = (tabOwned: boolean) => {
  h.session.panelOwnership = { tabOwned };
};

beforeEach(() => {
  h.settings = { panelScope: DEFAULT_PANEL_SCOPE_MODE, panelNewTab: DEFAULT_PANEL_NEW_TAB_MODE };
  // `mockReset`, not `mockClear`: a `mockRejectedValueOnce` a test queued but
  // never consumed would otherwise fail the next test's first `setOptions`.
  h.setOptions.mockReset();
  h.setOptions.mockImplementation(async () => {});
  h.query.mockReset();
  h.query.mockImplementation(async (query: { active?: boolean }) =>
    query.active ? [{ id: 11 }] : [{ id: 11 }, { id: 12 }, { id: undefined }],
  );
  h.session = {};
  h.onChanged.length = 0;
  h.onCreated.length = 0;
  h.onActivated.length = 0;
  h.onReplaced.length = 0;

  h.reload.mockClear();
  vi.stubGlobal('chrome', {
    sidePanel: { setOptions: h.setOptions },
    runtime: { reload: h.reload },
    tabs: {
      query: h.query,
      onCreated: { addListener: (fn: (tab: { id?: number }) => void) => h.onCreated.push(fn) },
      onActivated: {
        addListener: (fn: (info: { tabId: number; windowId: number }) => void) =>
          h.onActivated.push(fn),
      },
      onReplaced: {
        addListener: (fn: (addedTabId: number) => void) => h.onReplaced.push(fn),
      },
    },
    storage: {
      session: {
        get: async (key: string) => ({ [key]: h.session[key] }),
        set: async (values: Record<string, unknown>) => {
          Object.assign(h.session, values);
        },
      },
      onChanged: {
        addListener: (fn: (changes: unknown, area: string) => void) => h.onChanged.push(fn),
      },
    },
  });
});

describe('panel scope settings', () => {
  it('ships isolation by default, and lists it first', () => {
    expect(DEFAULT_PANEL_SCOPE_MODE).toBe('window');
    expect(DEFAULT_PANEL_NEW_TAB_MODE).toBe('isolated');
    expect(PANEL_NEW_TAB_MODES).toEqual(['isolated', 'sync']);
  });

  it('coerces anything unknown to the default, never inventing a third mode', () => {
    expect(normalizePanelNewTabMode('isolated')).toBe('isolated');
    expect(normalizePanelNewTabMode('sync')).toBe('sync');
    for (const raw of [undefined, null, '', 'window', 'keep', 'close', 'isolated!', 0]) {
      expect(normalizePanelNewTabMode(raw)).toBe(DEFAULT_PANEL_NEW_TAB_MODE);
    }
  });

  it('needs both settings: tab scope alone is not tab ownership', () => {
    expect(usesTabOwnedPanels({ panelScope: 'tab', panelNewTab: 'isolated' })).toBe(true);
    expect(usesTabOwnedPanels({ panelScope: 'tab', panelNewTab: 'sync' })).toBe(false);
    expect(usesTabOwnedPanels({ panelScope: 'window', panelNewTab: 'isolated' })).toBe(false);
    expect(usesTabOwnedPanels({ panelScope: 'window', panelNewTab: 'sync' })).toBe(false);
  });
});

describe('applyPanelOwnership', () => {
  it('leaves the window-owned panel exactly as shipped', async () => {
    await applyPanelOwnership();

    expect(h.setOptions.mock.calls).toEqual([[{ enabled: true }]]);
    expect(h.query).not.toHaveBeenCalled();
    expect(await isTabOwnedInSession()).toBe(false);
  });

  it('enters tab-owned mode live, registering only the tabs in front of the user', async () => {
    h.settings = { panelScope: 'tab', panelNewTab: 'isolated' };
    await applyPanelOwnership();

    expect(h.setOptions.mock.calls).toEqual([
      [{ enabled: false }],
      // Registering every tab would be a one-way door per tab; the active tab is
      // the only one that needs a working icon right now, and the rest follow on
      // activation.
      [{ tabId: 11, path: 'sidepanel.html', enabled: true }],
    ]);
    expect(await isTabOwnedInSession()).toBe(true);
  });

  it('restores the window entry and reloads the extension on the way back', async () => {
    appliedInSession(true);
    h.settings = { panelScope: 'window', panelNewTab: 'sync' };

    await applyPanelOwnership();

    // Chrome keeps a tab's entry for the tab's whole life; only a reload drops
    // them, and a reload is what stops the window ending up half per-tab.
    expect(h.setOptions.mock.calls).toEqual([[{ enabled: true }]]);
    expect(h.reload).toHaveBeenCalledTimes(1);
    // Recorded before the reload, so a failed restart cannot leave the extension
    // believing it is still tab-owned.
    expect(await isTabOwnedInSession()).toBe(false);
  });

  it('does not reload when nothing was ever registered', async () => {
    await applyPanelOwnership();
    await applyPanelOwnership();
    expect(h.reload).not.toHaveBeenCalled();
  });

  it('follows the setting again in a fresh browser session', async () => {
    // A restart clears `storage.session` *and* the tab ids the entries hang off,
    // so there is nothing left to preserve.
    await applyPanelOwnership();
    expect(h.setOptions.mock.calls).toEqual([[{ enabled: true }]]);
  });

  it('does not throw when registering a tab fails', async () => {
    h.settings = { panelScope: 'tab', panelNewTab: 'isolated' };
    h.setOptions.mockRejectedValueOnce(new Error('tab gone')).mockRejectedValueOnce(new Error('x'));
    await expect(applyPanelOwnership()).resolves.toBeUndefined();
  });

  it('still applies when the tab strip cannot be read', async () => {
    h.settings = { panelScope: 'tab', panelNewTab: 'isolated' };
    h.query.mockRejectedValueOnce(new Error('no tabs'));

    await applyPanelOwnership();

    // The mode is applied; the active tabs are simply not registered yet, and the
    // next tab event does it.
    expect(h.setOptions.mock.calls).toEqual([[{ enabled: false }]]);
    expect(await isTabOwnedInSession()).toBe(true);
  });

  it('survives a sidePanel API that cannot be configured', async () => {
    vi.stubGlobal('chrome', {});
    await expect(applyPanelOwnership()).resolves.toBeUndefined();
    await expect(ensureTabPanel(7)).resolves.toBeUndefined();
    await expect(isTabOwnedInSession()).resolves.toBe(false);
  });
});

describe('ensureTabPanel', () => {
  it('does nothing while the session is window-owned', async () => {
    await ensureTabPanel(11);
    expect(h.setOptions).not.toHaveBeenCalled();
  });

  it('registers the tab without opening it', async () => {
    appliedInSession(true);
    await ensureTabPanel(11);

    expect(h.setOptions.mock.calls).toEqual([
      [{ tabId: 11, path: 'sidepanel.html', enabled: true }],
    ]);
  });

  it('keeps registering after the setting went back, because the session is tab-owned', async () => {
    appliedInSession(true);
    h.settings = { panelScope: 'window', panelNewTab: 'sync' };
    await ensureTabPanel(12);

    expect(h.setOptions.mock.calls).toEqual([
      [{ tabId: 12, path: 'sidepanel.html', enabled: true }],
    ]);
  });

  it('follows the setting before anything has been applied this session', async () => {
    h.settings = { panelScope: 'tab', panelNewTab: 'isolated' };
    await ensureTabPanel(12);
    expect(h.setOptions).toHaveBeenCalledWith({ tabId: 12, path: 'sidepanel.html', enabled: true });
  });
});

describe('installPanelOwnership', () => {
  it('applies once and keeps registration in step with tabs and settings', async () => {
    installPanelOwnership();
    await flush();
    expect(h.setOptions.mock.calls).toEqual([[{ enabled: true }]]);
    expect(h.onCreated).toHaveLength(1);
    expect(h.onActivated).toHaveLength(1);
    expect(h.onReplaced).toHaveLength(1);
    expect(h.onChanged).toHaveLength(1);

    // Entering tab-owned panels is live.
    h.settings = { panelScope: 'tab', panelNewTab: 'isolated' };
    h.onChanged[0]!(
      {
        uiSettings: {
          oldValue: { panelScope: 'tab', panelNewTab: 'sync' },
          newValue: { panelScope: 'tab', panelNewTab: 'isolated' },
        },
      },
      'local',
    );
    await flush();
    expect(h.setOptions.mock.calls).toContainEqual([{ enabled: false }]);

    // A new tab, a tab activation and a prerender/BFCache replacement all make the
    // tab openable. The replacement case matters because Chrome hands the entry to
    // nobody: the new id starts with no panel and nothing activates it.
    // `mockReset`, not `mockClear`: a `mockRejectedValueOnce` a test queued but
  // never consumed would otherwise fail the next test's first `setOptions`.
  h.setOptions.mockReset();
  h.setOptions.mockImplementation(async () => {});
    h.onCreated[0]!({ id: 21 });
    h.onActivated[0]!({ tabId: 22, windowId: 1 });
    h.onReplaced[0]!(23);
    await flush();
    expect(h.setOptions.mock.calls).toEqual([
      [{ tabId: 21, path: 'sidepanel.html', enabled: true }],
      [{ tabId: 22, path: 'sidepanel.html', enabled: true }],
      [{ tabId: 23, path: 'sidepanel.html', enabled: true }],
    ]);
  });

  it('resets through a reload when the settings go back to a window panel', async () => {
    h.settings = { panelScope: 'tab', panelNewTab: 'isolated' };
    installPanelOwnership();
    await flush();
    expect(await isTabOwnedInSession()).toBe(true);

    h.settings = { panelScope: 'window', panelNewTab: 'sync' };
    h.onChanged[0]!(
      {
        uiSettings: {
          oldValue: { panelScope: 'tab', panelNewTab: 'isolated' },
          newValue: { panelScope: 'window', panelNewTab: 'sync' },
        },
      },
      'local',
    );
    await flush();

    expect(h.setOptions.mock.calls).toContainEqual([{ enabled: true }]);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it('ignores unrelated settings writes and other storage areas', async () => {
    installPanelOwnership();
    await flush();
    // `mockReset`, not `mockClear`: a `mockRejectedValueOnce` a test queued but
  // never consumed would otherwise fail the next test's first `setOptions`.
  h.setOptions.mockReset();
  h.setOptions.mockImplementation(async () => {});

    const unchanged = { panelScope: 'tab', panelNewTab: 'sync' };
    h.onChanged[0]!(
      { uiSettings: { oldValue: unchanged, newValue: { ...unchanged, theme: 'dark' } } },
      'local',
    );
    h.onChanged[0]!(
      {
        uiSettings: {
          oldValue: { panelScope: 'tab', panelNewTab: 'sync' },
          newValue: { panelScope: 'tab', panelNewTab: 'isolated' },
        },
      },
      'sync',
    );
    await flush();

    expect(h.setOptions).not.toHaveBeenCalled();
  });
});
