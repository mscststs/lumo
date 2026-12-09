import { useSyncExternalStore } from 'react';
import {
  getBackgroundTurns,
  getHeldConversations,
  subscribeBackgroundTurns,
} from '@/lib/platform/background-turns';
import type { HeldConversation, RunningTurnInfo } from '@/lib/turn-host/protocol';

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

/**
 * The conversations other panels currently hold.
 *
 * A conversation has one writer, so opening one somebody else has open would make
 * two slots checkpoint the same record and erase each other's messages. The panel
 * uses this to send the user to the panel that has it instead.
 */
export function useHeldConversations(): HeldConversation[] {
  return useSyncExternalStore(
    subscribeBackgroundTurns,
    getHeldConversations,
    getHeldConversations,
  );
}
