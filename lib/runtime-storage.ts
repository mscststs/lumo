/**
 * Storage access for every trusted context — including the offscreen host.
 *
 * `chrome.storage` is the one extension API the offscreen document does *not*
 * get (it only receives `chrome.runtime`), while the host that runs assistant
 * turns needs exactly the same settings the side panel reads: providers, UI
 * settings, MCP settings, session-scoped collector logs. Two options were on the
 * table:
 *
 * 1. install a fake `chrome.storage` on the offscreen global, or
 * 2. route the handful of real call sites through one accessor.
 *
 * This is (2). The whole turn path touches storage through
 * `store/storage.ts`'s two helpers and `lib/mcp/session-store.ts`'s one area
 * accessor, so a single, typed seam covers it without pretending to be Chrome:
 * a missing API stays visible instead of silently behaving differently.
 *
 * When `chrome.storage` exists (side panel, options page, service worker) the
 * native area is used unchanged. Inside the offscreen host,
 * `lib/turn-host/bridge.ts` installs a remote adapter that forwards to the
 * service worker, which owns the real API.
 *
 * Deliberate omission: `onChanged` in the remote case is pushed by the service
 * worker as a broadcast, not polled — see `emitRemoteStorageChange`.
 */

export type StorageAreaName = 'local' | 'session';

/** One changed key, mirroring `chrome.storage.StorageChange`. */
export interface StorageChange {
  oldValue?: unknown;
  newValue?: unknown;
}

export type StorageChangeListener = (
  area: StorageAreaName,
  changes: Record<string, StorageChange>,
) => void;

/**
 * The transport the offscreen host uses instead of `chrome.storage`.
 *
 * Kept to the three operations the app actually performs. `getKeys` is not part
 * of it because nothing calls it; adding it speculatively would be one more
 * remote shape to keep in sync.
 */
export interface RemoteStorageAdapter {
  get(area: StorageAreaName, keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(area: StorageAreaName, values: Record<string, unknown>): Promise<void>;
  remove(area: StorageAreaName, keys: string | string[]): Promise<void>;
}

let remote: RemoteStorageAdapter | null = null;

const changeListeners = new Set<StorageChangeListener>();
/**
 * The `chrome.storage.onChanged` object the fan-out is attached to.
 *
 * Tracked by identity rather than by a boolean: a test suite (or an extension
 * reload) can swap the whole `chrome` global, and a boolean would then leave the
 * listener attached to the discarded one.
 */
interface NativeChangeSource {
  addListener: (listener: (changes: Record<string, StorageChange>, area: string) => void) => void;
  removeListener?: (listener: (changes: Record<string, StorageChange>, area: string) => void) => void;
}

let nativeChangeSource: NativeChangeSource | null = null;
let nativeHandler:
  | ((changes: Record<string, StorageChange>, area: string) => void)
  | null = null;

/** True when this context owns the real `chrome.storage` API. */
export function hasNativeStorage(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
}

/** Install (or clear) the offscreen host's bridge. */
export function installRemoteStorage(adapter: RemoteStorageAdapter | null): void {
  remote = adapter;
}

function nativeArea(area: StorageAreaName): chrome.storage.StorageArea | undefined {
  return typeof chrome === 'undefined' ? undefined : chrome.storage?.[area];
}

/** Read one key, several keys, or (`null`/omitted) the whole area. */
export async function storageGet(
  area: StorageAreaName,
  keys?: string | string[] | null,
): Promise<Record<string, unknown>> {
  const native = nativeArea(area);
  if (native) {
    // `get(undefined)` returns the whole area, which is what the callers that
    // pass nothing rely on (config export, diagnostics).
    return (await native.get(keys as string | string[] | undefined)) as Record<string, unknown>;
  }
  if (!remote) return {};
  return remote.get(area, keys ?? null);
}

/** Write a record of values into an area. */
export async function storageSet(
  area: StorageAreaName,
  values: Record<string, unknown>,
): Promise<void> {
  const native = nativeArea(area);
  if (native) {
    await native.set(values);
    return;
  }
  if (!remote) throw new Error(`chrome.storage.${area} is unavailable in this context`);
  await remote.set(area, values);
}

/** Remove one key or several. */
export async function storageRemove(
  area: StorageAreaName,
  keys: string | string[],
): Promise<void> {
  const native = nativeArea(area);
  if (native) {
    await native.remove(keys);
    return;
  }
  if (!remote) return;
  await remote.remove(area, keys);
}

/**
 * Subscribe to `chrome.storage` changes in this context.
 *
 * In the host the events arrive over the bridge (the service worker sees the
 * real `onChanged` and rebroadcasts them), so subscribers work identically in
 * both worlds. Remote events are delivered by {@link emitRemoteStorageChange}.
 */
export function onStorageChange(listener: StorageChangeListener): () => void {
  changeListeners.add(listener);
  installNativeChangeListener();
  return () => {
    changeListeners.delete(listener);
    releaseNativeChangeListener();
  };
}

/** Fan a change out to local subscribers. Used by the host's bridge. */
export function emitRemoteStorageChange(
  area: StorageAreaName,
  changes: Record<string, StorageChange>,
): void {
  if (changeListeners.size === 0) return;
  for (const listener of [...changeListeners]) {
    try {
      listener(area, changes);
    } catch (error) {
      console.error('[Lumo] storage change listener threw:', error);
    }
  }
}

function installNativeChangeListener(): void {
  // Guard on the event object itself rather than on `local`: a context can have
  // `onChanged` without every area, and tests stub exactly the parts they use.
  const events = (typeof chrome === 'undefined'
    ? undefined
    : (chrome.storage?.onChanged as unknown)) as NativeChangeSource | undefined;
  if (!events?.addListener) return;
  if (nativeChangeSource === events && nativeHandler) return;

  // A different event object means a different `chrome` global (a test suite, or
  // an extension reload): drop the old attachment rather than leaking it.
  if (nativeChangeSource && nativeHandler) {
    try {
      nativeChangeSource.removeListener?.(nativeHandler);
    } catch {
      // The old global is gone.
    }
  }

  nativeHandler ??= (changes, areaName) => {
    if (areaName !== 'local' && areaName !== 'session') return;
    emitRemoteStorageChange(areaName as StorageAreaName, changes);
  };
  nativeChangeSource = events;
  events.addListener(nativeHandler);
}

/** Detach from `chrome.storage.onChanged` once nobody is listening. */
function releaseNativeChangeListener(): void {
  if (changeListeners.size > 0) return;
  if (!nativeChangeSource || !nativeHandler) return;
  try {
    nativeChangeSource.removeListener?.(nativeHandler);
  } catch {
    // Already detached.
  }
  nativeChangeSource = null;
}
