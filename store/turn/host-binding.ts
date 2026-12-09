/**
 * One panel slot's record in the turn host.
 *
 * Extracted from `host.ts` because the slot table, the parking policy and the
 * collector all speak about it, and the file had grown past the point where the
 * shape of a slot could be read in one place.
 *
 * The record is deliberately a plain mutable object: a slot's ports close over it
 * (`SlotPorts` publishes into `binding.pending` and the port), which is why a change
 * of conversation for one panel creates a *new* binding at the same key instead of
 * swapping the slot inside the old one (see `host.parkConversation`).
 */

import type { PanelScope } from '@/lib/platform/panel-scope';
import type { SlotSnapshot } from '@/lib/turn-host/protocol';
import { TurnSlot, type SlotPorts } from '@/store/turn/slot';

export interface Binding {
  key: string;
  turnSlot: TurnSlot;
  scope: PanelScope | null;
  slot: number;
  closeBehavior: 'continue' | 'stop';
  port: chrome.runtime.Port | null;
  timer: ReturnType<typeof setTimeout> | null;
  pending: SlotSnapshot | null;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /**
   * No panel owns this slot any more: it was parked when the user moved to
   * another conversation, when its column was closed, or cleared out of the way
   * of an adopted slot.
   *
   * A parked slot keeps running (that is the point) but it no longer owns its
   * scope's conversation pointer — writing that would drag the panel back to the
   * conversation the user just left.
   */
  parked: boolean;
  /**
   * Parked *and* beyond recovery: the slot was displaced by another slot that had
   * just adopted its conversation (`host.selectBinding`), so nothing may adopt it
   * back — it is only alive to finish its turn.
   *
   * The flag, not the key suffix, is what says so: a slot parked by `+` or by a
   * closed column (`host.clearSlot` with `orphaned: false`) sits under the same
   * kind of un-attachable key and is exactly what adoption is for.
   */
  orphaned: boolean;
}

/** Whether this slot has work in flight that must not be interrupted. */
export function isBusy(slot: TurnSlot): boolean {
  const snapshot = slot.snapshot;
  return snapshot.isStreaming || snapshot.isCompacting;
}

/**
 * A binding with its own `TurnSlot`.
 *
 * `ports` is injected because the ports close over the binding object, which the
 * host builds here; a factory that reached for the host's private wiring would
 * invert the dependency.
 *
 * `startSeq` continues the snapshot numbering of the slot this one replaces: the
 * panel's view is re-keyed onto it, and the client compares sequences within a
 * slot id.
 */
export function createBinding(params: {
  key: string;
  scope: PanelScope | null;
  slot: number;
  closeBehavior: 'continue' | 'stop';
  ports: (binding: Binding) => SlotPorts;
  startSeq?: number;
  table: Map<string, Binding>;
}): Binding {
  const binding: Binding = {
    key: params.key,
    slot: params.slot,
    turnSlot: null as unknown as TurnSlot,
    scope: params.scope,
    closeBehavior: params.closeBehavior,
    port: null,
    timer: null,
    pending: null,
    disconnectTimer: null,
    idleTimer: null,
    parked: false,
    orphaned: false,
  };
  binding.turnSlot = new TurnSlot(params.ports(binding), params.startSeq ?? 0);
  params.table.set(params.key, binding);
  return binding;
}
