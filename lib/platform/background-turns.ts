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

import { sameScope, type PanelScope } from '@/lib/platform/panel-scope';
import type { HeldConversation, RunningTurnInfo } from '@/lib/turn-host/protocol';

let running: RunningTurnInfo[] = [];
/**
 * Conversations another panel currently holds.
 *
 * Kept beside the running list because it comes in the same payload and answers the
 * neighbouring question: not "what is still working" but "what is already open
 * somewhere, so opening it here would make two writers".
 */
let held: HeldConversation[] = [];
const listeners = new Set<() => void>();

/** Stable identity for the list, so subscribers do not re-render on a no-op. */
function signature(runs: readonly RunningTurnInfo[], holds: readonly HeldConversation[]): string {
  return (
    runs
      .map(
        (item) =>
          `${item.conversationId}:${item.scope.windowId}.${item.scope.tabId ?? 'w'}:${item.slot}:${item.attached}:${item.visible}:${item.parked}`,
      )
      .join('|') +
    '#' +
    holds
      .map((h) => `${h.conversationId}:${h.scope.windowId}.${h.scope.tabId ?? 'w'}:${h.slot}`)
      .join('|')
  );
}

let currentSignature = '';

/** The newest list. Never `null`: an empty list means nothing is running. */
export function getBackgroundTurns(): RunningTurnInfo[] {
  return running;
}

/** The conversations other panels hold right now (see {@link heldElsewhere}). */
export function getHeldConversations(): HeldConversation[] {
  return held;
}

/** Replace both lists. Called by every turn-host client on `host-state`. */
export function setBackgroundTurns(next: RunningTurnInfo[], heldNext: HeldConversation[] = []): void {
  const nextSignature = signature(next, heldNext);
  if (nextSignature === currentSignature) return;
  currentSignature = nextSignature;
  running = next;
  held = heldNext;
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
 * Only when that tab would actually *show* it. Three states look identical from the
 * outside — a running turn with nothing on screen — but mean different things:
 *
 * - a slot whose tab is simply not in front still owns that tab's conversation
 *   pointer **and** still has a panel view bound to it, so returning to the tab
 *   brings the reply back on screen: go there.
 * - a **parked** slot lost that ownership the moment the user switched to another
 *   chat in the same panel. Its tab is now showing that other chat, so going
 *   there would land on the wrong conversation: the reply has to be adopted into
 *   the panel the user is looking at instead.
 * - a detached **unparked** slot lost the panel itself: the tab still exists and
 *   still points at the conversation, but nothing would render it. That is the
 *   ordinary case in `tab + isolated` mode — closing a tab's panel destroys its
 *   document and Chrome clears that tab's entry, while the turn keeps running in
 *   the offscreen host (`lib/platform/panel-ownership.ts`). Going there lands on a
 *   tab with no panel at all, which is why `attached` is the test and "the tab
 *   exists" is not. Adoption (`host.attach` → `adoptable`) is what makes the turn
 *   continue in the panel that asked.
 *
 * A visible turn is never parked and therefore always attached, so one test covers
 * it.
 */
export function owningTabToFocus(
  running: RunningTurnInfo | undefined,
  currentTabId: number | null,
): number | null {
  if (!running || running.parked || !running.attached) return null;
  const tabId = running.scope.tabId;
  return tabId !== null && tabId !== currentTabId ? tabId : null;
}

/**
 * The holder of a conversation, when opening it here would mean a second writer.
 *
 * "Another panel" is any other slot, in this window or elsewhere: the pointer is
 * per slot, and two slots on one record overwrite each other. A match for the
 * panel's own slot is not a conflict — that is the conversation it has open.
 */
export function heldElsewhere(
  held: readonly HeldConversation[],
  conversationId: string,
  own: { scope: PanelScope | null; slot: number },
): HeldConversation | null {
  for (const entry of held) {
    if (entry.conversationId !== conversationId) continue;
    if (entry.slot === own.slot && sameScope(entry.scope, own.scope)) continue;
    return entry;
  }
  return null;
}
