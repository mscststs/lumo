/**
 * Slot collection policy, tested without a host.
 *
 * The three rules that matter are the ones a user would notice if they broke: work
 * is never cancelled by a sweep, a settled parked slot is dropped rather than kept
 * forever, and the parked set has a bound. They used to be private methods of
 * `TurnHost`, which meant they could only be exercised through the port protocol.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IDLE_SLOT_TTL_MS,
  MAX_PARKED_SLOTS,
  cancelIdleSweep,
  dropSlot,
  reclaimSettledParked,
  scheduleIdleSweep,
} from '@/store/turn/host-gc';
import type { Binding } from '@/store/turn/host-binding';
import type { TurnSlot } from '@/store/turn/slot';

function fakeBinding(
  key: string,
  state: 'idle' | 'streaming',
  { parked = false, port = null as null } = {},
): Binding {
  const turnSlot = {
    snapshot: { isStreaming: state === 'streaming', isCompacting: false },
    dispose: vi.fn(),
  } as unknown as TurnSlot;
  return {
    key,
    slot: 0,
    turnSlot,
    scope: { windowId: 1, tabId: 11 },
    closeBehavior: 'continue',
    port,
    timer: null,
    pending: null,
    disconnectTimer: null,
    idleTimer: null,
    parked,
    orphaned: parked,
  };
}

describe('slot collection', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('never collects a slot that is still working', () => {
    const bindings = new Map<string, Binding>();
    const busy = fakeBinding('busy', 'streaming', { parked: true });
    bindings.set(busy.key, busy);
    const onChange = vi.fn();

    scheduleIdleSweep(bindings, busy, onChange);
    vi.advanceTimersByTime(IDLE_SLOT_TTL_MS + 1);

    // Re-armed, not dropped: a sweep must not cancel work the user did not cancel.
    expect(bindings.has('busy')).toBe(true);
    expect(busy.turnSlot.dispose).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    cancelIdleSweep(busy);
  });

  it('drops a settled slot after the idle window', () => {
    const bindings = new Map<string, Binding>();
    const idle = fakeBinding('idle', 'idle');
    bindings.set(idle.key, idle);
    const onChange = vi.fn();

    scheduleIdleSweep(bindings, idle, onChange);
    vi.advanceTimersByTime(IDLE_SLOT_TTL_MS + 1);

    expect(bindings.has('idle')).toBe(false);
    expect(idle.turnSlot.dispose).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('does not collect a slot that got a view back', () => {
    const bindings = new Map<string, Binding>();
    const idle = fakeBinding('idle', 'idle');
    bindings.set(idle.key, idle);

    scheduleIdleSweep(bindings, idle, vi.fn());
    idle.port = {} as chrome.runtime.Port;
    vi.advanceTimersByTime(IDLE_SLOT_TTL_MS + 1);

    expect(bindings.has('idle')).toBe(true);
  });

  it('bounds the parked set, and only by dropping settled ones', () => {
    const bindings = new Map<string, Binding>();
    for (let i = 0; i <= MAX_PARKED_SLOTS; i += 1) {
      const settled = fakeBinding(`settled${i}`, 'idle', { parked: true });
      bindings.set(settled.key, settled);
      const running = fakeBinding(`running${i}`, 'streaming', { parked: true });
      bindings.set(running.key, running);
    }
    const onChange = vi.fn();

    reclaimSettledParked(bindings, onChange);

    // Every settled slot goes; the running ones stay even though that leaves the
    // table above the bound — refusing to cancel work outranks the cap.
    for (let i = 0; i <= MAX_PARKED_SLOTS; i += 1) {
      expect(bindings.has(`settled${i}`)).toBe(false);
      expect(bindings.has(`running${i}`)).toBe(true);
    }
    expect(bindings.size).toBe(MAX_PARKED_SLOTS + 1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('leaves the table alone when nothing is over the bound', () => {
    const bindings = new Map<string, Binding>();
    const settled = fakeBinding('settled', 'idle', { parked: true });
    bindings.set(settled.key, settled);
    const onChange = vi.fn();

    reclaimSettledParked(bindings, onChange);
    expect(bindings.has('settled')).toBe(true);
    expect(onChange).not.toHaveBeenCalled();

    dropSlot(bindings, settled);
    expect(bindings.size).toBe(0);
  });
});
