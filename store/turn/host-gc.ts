/**
 * Collecting slots nobody is showing.
 *
 * Two different kinds of garbage, one module: a detached slot that has stopped
 * working (a tab the user left, a parked conversation that finished) and a parked
 * slot that is only running to finish its turn. Neither may ever be collected while
 * it is *working* — that would cancel work the user did not cancel — so every sweep
 * here re-arms instead.
 *
 * Extracted from `host.ts` so the policy is one file with its own constants, and so
 * the slot table's owner only has to supply "what to do when something is
 * collected".
 */

import { type Binding, isBusy } from './host-binding';

/**
 * How many parked conversations are kept at once.
 *
 * A parked slot is a conversation the user left while it was still working, and a
 * long session can accumulate them. Settled ones hold no work — their transcript is
 * durable and reopening loads it — so they are what gets dropped when the list
 * grows. A slot that is *still running* is never collected.
 */
export const MAX_PARKED_SLOTS = 6;

/**
 * How long a detached, idle slot is kept before it is dropped.
 *
 * A tab-scoped slot outlives the tab: its conversation is durable and its pointer is
 * in session storage, but the in-memory `TurnSlot` (a transcript copy plus its
 * queue) has no owner once the tab is gone. Long enough that "I switched away for a
 * while" still comes back to the live turn, short enough that a long browsing
 * session of dozens of tabs does not accumulate them.
 */
export const IDLE_SLOT_TTL_MS = 30 * 60 * 1000;

/** Forget a slot: no timers, no port, no memory. The conversation stays on disk. */
export function dropSlot(
  bindings: Map<string, Binding>,
  binding: Binding,
  note?: (line: string) => void,
): void {
  bindings.delete(binding.key);
  cancelIdleSweep(binding);
  if (binding.timer) {
    clearTimeout(binding.timer);
    binding.timer = null;
  }
  if (binding.disconnectTimer) {
    clearTimeout(binding.disconnectTimer);
    binding.disconnectTimer = null;
  }
  binding.turnSlot.dispose();
  note?.(`dropped ${binding.key}`);
}

/**
 * Drop a slot that nobody is showing and nothing is running.
 *
 * Rescheduled while the slot is still working. The conversation is already durable,
 * and its pointer lives in session storage, so dropping the in-memory copy loses
 * nothing the user can see.
 */
export function scheduleIdleSweep(
  bindings: Map<string, Binding>,
  binding: Binding,
  onChange: () => void,
  note?: (line: string) => void,
): void {
  if (binding.idleTimer) return;
  binding.idleTimer = setTimeout(() => {
    binding.idleTimer = null;
    if (binding.port || !bindings.has(binding.key)) return;
    if (isBusy(binding.turnSlot)) {
      scheduleIdleSweep(bindings, binding, onChange, note);
      return;
    }
    dropSlot(bindings, binding, note);
    onChange();
  }, IDLE_SLOT_TTL_MS);
}

export function cancelIdleSweep(binding: Binding): void {
  if (!binding.idleTimer) return;
  clearTimeout(binding.idleTimer);
  binding.idleTimer = null;
}

/** Bound the parked set by dropping the ones with nothing left to do. */
export function reclaimSettledParked(
  bindings: Map<string, Binding>,
  onChange: () => void,
  note?: (line: string) => void,
): void {
  const parked = [...bindings.values()].filter((binding) => binding.parked);
  let over = parked.length - MAX_PARKED_SLOTS;
  if (over <= 0) return;
  for (const binding of parked) {
    if (over <= 0) return;
    if (isBusy(binding.turnSlot)) continue;
    dropSlot(bindings, binding, note);
    over -= 1;
  }
  onChange();
}
