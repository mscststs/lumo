/**
 * Right-click menu registration must be idempotent under concurrency.
 *
 * `chrome.contextMenus.removeAll` and every `create` are asynchronous round
 * trips, and a rebuild resolves its locale bundle in between. Two rebuilds in
 * flight at once — the service worker cold-starting while a stored language
 * change arrives — therefore both finish removing before either creates, and the
 * second pass collides with every id the first one just added. That produced one
 * "Cannot create item with duplicate id" per menu item (sixteen lines) and left
 * the menu holding whichever pass happened to win.
 *
 * The fake below models the real API contract closely enough to catch it: menu
 * items live in the browser, `removeAll` clears them asynchronously, `create`
 * fails when an id is taken, and `runtime.lastError` is only defined for the
 * duration of a callback.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { en } from '@/i18n/en';
import { zh } from '@/i18n/zh';
import de from '@/i18n/locales/de.json';
import { QUICK_ACTIONS, QUICK_ACTION_PARENT_IDS } from '@/lib/prompt/quick-actions';

/** Every item a rebuild is expected to leave behind: one root per scope plus each action. */
const EXPECTED_ITEM_COUNT = QUICK_ACTIONS.length + Object.keys(QUICK_ACTION_PARENT_IDS).length;

interface FakeMenuItem {
  id: string;
  parentId?: string | number;
  title?: string;
}

type StorageChangeListener = (
  changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
  areaName: string,
) => void;

interface FakeChromeOptions {
  /** Latency of `chrome.storage.local.get`, which is what widens the race window. */
  storageDelayMs?: number;
  /** Latency of `removeAll`. */
  removeDelayMs?: number;
  /** The browser's UI language, which is what an `'auto'` preference resolves to. */
  uiLanguage?: string;
  /**
   * Items already present in the browser when the extension starts, plus the ids
   * the *first* `removeAll` fails to clear — i.e. a browser that still holds
   * items the extension believes it removed, which is what a duplicate-id
   * rejection means in practice.
   */
  staleItems?: string[];
  /** Makes the settings read reject, so the rebuild must fall back to English. */
  storageFails?: boolean;
  /** Which panel a clicked action should be addressed to. */
  panelScope?: 'window' | 'tab';
}

