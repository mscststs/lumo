/**
 * Extension update checks and the pending-update record shared by the background
 * worker and the options page.
 *
 * Chrome only exposes `runtime.requestUpdateCheck()` / `onUpdateAvailable` to
 * builds installed from an extension store. Unpacked builds (every GitHub
 * Actions artifact, `load unpacked`, `wxt dev`) have no browser-managed update
 * channel, so the About page hides the entry for that channel entirely rather
 * than offering a button that can only fail.
 *
 * The "update is ready" signal is owned by the background worker: Chrome wakes
 * it for `onUpdateAvailable` even when no extension page is open, and the record
 * lands in `storage.session` so an About page opened later still sees it. That
 * area is deliberate — Chrome dies with the browser session, which is when a
 * pending update would have been applied anyway.
 */

import { getExtensionVersion, getReleaseChannel } from './extension-info';

/** `storage.session` key holding the update announced by the browser. */
export const UPDATE_AVAILABLE_KEY = 'extensionUpdateAvailable';

interface AvailableUpdate {
  version: string;
  detectedAt: number;
}

type UpdateCheckResult =
  | { status: 'no_update' }
  | { status: 'throttled' }
  | { status: 'update_available'; version: string }
  | { status: 'error' };

function runtime(): typeof chrome.runtime | undefined {
  try {
    return typeof chrome !== 'undefined' ? chrome.runtime : undefined;
  } catch {
    return undefined;
  }
}

function sessionArea(): chrome.storage.StorageArea | undefined {
  try {
    return typeof chrome !== 'undefined' ? chrome.storage?.session : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether this build has a browser-managed update channel at all.
 *
 * `github` covers the Actions artifact, unpacked builds and dev builds; all of
 * them can only be updated by replacing the folder by hand.
 */
export function supportsUpdateCheck(): boolean {
  return getReleaseChannel() !== 'github';
}

function versionParts(version: string): number[] {
  return version.split('.').map((part) => {
    const value = Number.parseInt(part, 10);
    return Number.isFinite(value) && value > 0 ? value : 0;
  });
}

/** `candidate` is strictly newer than `current` (dot-separated integers). */
function isNewerVersion(candidate: string, current: string): boolean {
  if (!candidate) return false;
  if (!current) return true;
  const next = versionParts(candidate);
  const running = versionParts(current);
  const length = Math.max(next.length, running.length);
  for (let index = 0; index < length; index++) {
    const a = next[index] ?? 0;
    const b = running[index] ?? 0;
    if (a !== b) return a > b;
  }
  return false;
}

function parseAvailableUpdate(value: unknown): AvailableUpdate | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { version?: unknown; detectedAt?: unknown };
  if (typeof raw.version !== 'string' || raw.version.trim() === '') return null;
  if (typeof raw.detectedAt !== 'number' || !Number.isFinite(raw.detectedAt)) return null;
  return { version: raw.version, detectedAt: raw.detectedAt };
}

async function clearAvailableUpdate(): Promise<void> {
  try {
    await sessionArea()?.remove(UPDATE_AVAILABLE_KEY);
  } catch {
    /* A clearing failure costs a stale banner, never a broken page. */
  }
}

/**
 * Record the update the browser announced as ready.
 *
 * An extension that reloaded already runs the new version; comparing against
 * the manifest keeps a late or replayed event from resurrecting the ready state.
 */
async function recordAvailableUpdate(version: string): Promise<void> {
  if (!isNewerVersion(version, getExtensionVersion())) return;
  const area = sessionArea();
  if (!area) return;
  try {
    await area.set({
      [UPDATE_AVAILABLE_KEY]: { version, detectedAt: Date.now() } satisfies AvailableUpdate,
    });
  } catch (error) {
    console.warn('[Lumo] Failed to record the available extension update:', error);
  }
}

/** The pending update announced this browser session, if still newer than us. */
export async function readAvailableUpdate(): Promise<AvailableUpdate | null> {
  const area = sessionArea();
  if (!area) return null;
  try {
    const stored = await area.get(UPDATE_AVAILABLE_KEY);
    const update = parseAvailableUpdate(stored?.[UPDATE_AVAILABLE_KEY]);
    if (!update) return null;
    if (!isNewerVersion(update.version, getExtensionVersion())) {
      await clearAvailableUpdate();
      return null;
    }
    return update;
  } catch {
    return null;
  }
}

/**
 * Ask the browser to run an update check now.
 *
 * `throttled` is a normal answer (Chrome limits how often extensions may ask),
 * kept separate from `error` so the page can say "try again later" instead of
 * claiming the check failed. Non-store builds never reach this through the UI;
 * a missing API still degrades to `error`.
 */
export async function checkForUpdate(): Promise<UpdateCheckResult> {
  const api = runtime();
  if (!api || typeof api.requestUpdateCheck !== 'function') {
    return { status: 'error' };
  }
  try {
    const result = await api.requestUpdateCheck();
    if (result?.status === 'update_available') {
      if (typeof result.version !== 'string' || result.version.trim() === '') {
        return { status: 'error' };
      }
      return { status: 'update_available', version: result.version };
    }
    if (result?.status === 'no_update' || result?.status === 'throttled') {
      return { status: result.status };
    }
    return { status: 'error' };
  } catch {
    return { status: 'error' };
  }
}

/**
 * Register the browser's update-ready signal in the background worker.
 *
 * Must run synchronously at worker startup so Chrome can wake the worker with
 * the event; the version is only read from the browser, never from a page.
 */
export function listenForAvailableUpdates(): void {
  const api = runtime();
  api?.onUpdateAvailable?.addListener((details) => {
    if (typeof details?.version === 'string' && details.version.trim() !== '') {
      void recordAvailableUpdate(details.version);
    }
  });
}

/** Reload the whole extension so the downloaded version becomes active. */
export function reloadExtension(): void {
  runtime()?.reload?.();
}
