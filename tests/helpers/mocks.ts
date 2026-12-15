import { vi } from 'vitest';

/**
 * Shared module doubles for the test suite.
 *
 * Every component test used to write its own `vi.mock` body, which meant the
 * same four modules were re-declared 50 times each — and every one of them had
 * to be edited when the real module grew a field. These factories are the single
 * declaration. `vi.mock` factories are hoisted, so they cannot close over
 * imports; each test reaches them through the factory itself:
 *
 * ```ts
 * vi.mock('react-i18next', async () => (await import('./helpers/mocks')).i18nMock());
 * ```
 *
 * Values that must be live across a test (a switch flipped by a `beforeEach`,
 * a spy a test asserts on) stay in `vi.hoisted` and are passed in as options.
 */

/** A translation lookup that echoes keys, as most component tests want. */
export type Translate = (key: string, vars?: Record<string, unknown>) => string;

export interface I18nMockOptions {
  /** Copy for keys the assertion looks at; everything else echoes its key. */
  labels?: Record<string, string>;
  /** What the component sees as the active language. */
  language?: string;
  /** Replace the lookup entirely (for tests that assert on interpolation). */
  format?: Translate;
}

/**
 * i18next without an instance: `t` echoes the key, or returns `labels[key]`.
 *
 * Echoing means an assertion can target a key without duplicating copy, which is
 * why the suite never asserts on translated strings.
 */
export function i18nMock(options: I18nMockOptions = {}) {
  const { labels = {}, language = 'en', format } = options;

  const t: Translate = (key, vars) => {
    if (format) return format(key, vars);
    const value = labels[key] ?? key;
    if (!vars) return value;
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name: string) => {
      const replacement = vars[name];
      return replacement === undefined ? match : String(replacement);
    });
  };

  const i18n = {
    language,
    resolvedLanguage: language,
    changeLanguage: async () => {},
    on: () => {},
    off: () => {},
  };

  return {
    useTranslation: () => ({ t, i18n }),
    Trans: ({ children }: { children?: unknown }) => children,
    initReactI18next: { type: '3rdParty', init: () => {} },
    default: { t, language, changeLanguage: i18n.changeLanguage },
  };
}

/** `useStorageWatch`'s no-op: these tests drive `chrome.storage.onChanged` themselves. */
export function storageWatchMock() {
  return { useStorageWatch: () => {} };
}

/**
 * An in-memory `chrome.storage.local` that behaves like the real one.
 *
 * The real API resolves `get(key)` to `{}` when the key is absent, resolves
 * `get(null)` to the whole area, and fires `onChanged` for the keys a `set`
 * actually touched. Hand-rolled stubs in the suite kept getting those three
 * details wrong, which is how a "storage event" test ends up passing against a
 * fake that never emits.
 */
export interface ChromeStorageFake {
  /** Current contents, readable by a test after the fact. */
  readonly data: Map<string, unknown>;
  get: (keys?: unknown) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
  remove: (keys: unknown) => Promise<void>;
  /** Seed the area without firing a change event. */
  seed: (items: Record<string, unknown>) => void;
  /** Every `onChanged` listener the code under test registered. */
  readonly listeners: Array<(changes: Record<string, unknown>, area: string) => void>;
  /** Fire a change event as Chrome would after `set`/`remove`. */
  emit: (changes: Record<string, unknown>) => void;
}

