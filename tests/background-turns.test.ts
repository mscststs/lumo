/**
 * Which running conversations the history list may travel to, and which it must
 * adopt instead.
 *
 * Two regressions are pinned here:
 *
 * - a reply parked behind another chat in the same panel still had a live tab, so
 *   selecting it from a *different* tab jumped to that tab — landing on the
 *   conversation the user had switched to there, not on the reply they asked for;
 * - a reply whose panel had been **closed** (`tab + isolated`: the tab exists, the
 *   panel does not) looked exactly like the first case on `parked` alone, so the
 *   jump stranded the user on a tab that had nothing to show. `attached` is the
 *   fact that separates them — what the user expects there is the reply adopted
 *   into the panel they are looking at.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  getBackgroundTurns,
  getHeldConversations,
  heldElsewhere,
  setBackgroundTurns,
  owningTabToFocus,
  subscribeBackgroundTurns,
} from '@/lib/platform/background-turns';
import type { RunningTurnInfo } from '@/lib/turn-host/protocol';

function running(overrides: Partial<RunningTurnInfo> = {}): RunningTurnInfo {
  return {
    conversationId: 'conv',
    scope: { windowId: 1, tabId: 11 },
    slot: 0,
    startedAt: 0,
    attached: true,
    visible: false,
    parked: false,
    ...overrides,
  };
}

describe('owningTabToFocus', () => {
  it('travels to the tab of a turn that is merely not in front', () => {
    expect(owningTabToFocus(running(), 22)).toBe(11);
  });

  it('travels to a turn that is on screen in another window', () => {
    expect(owningTabToFocus(running({ visible: true }), 22)).toBe(11);
  });

  it('never travels to a parked turn: that tab shows another chat now', () => {
    expect(owningTabToFocus(running({ parked: true }), 22)).toBeNull();
    expect(owningTabToFocus(running({ parked: true, visible: true }), 22)).toBeNull();
    // Parking takes the binding out of reach, so a parked turn is never attached.
    expect(owningTabToFocus(running({ parked: true, attached: false }), 22)).toBeNull();
  });

  it('never travels to a tab whose panel is gone: nothing would render the reply', () => {
    // The `tab + isolated` case: the user closed that tab's side panel, Chrome
    // cleared its entry, and the turn kept running in the offscreen host.
    expect(owningTabToFocus(running({ attached: false }), 22)).toBeNull();
    // Reachability is not about being on screen — a hidden panel is still a panel.
    expect(owningTabToFocus(running({ attached: false, visible: false }), 22)).toBeNull();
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

    // `attached` is its own dimension: a hidden panel going away changes nothing
    // about `visible` or `parked`, and the jump policy turns on it — so the list
    // must announce it even though the other two fields are back where they were.
    setBackgroundTurns([running()]);
    expect(seen).toHaveBeenCalledTimes(3);
    const before = getBackgroundTurns()[0]!;
    setBackgroundTurns([running({ attached: false })]);
    const after = getBackgroundTurns()[0]!;
    expect(seen).toHaveBeenCalledTimes(4);
    expect(after.attached).toBe(false);
    expect({ visible: after.visible, parked: after.parked }).toEqual({
      visible: before.visible,
      parked: before.parked,
    });

    setBackgroundTurns([]);
    expect(getBackgroundTurns()).toHaveLength(0);
    stop();

    // Unsubscribed: further changes do not reach this listener.
    setBackgroundTurns([running()]);
    expect(seen).toHaveBeenCalledTimes(5);
    setBackgroundTurns([]);
  });
});

describe('held conversations', () => {
  it('reports the holder of a conversation held by another slot', () => {
    const held = [
      { conversationId: 'x', scope: { windowId: 1, tabId: 11 }, slot: 0 },
      { conversationId: 'y', scope: { windowId: 1, tabId: 11 }, slot: 1 },
    ];
    const own = { scope: { windowId: 1, tabId: 11 }, slot: 0 };

    // Held by a sibling panel in the same window: opening it here would be a second
    // writer, so the user is sent to that panel instead.
    expect(heldElsewhere(held, 'y', own)).toEqual(held[1]);
    // Held by this very panel: that is just the chat it has open.
    expect(heldElsewhere(held, 'x', own)).toBeNull();
    // Not held at all.
    expect(heldElsewhere(held, 'z', own)).toBeNull();
    // Another window counts too — the pointer is per slot, not per window.
    expect(
      heldElsewhere(
        [{ conversationId: 'z', scope: { windowId: 2, tabId: null }, slot: 0 }],
        'z',
        own,
      ),
    ).not.toBeNull();
  });

  it('keeps the held list beside the running one, and notifies on either change', () => {
    const seen = vi.fn();
    const stop = subscribeBackgroundTurns(seen);
    setBackgroundTurns([], []);
    expect(getHeldConversations()).toEqual([]);

    const heldEntry = { conversationId: 'x', scope: { windowId: 1, tabId: 11 }, slot: 0 };
    setBackgroundTurns([], [heldEntry]);
    expect(getHeldConversations()).toEqual([heldEntry]);

    // Same payload again is not a change.
    const before = getHeldConversations();
    setBackgroundTurns([], [heldEntry]);
    expect(getHeldConversations()).toBe(before);
    setBackgroundTurns([], []);
    stop();
  });
});