function installFakeChrome(options: FakeChromeOptions = {}) {
  const items = new Map<string, FakeMenuItem>();
  // Ids the browser rejected as already taken, in creation order.
  const duplicateErrors: string[] = [];
  const changeListeners: StorageChangeListener[] = [];
  const clickListeners: ((info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void)[] = [];
  /** Everything written to `storage.session`, in order. */
  const sessionWrites: Record<string, unknown>[] = [];
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const settings: { language: string; panelScope: 'window' | 'tab'; panelNewTab: 'sync' } = {
    language: 'en',
    panelScope: options.panelScope ?? 'window',
    // `sync` keeps tab scope out of the per-tab registration path, which is a
    // different feature; this suite is about where the action is addressed.
    panelNewTab: 'sync',
  };

  for (const id of options.staleItems ?? []) {
    items.set(id, { id, title: 'stale' });
  }

  let removeAllCalls = 0;
  // Outstanding timers, so `settle()` can tell "the chain is thinking" from
  // "the chain is done".
  let inFlight = 0;
  let lastError: { message: string } | undefined;

  const later = (run: () => void, delay: number) => {
    inFlight += 1;
    setTimeout(() => {
      inFlight -= 1;
      run();
    }, delay);
  };

  const stub = {
    runtime: {
      get lastError() {
        return lastError;
      },
    },
    i18n: { getUILanguage: () => options.uiLanguage ?? 'en' },
    sidePanel: { open: async () => {} },
    storage: {
      local: {
        get: (key: string) => {
          if (options.storageFails) return Promise.reject(new Error('storage unavailable'));
          return new Promise<Record<string, unknown>>((resolve) => {
            later(() => resolve({ [key]: { ...settings } }), options.storageDelayMs ?? 0);
          });
        },
      },
      session: {
        get: async () => ({}),
        set: (items: Record<string, unknown>) =>
          new Promise<void>((resolve) => {
            later(() => {
              sessionWrites.push(items);
              resolve();
            }, 0);
          }),
      },
      onChanged: {
        addListener: (listener: StorageChangeListener) => changeListeners.push(listener),
      },
    },
    contextMenus: {
      onClicked: {
        addListener: (listener: (info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void) =>
          clickListeners.push(listener),
      },
      removeAll: (callback: () => void) => {
        removeAllCalls += 1;
        const survivors = removeAllCalls === 1 ? (options.staleItems ?? []) : [];
        later(() => {
          for (const id of [...items.keys()]) {
            if (!survivors.includes(id)) items.delete(id);
          }
          callback();
        }, options.removeDelayMs ?? 0);
      },
      create: (properties: FakeMenuItem, callback?: () => void) => {
        later(() => {
          const id = String(properties.id);
          if (items.has(id)) {
            duplicateErrors.push(id);
            lastError = { message: `Cannot create item with duplicate id ${id}` };
          } else {
            items.set(id, { id, parentId: properties.parentId, title: properties.title });
            lastError = undefined;
          }
          try {
            callback?.();
          } finally {
            // Chrome only defines `lastError` for the duration of the callback.
            lastError = undefined;
          }
        }, 0);
      },
      update: (id: string | number, properties: { title?: string }, callback?: () => void) => {
        later(() => {
          const item = items.get(String(id));
          if (!item) {
            lastError = { message: `Cannot find menu item with id ${id}` };
          } else {
            if (properties.title !== undefined) item.title = properties.title;
            lastError = undefined;
          }
          try {
            callback?.();
          } finally {
            lastError = undefined;
          }
        }, 0);
      },
    },
  };

  vi.stubGlobal('chrome', stub);

  return {
    items,
    duplicateErrors,
    warn,
    get removeAllCalls() {
      return removeAllCalls;
    },

    /** Waits until no menu call is outstanding any more. */
    async settle() {
      for (let tick = 0; tick < 400; tick += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (inFlight > 0) continue;
        // One more turn: a resolved step schedules the next one as a microtask.
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (inFlight === 0) return;
      }
      throw new Error('the fake chrome never settled');
    },

    /** Fires a right-click on `tab` as Chrome would. */
    click(tab: { id: number; windowId: number; title: string; url: string }) {
      for (const listener of clickListeners) {
        const info = {
          menuItemId: 'lumo-page-ask',
          pageUrl: tab.url,
          editable: false,
        } as chrome.contextMenus.OnClickData;
        listener(info, tab as chrome.tabs.Tab);
      }
    },

    /** The keys of everything written to `storage.session`. */
    get pendingKeys(): string[] {
      return sessionWrites.flatMap((write) => Object.keys(write));
    },

    /** Simulates the language field of `uiSettings` changing in another context. */
    setLanguage(next: string) {
      const previous = settings.language;
      settings.language = next;
      const changes = {
        uiSettings: { oldValue: { language: previous }, newValue: { language: next } },
      };
      for (const listener of changeListeners) listener(changes, 'local');
    },
  };
}

/** Imports the module under test with fresh rebuild state. */
async function loadSubject() {
  vi.resetModules();
  return import('@/lib/prompt/context-menu');
}

describe('context menu registration', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('creates each item once when a rebuild is superseded mid-flight', async () => {
    const browser = installFakeChrome({ storageDelayMs: 10, removeDelayMs: 5 });
    const { registerContextMenus } = await loadSubject();

    registerContextMenus();
    // Let the first pass reach its locale await, then change the language: the
    // exact window in which the old implementation had already queued its
    // creates without having removed anything.
    await new Promise((resolve) => setTimeout(resolve, 1));
    browser.setLanguage('zh');
    await browser.settle();

    expect(browser.duplicateErrors).toEqual([]);
    expect(browser.items.size).toBe(EXPECTED_ITEM_COUNT);
    // The superseded pass bailed out before touching the live menu, so the only
    // teardown is the one belonging to the pass that actually built it.
    expect(browser.removeAllCalls).toBe(1);
    expect(browser.warn).not.toHaveBeenCalled();
  });

  it('wires every action under its scope root', async () => {
    const browser = installFakeChrome();
    const { registerContextMenus } = await loadSubject();

    registerContextMenus();
    await browser.settle();

    for (const scope of Object.keys(QUICK_ACTION_PARENT_IDS) as Array<
      keyof typeof QUICK_ACTION_PARENT_IDS
    >) {
      const rootId = QUICK_ACTION_PARENT_IDS[scope];
      expect(browser.items.get(rootId)?.parentId).toBeUndefined();
      for (const action of QUICK_ACTIONS.filter((entry) => entry.scope === scope)) {
        expect(browser.items.get(action.id)?.parentId).toBe(rootId);
      }
    }
  });

  it('repairs the menu once when stale items survive the teardown', async () => {
    const browser = installFakeChrome({
      removeDelayMs: 1,
      staleItems: ['lumo-root-page', 'lumo-page-ask'],
    });
    const { registerContextMenus } = await loadSubject();

    registerContextMenus();
    await browser.settle();

    // Both stale ids were rejected exactly once, then the repair pass cleared
    // the browser's menu and rebuilt it completely.
    expect(browser.duplicateErrors).toEqual(['lumo-root-page', 'lumo-page-ask']);
    expect(browser.removeAllCalls).toBe(2);
    expect(browser.items.size).toBe(EXPECTED_ITEM_COUNT);
    // A whole failed pass is one log line, not one per item.
    expect(browser.warn).toHaveBeenCalledTimes(1);
  });

  it('falls back to the browser language when the stored language cannot be read', async () => {
    // The labels are bundled statically, so an unreadable preference degrades to
    // "auto" — the browser's own language — not to a hard-coded English menu.
    const browser = installFakeChrome({ storageFails: true, uiLanguage: 'de' });
    const { registerContextMenus } = await loadSubject();

    registerContextMenus();
    await browser.settle();

    expect(browser.items.size).toBe(EXPECTED_ITEM_COUNT);
    expect(browser.items.get('lumo-page-ask')?.title).toBe(de.menu.ask);
  });

  it('retitles the menu in place when the language changes', async () => {
    const browser = installFakeChrome({ storageDelayMs: 2 });
    const { registerContextMenus } = await loadSubject();

    registerContextMenus();
    await browser.settle();
    // The root label is "Lumo" in every bundle, so it cannot witness a relabel;
    // the action label is what actually changes.
    expect(browser.items.get('lumo-page-ask')?.title).toBe(en.menu.ask);

    browser.setLanguage('zh');
    await browser.settle();

    expect(browser.duplicateErrors).toEqual([]);
    expect(browser.items.size).toBe(EXPECTED_ITEM_COUNT);
    expect(browser.items.get('lumo-page-ask')?.title).toBe(zh.menu.ask);
    // Relabelled, not rebuilt: a teardown here is what made the menu vanish for
    // a round trip and swallows a click aimed at an item that was just drawn.
    expect(browser.removeAllCalls).toBe(1);
  });
});

describe('context menu action addressing', () => {
  /**
   * A click is addressed to one panel, because `chrome.storage.session` is shared
   * by every panel document and tab mode keeps one document per tab alive. The
   * write names the panel `uiSettings.panelScope` resolves for the clicked tab
   * (`w3.t7` here); the panel reads only its own key, so a single global key would
   * be claimed by whichever document reacted first.
   */
  it.each([
    ['window', ['contextMenuPending:w3']],
    ['tab', ['contextMenuPending:w3.t7']],
  ] as const)('addresses a %s-scoped panel under its own key', async (panelScope, expected) => {
    const browser = installFakeChrome({ panelScope });
    const { registerContextMenus } = await loadSubject();
    registerContextMenus();
    await browser.settle();

    browser.click({ id: 7, windowId: 3, title: 'T', url: 'https://example.com' });
    await browser.settle();

    expect(browser.pendingKeys).toEqual(expected);
  });
});