export function fakeChromeStorage(
  initial: Record<string, unknown> = {},
  areaName: 'local' | 'session' | 'sync' = 'local',
  listeners: ChromeStorageFake['listeners'] = [],
): ChromeStorageFake {
  const data = new Map<string, unknown>(Object.entries(initial));

  const select = (keys: unknown): string[] => {
    if (keys == null) return [...data.keys()];
    if (typeof keys === 'string') return [keys];
    if (Array.isArray(keys)) return keys.map(String);
    return Object.keys(keys as Record<string, unknown>);
  };

  const storage = {
    data,
    listeners,
    seed: (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) data.set(key, value);
    },
    get: async (keys?: unknown) => {
      const out: Record<string, unknown> = {};
      if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
        for (const [key, fallback] of Object.entries(keys as Record<string, unknown>)) {
          out[key] = data.has(key) ? data.get(key) : fallback;
        }
        return out;
      }
      for (const key of select(keys)) if (data.has(key)) out[key] = data.get(key);
      return out;
    },
    set: async (items: Record<string, unknown>) => {
      const changes: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(items)) {
        changes[key] = { oldValue: data.get(key), newValue: value };
        data.set(key, value);
      }
      storage.emit(changes);
    },
    remove: async (keys: unknown) => {
      const changes: Record<string, unknown> = {};
      for (const key of select(keys)) {
        changes[key] = { oldValue: data.get(key), newValue: undefined };
        data.delete(key);
      }
      storage.emit(changes);
    },
    emit: (changes: Record<string, unknown>) => {
      for (const listener of [...listeners]) listener(changes, areaName);
    },
  };
  return storage;
}

export interface ChromeFakeOptions {
  /** Initial `chrome.storage.local` contents. */
  stored?: Record<string, unknown>;
  /** Initial `chrome.storage.session` contents (cleared by a simulated restart). */
  sessionStored?: Record<string, unknown>;
  /** Extra members merged onto the stub, e.g. `{ tabs: { query } }`. */
  extra?: Record<string, unknown>;
  /** Replace the storage area outright (a test driving its own event stream). */
  storage?: ChromeStorageFake;
}

export interface ChromeFake extends ChromeStorageFake {
  /** Backing store of `chrome.storage.session`, separate from `local`. */
  session: ChromeStorageFake;
}

/**
 * Install a `chrome` global shaped like the parts this codebase reads.
 *
 * Replaces the hand-written stubs (57 files) that each re-derived
 * `chrome.storage.local.get/set` and an `onChanged` listener list. Returns the
 * local storage fake, with the session area beside it, so a test can seed and
 * assert; `vi.unstubAllGlobals()` undoes it.
 */

export function installChrome(options: ChromeFakeOptions = {}): ChromeFake {
  const local = options.storage ?? fakeChromeStorage(options.stored);
  // `session` is a different area, not an alias: the panel-scope pointers are
  // required to die with the browser session, and a shared Map hid a write
  // going to the wrong area.
  const session = fakeChromeStorage(options.sessionStored, 'session', local.listeners);
  const storageArea = {
    get: local.get,
    set: local.set,
    remove: local.remove,
    clear: async () => {
      const changes: Record<string, unknown> = {};
      for (const key of [...local.data.keys()]) changes[key] = { oldValue: local.data.get(key) };
      local.data.clear();
      local.emit(changes);
    },
  };

  vi.stubGlobal('chrome', {
    storage: {
      local: storageArea,
      session: {
        get: session.get,
        set: session.set,
        remove: session.remove,
        clear: async () => {
          const changes: Record<string, unknown> = {};
          for (const key of [...session.data.keys()]) changes[key] = { oldValue: session.data.get(key) };
          session.data.clear();
          session.emit(changes);
        },
      },
      sync: storageArea,
      onChanged: {
        addListener: (listener: (changes: Record<string, unknown>, area: string) => void) => {
          local.listeners.push(listener);
        },
        removeListener: (listener: (changes: Record<string, unknown>, area: string) => void) => {
          const index = local.listeners.indexOf(listener);
          if (index >= 0) local.listeners.splice(index, 1);
        },
        hasListener: () => true,
      },
    },
    runtime: {
      id: 'lumo-test',
      lastError: undefined,
      getURL: (path = '') => `chrome-extension://lumo-test/${path}`,
      getManifest: () => ({ version: '0.0.0-test' }),
      sendMessage: async () => undefined,
      connect: () => ({ postMessage() {}, disconnect() {}, onMessage: { addListener() {} }, onDisconnect: { addListener() {} } }),
      onMessage: { addListener() {}, removeListener() {}, hasListener: () => false },
      onConnect: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [],
      sendMessage: async () => undefined,
      get: async () => undefined,
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    ...options.extra,
  });

  return Object.assign(local, { session });
}
