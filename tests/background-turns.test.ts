/**
 * Which running conversations the history list may travel to, and which it must
 * adopt instead.
 *
 * The regression this pins down: a reply parked behind another chat in the same
 * panel still had a live tab, so selecting it from a *different* tab jumped to
 * that tab — landing on the conversation the user had switched to there, not on
 * the reply they asked for.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  getBackgroundTurns,
  setBackgroundTurns,
  owningTabToFocus,
  subscribeBackgroundTurns,
} from '@/lib/platform/background-turns';
import type { RunningTurnInfo } from '@/lib/turn-host/protocol';

function running(overrides: Partial<RunningTurnInfo> = {}): RunningTurnInfo {
  return {
    conversationId: 'conv',
    scope: { windowId: 1, tabId: 11 },
    panelId: 0,
    startedAt: 0,
    attached: false,
    parked: false,
    ...overrides,
  };
}

describe('owningTabToFocus', () => {
  it('travels to the tab of a turn that is merely not in front', () => {
    expect(owningTabToFocus(running(), 22)).toBe(11);
  });

  it('travels to a turn that is visible in another window', () => {
    expect(owningTabToFocus(running({ attached: true }), 22)).toBe(11);
  });

  it('never travels to a parked turn: that tab shows another chat now', () => {
    expect(owningTabToFocus(running({ parked: true }), 22)).toBeNull();
    expect(owningTabToFocus(running({ parked: true, attached: true }), 22)).toBeNull();
  });

  it('stays put when the turn is already in this tab', () => {
    expect(owningTabToFocus(running({ scope: { windowId: 1, tabId: 11 } }), 11)).toBeNull();
  });

  it('stays put for a window-scoped turn, which has no tab to go to', () => {
    expect(owningTabToFocus(running({ scope: { windowId: 1, tabId: null } }), 11)).toBeNull();
  });

  it('does nothing for a conversation that is not running', () => {
    expect(owningTabToFocus(undefined, 11)).toBeNull();
  });
});

describe('background turns list', () => {
  it('replaces the list wholesale and only notifies on a real change', () => {
    const seen = vi.fn();
    const stop = subscribeBackgroundTurns(seen);

    setBackgroundTurns([running()]);
    const first = getBackgroundTurns();
    expect(first).toHaveLength(1);
    expect(seen).toHaveBeenCalledTimes(1);

    // Same content in a new array is not a change: every panel receives this
    // broadcast, and re-rendering on a duplicate would be pure waste.
    setBackgroundTurns([running()]);
    expect(getBackgroundTurns()).toBe(first);
    expect(seen).toHaveBeenCalledTimes(1);

    setBackgroundTurns([running({ parked: true })]);
    expect(getBackgroundTurns()[0]!.parked).toBe(true);
    expect(seen).toHaveBeenCalledTimes(2);

    setBackgroundTurns([]);
    expect(getBackgroundTurns()).toHaveLength(0);
    stop();

    // Unsubscribed: further changes do not reach this listener.
    setBackgroundTurns([running()]);
    expect(seen).toHaveBeenCalledTimes(3);
    setBackgroundTurns([]);
  });
});
