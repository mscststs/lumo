/**
 * Every turn the turn host is running, as seen from the panel.
 *
 * A tab-scoped panel renders exactly one tab's slot, and Chrome gives a window
 * exactly one panel surface, so "your other tab is still working" has no place
 * in the DOM. The host publishes the list (it is the only context that owns
 * every slot) and this module is where each panel keeps the latest copy.
 *
 * Module-level rather than React state on purpose: every mounted panel's engine
 * receives the same broadcast, and a per-hook copy would make the conversation
 * list disagree with itself across split panels. The list is also replaced
 * wholesale on every update — it is a small, ordered snapshot, not a stream of
 * deltas, so there is nothing to merge.
 */

import type { RunningTurnInfo } from '@/lib/turn-host/protocol';

let running: RunningTurnInfo[] = [];
const listeners = new Set<() => void>();

/** Stable identity for the list, so subscribers do not re-render on a no-op. */
function signature(list: readonly RunningTurnInfo[]): string {
  return list
    .map(
      (item) =>
        `${item.conversationId}:${item.scope.windowId}.${item.scope.tabId ?? 'w'}:${item.panelId}:${item.attached}:${item.parked}`,
    )
    .join('|');
}

let currentSignature = '';

/** The newest list. Never `null`: an empty list means nothing is running. */
export function getBackgroundTurns(): RunningTurnInfo[] {
  return running;
}

/** Replace the list. Called by every turn-host client on `host-state`. */
export function setBackgroundTurns(next: RunningTurnInfo[]): void {
  const nextSignature = signature(next);
  if (nextSignature === currentSignature) return;
  currentSignature = nextSignature;
  running = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      console.error('[Lumo] Background turns listener failed:', error);
    }
  }
}

export function subscribeBackgroundTurns(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The tab selecting this running conversation should send the user to, if any.
 *
 * Only when that tab would actually *show* it. Two states look identical from the
 * outside — a running turn with no panel attached — but mean opposite things:
 *
 * - a slot whose tab is simply not in front still owns that tab's conversation
 *   pointer, so returning to the tab brings the reply back on screen: go there.
 * - a **parked** slot lost that ownership the moment the user switched to another
 *   chat in the same panel. Its tab is now showing that other chat, so going
 *   there would land on the wrong conversation: the reply has to be adopted into
 *   the panel the user is looking at instead.
 *
 * A visible turn (`attached`) is never parked, so the same test covers it.
 */
export function owningTabToFocus(
  running: RunningTurnInfo | undefined,
  currentTabId: number | null,
): number | null {
  if (!running || running.parked) return null;
  const tabId = running.scope.tabId;
  return tabId !== null && tabId !== currentTabId ? tabId : null;
}
