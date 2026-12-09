import { useSyncExternalStore } from 'react';
import {
  getBackgroundTurns,
  subscribeBackgroundTurns,
} from '@/lib/platform/background-turns';
import type { RunningTurnInfo } from '@/lib/turn-host/protocol';

/**
 * The turns the host is running right now, including turns whose tab is gone.
 *
 * Rendered as a quiet "running" marker in the conversation list so background
 * work stays reachable: with one panel surface per window, a turn started in a
 * closed tab has no other visible trace until it settles.
 */
export function useBackgroundTurns(): RunningTurnInfo[] {
  return useSyncExternalStore(
    subscribeBackgroundTurns,
    getBackgroundTurns,
    getBackgroundTurns,
  );
}
