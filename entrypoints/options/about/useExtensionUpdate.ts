import { useCallback, useEffect, useRef, useState } from 'react';
import {
  UPDATE_AVAILABLE_KEY,
  checkForUpdate,
  readAvailableUpdate,
  reloadExtension,
} from '@/lib/platform/extension-update';

type ExtensionUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'preparing'
  | 'ready'
  | 'throttled'
  | 'error';

export interface ExtensionUpdateState {
  status: ExtensionUpdateStatus;
  /** The version announced as available, once Chrome has named one. */
  version: string | null;
  /** When the last "up to date" check settled, for the timestamp line. */
  checkedAt: number | null;
}

export interface UseExtensionUpdateReturn extends ExtensionUpdateState {
  check: () => Promise<void>;
  restart: () => void;
}

const INITIAL_STATE: ExtensionUpdateState = {
  status: 'idle',
  version: null,
  checkedAt: null,
};

/**
 * Owns the About page's update state.
 *
 * Only two inputs move it: the button the user clicks (`check`), and the
 * browser's update-ready record in `storage.session` (written by the background
 * worker, watched here through `storage.onChanged`). There is no polling timer:
 * Chrome already checks for updates on its own, and the manual check is a
 * one-shot request.
 */
export function useExtensionUpdate(): UseExtensionUpdateReturn {
  const [state, setState] = useState<ExtensionUpdateState>(INITIAL_STATE);
  const busyRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const applyReady = (version: string) => {
      if (cancelled) return;
      setState((previous) =>
        previous.status === 'ready' && previous.version === version
          ? previous
          : { status: 'ready', version, checkedAt: null },
      );
    };

    // The worker may have recorded the update before this page was opened.
    void readAvailableUpdate().then((update) => {
      if (update) applyReady(update.version);
    });

    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
      if (areaName !== 'session' || !(UPDATE_AVAILABLE_KEY in changes)) return;
      void readAvailableUpdate().then((update) => {
        if (update) {
          applyReady(update.version);
          return;
        }
        // The pending record was cleared (for example by another page finding
        // it stale); never keep advertising a version that is gone.
        if (!cancelled) {
          setState((previous) =>
            previous.status === 'ready' ? INITIAL_STATE : previous,
          );
        }
      });
    };

    try {
      chrome.storage?.onChanged?.addListener(onChanged);
    } catch {
      /* Non-extension test contexts have no storage; the page still renders. */
    }
    return () => {
      cancelled = true;
      try {
        chrome.storage?.onChanged?.removeListener(onChanged);
      } catch {
        /* See the addListener guard. */
      }
    };
  }, []);

  const check = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setState((previous) => ({ ...previous, status: 'checking', checkedAt: null }));
    try {
      const result = await checkForUpdate();
      setState((previous) => {
        // The ready event can land while the check promise is still resolving;
        // it is the stronger signal and must not be overwritten.
        if (previous.status === 'ready') return previous;
        switch (result.status) {
          case 'no_update':
            return { status: 'up_to_date', version: null, checkedAt: Date.now() };
          case 'throttled':
            return { status: 'throttled', version: null, checkedAt: null };
          case 'update_available':
            return { status: 'preparing', version: result.version, checkedAt: null };
          default:
            return { status: 'error', version: null, checkedAt: null };
        }
      });
    } finally {
      busyRef.current = false;
    }
  }, []);

  const restart = useCallback(() => {
    reloadExtension();
  }, []);

  return { ...state, check, restart };
}
