// @vitest-environment jsdom
/**
 * A panel's identity is its slot; its place on screen is the order. These pin the
 * operations where the two diverge — closing, splitting, and a width too narrow to
 * show everything — because each failure mode is silent: the layout looks right and
 * the conversation breaks.
 *
 * 1. No panel remounts and no panel's `slot` changes. A remount runs
 *    `useChatStream`'s teardown (aborting the request, discarding the draft), and a
 *    changing slot re-reads the conversation out from under a stream.
 * 2. A width-driven collapse is not a close: the slot keeps its place in the order,
 *    its conversation pointer and its storage, so widening restores the same
 *    panel. A real close touches only the closed slot's storage.
 * 3. The split button goes to the leftmost panel and to nobody else.
 * 4. No panel claims a conversation a visible sibling already holds.
 *
 * Reordering runs through the same machinery and is pinned in
 * `panel-reorder-drag.test.tsx`; the order and paint-rank arithmetic is unit-tested
 * in `panel-order.test.ts`. Neither is restated here through the DOM.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup, waitFor } from '@testing-library/react';
import { forwardRef, useEffect, useImperativeHandle } from 'react';
import type { ChatPanelHandle } from '@/components/chat/ChatPanel';

/** Mount/unmount log per slot, to prove nothing remounts. */
const mounts: number[] = [];
const unmounts: number[] = [];
/** Slots whose handle was asked to give up its host slot (X). */
const closeRequests: number[] = [];
/** The props each slot was last rendered with. */
const lastProps = new Map<number, Record<string, unknown>>();
/** Every `slot` a given panel element was rendered with, in order. */
const slotHistory = new Map<number, number[]>();

vi.mock('@/components/chat/ChatPanel', () => ({
  ChatPanel: forwardRef<ChatPanelHandle, Record<string, unknown>>(function StubPanel(props, ref) {
    const slot = props.slot as number;
    lastProps.set(slot, { ...props });
    const seen = slotHistory.get(slot) ?? [];
    if (seen[seen.length - 1] !== slot) seen.push(slot);
    slotHistory.set(slot, seen);

    useEffect(() => {
      mounts.push(slot);
      return () => { unmounts.push(slot); };
      // Intentionally keyed on nothing: this must fire exactly once per mount, so
      // a re-render with new props does not look like a remount.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useImperativeHandle(ref, () => ({
      addImages: vi.fn(),
      addTextAttachment: vi.fn(),
      focus: vi.fn(),
      getCurrentSessionId: () => null,
          // X: the layout hands the host slot id back *before* the panel unmounts, so
      // the id can be reused without inheriting this turn. The turn itself keeps
      // running (`park`), which is why nothing here is expected to remount.
      closePanel: () => { closeRequests.push(slot); },
      getRoutingState: () => ({ isBusy: false, hasUserContent: false }),
      applyQuickAction: vi.fn(),
    }));

    return <div data-testid={`panel-${slot}`} data-slot={slot} />;
  }),
}));

let storedOrder: number[] = [0];
const setLayout = vi.fn(async (layout: { order: number[] }) => {
  storedOrder = layout.order;
});

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getUISettings: async () => ({
      language: 'en',
      theme: 'light',
      maxSplitPanels: 3,
      sendKey: 'enter',
    }),
    getSplitViewLayout: async () => ({ order: storedOrder }),
    setSplitViewLayout: (layout: { order: number[] }) => setLayout(layout),
    setSplitViewVisible: async () => {},
  },
}));

vi.mock('@/lib/platform/use-storage-watch', () => ({ useStorageWatch: () => {} }));
vi.mock('@/store/useContextMenuPending', () => ({ useContextMenuPending: () => {} }));

const releasePanelSlot = vi.fn(async (_area: unknown, _slot: number) => {});
const openPanelSlot = vi.fn(async (_area: unknown, _slot: number) => {});
vi.mock('@/lib/platform/panel-storage', () => ({
  releasePanelSlot: (area: unknown, slot: number) => releasePanelSlot(area, slot),
  openPanelSlot: (area: unknown, slot: number) => openPanelSlot(area, slot),
  // Scope-keyed layout helpers: the component reads/writes through these, and the
  // storage module keeps owning the "which key" rule (see panel-storage.ts).
  readScopeOrder: async (_scope: unknown, windowDefault: readonly number[]) => [
    ...windowDefault,
  ],
  // The order still lands in the same place these tests assert on; the "which key
  // per scope" rule is covered directly in tests/panel-scope.test.ts.
  writeScopeOrder: async (_scope: unknown, order: number[]) => setLayout({ order }),
  writeVisibleLayout: vi.fn(async () => {}),
}));

/** jsdom has no layout, so SplitView would measure 0 and cap itself at one panel. */
function stubContainerWidth(width: number) {
  class WidthObserver {
    constructor(private cb: ResizeObserverCallback) {}
    observe(target: Element) {
      this.cb(
        [{ target, contentRect: { width } } as unknown as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      );
    }
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = WidthObserver as unknown as typeof ResizeObserver;
}

/**
 * A resizable container stub, for the tests that need the width to change *after*
 * mount — a collapse only misbehaves while the outgoing panel is still animating,
 * which cannot be observed on a container that was always narrow.
 */
function stubResizableContainer(initialWidth: number) {
  let emit: ((width: number) => void) | null = null;
  class WidthObserver {
    constructor(private cb: ResizeObserverCallback) {}
    observe(target: Element) {
      emit = (width: number) => {
        this.cb(
          [{ target, contentRect: { width } } as unknown as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      };
      emit(initialWidth);
    }
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = WidthObserver as unknown as typeof ResizeObserver;
  return { resize: (width: number) => emit?.(width) };
}

beforeEach(() => {
  mounts.length = 0;
  unmounts.length = 0;
  lastProps.clear();
  slotHistory.clear();
  setLayout.mockClear();
  releasePanelSlot.mockClear();
  closeRequests.length = 0;
  openPanelSlot.mockClear();
  storedOrder = [2, 1, 0];
  stubContainerWidth(1400); // wide enough for three panels
  const g = globalThis as unknown as { chrome: unknown };
  g.chrome = {
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      session: { get: async () => ({}), remove: async () => {} },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    runtime: { openOptionsPage: vi.fn() },
  };
});

afterEach(() => {
  // Without this, each test leaves its SplitView mounted and the next one's
  // queries match panels from both — which reads as a stray extra panel.
  cleanup();
});

/**
 * Waits for a closed panel to actually leave the DOM.
 *
 * A closed panel stays mounted until its AnimatePresence exit animation
 * finishes, and motion drives that from `requestAnimationFrame`, which jsdom
 * services on its own schedule — a fixed sleep is either flaky or needlessly
 * slow. Polling for the outcome is both.
 */
async function waitForUnmount(slot: number, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (unmounts.includes(slot)) return;
    await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  }
  throw new Error(
    `panel in slot ${slot} never unmounted (unmounts so far: [${unmounts.join(', ')}])`,
  );
}

async function settle(ms = 60) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

async function renderSplitView() {
  const { SplitView } = await import('@/components/chat/SplitView');
  const utils = render(<SplitView />);
  await settle();
  return utils;
}

/**
 * The slots in the left-to-right sequence the browser would actually paint them.
 *
 * Asserting on raw `order` values is not enough: they are only meaningful
 * relative to each other, and when two wrappers share a value flexbox falls back
 * to DOM order — which is pinned to ascending slot here, so a tie silently paints
 * panels by slot id rather than by position. That tie *was* the bug, and a test
 * reading only the raw `order` values cannot see it.
 */
function paintOrder(container: HTMLElement): number[] {
  return [...container.querySelectorAll('[data-panel-column]')]
    .map((el, domIndex) => ({
      slot: Number(el.getAttribute('data-panel-column')),
      order: Number((el as HTMLElement).style.order),
      domIndex,
    }))
    .sort((a, b) => a.order - b.order || a.domIndex - b.domIndex)
    .map((entry) => entry.slot);
}

describe('the split button', () => {
  it('goes to the leftmost panel, which is where a split puts the new one', async () => {
    storedOrder = [1, 0]; // only two of three allowed panels are open
    await renderSplitView();

    expect(lastProps.get(1)).toMatchObject({ showSplitButton: true });
    expect(lastProps.get(0)).toMatchObject({ showSplitButton: false });
  });

  it('is withheld while the width cannot show the panel it would open', async () => {
    // The user allows three panels, but only two columns fit — so a split would
    // create a panel nobody can see, and the button would look dead. It is hidden
    // instead of being offered and ignored.
    storedOrder = [1, 0];
    stubContainerWidth(800);
    await renderSplitView();

    expect(lastProps.get(1)).toMatchObject({ showSplitButton: false });
  });
});

describe('closing a panel leaves its siblings alone', () => {
  it('removes only the closed slot and leaves its siblings on their own slots', async () => {
    // The regression that motivated slot/position separation: closing the middle
    // panel used to shift slot 2's storage into slot 1 and force a remount, which
    // aborted that panel's stream.
    await renderSplitView();
    mounts.length = 0;

    const close = lastProps.get(1)?.onClose as () => void;
    await act(async () => { close(); });
    await settle();
    await waitForUnmount(1);

    // Only the closed panel goes away.
    expect(unmounts).toEqual([1]);
    // ...and it handed its host slot id back before unmounting, rather than having
    // its turn stopped after the fact.
    expect(closeRequests).toEqual([1]);
    expect(mounts).toEqual([]);
    // Survivors keep their slots, so their storage keys still resolve.
    expect(slotHistory.get(0)).toEqual([0]);
    expect(slotHistory.get(2)).toEqual([2]);
    // Only the closed slot's storage is touched.
    expect(releasePanelSlot).toHaveBeenCalledTimes(1);
    expect(releasePanelSlot.mock.calls[0]?.[1]).toBe(1);
    // ...and the order the user keeps is persisted without it.
    expect(setLayout).toHaveBeenCalledWith({ order: [2, 0] });
  });

  it('refuses to close the last remaining panel', async () => {
    storedOrder = [0];
    await renderSplitView();

    // The only panel is rightmost, so it is not offered a close button at all.
    expect(lastProps.get(0)).toMatchObject({ showClose: false });

    const close = lastProps.get(0)?.onClose as () => void;
    await act(async () => { close(); });
    await settle();

    // Refused before the handle is touched: no unmount, no host slot given up, no
    // storage released.
    expect(unmounts).toEqual([]);
    expect(closeRequests).toEqual([]);
    expect(releasePanelSlot).not.toHaveBeenCalled();
  });
});

describe('splitting', () => {
  it('opens the lowest free slot on the left without disturbing the others', async () => {
    storedOrder = [0];
    await renderSplitView();
    mounts.length = 0;

    const split = lastProps.get(0)?.onSplit as () => void;
    await act(async () => { split(); });
    await settle();

    expect(setLayout).toHaveBeenCalledWith({ order: [1, 0] });
    // The existing panel neither remounts nor changes slot.
    expect(unmounts).toEqual([]);
    expect(slotHistory.get(0)).toEqual([0]);
    // The new slot is blanked, and only the new slot.
    expect(openPanelSlot).toHaveBeenCalledTimes(1);
    expect(openPanelSlot.mock.calls[0]?.[1]).toBe(1);
  });
});

describe('width-driven collapse takes panels off screen', () => {
  /*
   * A panel that does not fit is unmounted, but its slot is *not* given up: the
   * unmount is a detached view, so the turn keeps running in the host and the
   * panel re-attaches to the same slot — mid-stream — when the width returns
   * (`tests/turn-host.test.ts` pins that half; these only pin the layout).
   *
   * What must survive is therefore both halves of the panel's identity: the slot
   * keeps its place in the order *and* its conversation pointer, and no close is
   * implied, so a widening restores the same conversation instead of a blank one.
   */

  it('unmounts the panels that no longer fit without closing them', async () => {
    storedOrder = [2, 0, 1];
    // Only wide enough for two columns.
    stubContainerWidth(800);
    const { container } = await renderSplitView();

    // Panels are dropped from the left, so slot 2 is the one that goes — it is
    // never mounted at all (the resize case below is the one with a running panel
    // to take off screen).
    expect(paintOrder(container)).toEqual([0, 1]);
    // Never mounted at all, which is what `lastProps` records.
    expect(lastProps.has(2)).toBe(false);
    // It is not a close: no conversation is released, no host slot is given up and
    // the order is untouched, which is what lets the panel come back on the same
    // conversation and keep its turn.
    expect(releasePanelSlot).not.toHaveBeenCalled();
    expect(closeRequests).not.toContain(2);
    expect(setLayout).not.toHaveBeenCalled();
  });
});

describe('resizing across the column threshold', () => {
  /*
   * Resizing is the one gesture that can take a panel off screen without the user
   * touching that panel. It is a pure layout change: the column unmounts (which
   * detaches its view and leaves its turn running), no slot is given up, and
   * widening restores the arrangement the user asked for with every panel on the
   * conversation it had.
   */

  it('takes the leftmost panel off screen without giving up its slot', async () => {
    storedOrder = [2, 1, 0];
    const container = stubResizableContainer(1400);
    const { container: dom } = await renderSplitView();
    expect(paintOrder(dom)).toEqual([2, 1, 0]);

    mounts.length = 0;
    await act(async () => { container.resize(800); });
    await waitForUnmount(2);

    // Slot 2 leaves the screen, so it is unmounted. That is a detached view, not a
    // close: the layout does not ask for its host slot (`closeRequests` stays
    // empty), and `useChatStream`'s teardown detaches whichever engine is running.
    expect(unmounts).toEqual([2]);
    expect(closeRequests).not.toContain(2);
    // The survivors neither move nor renumber, and nothing remounts.
    expect(mounts).toEqual([]);
    expect(paintOrder(dom)).toEqual([1, 0]);
    // Still not a close: the conversation pointer is kept for when it fits again.
    expect(releasePanelSlot).not.toHaveBeenCalled();
  });

  it('restores the original arrangement when the width comes back', async () => {
    storedOrder = [2, 1, 0];
    const container = stubResizableContainer(1400);
    const { container: dom } = await renderSplitView();

    await act(async () => { container.resize(800); });
    await waitForUnmount(2);
    expect(paintOrder(dom)).toEqual([1, 0]);

    await act(async () => { container.resize(1400); });
    await waitFor(() => { expect(paintOrder(dom)).toEqual([2, 1, 0]); });
  });
});

describe('session claims', () => {
  it('reports each panel the conversations its visible siblings hold', async () => {
    await renderSplitView();

    const notify = lastProps.get(0)?.onSessionChange as (s: number, id: string | null) => void;
    await act(async () => {
      notify(0, 'conv-a');
      await new Promise((r) => setTimeout(r, 20));
    });

    // Every other visible panel learns the claim; the owner does not see its own.
    expect(lastProps.get(1)?.occupiedSessionIds).toEqual(['conv-a']);
    expect(lastProps.get(2)?.occupiedSessionIds).toEqual(['conv-a']);
    expect(lastProps.get(0)?.occupiedSessionIds).toEqual([]);
  });

  it('drops a closed panel claim so another panel may take the conversation', async () => {
    await renderSplitView();

    const notify = lastProps.get(1)?.onSessionChange as (s: number, id: string | null) => void;
    await act(async () => {
      notify(1, 'conv-b');
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(lastProps.get(0)?.occupiedSessionIds).toEqual(['conv-b']);

    const close = lastProps.get(1)?.onClose as () => void;
    await act(async () => { close(); });
    await settle();

    expect(lastProps.get(0)?.occupiedSessionIds).toEqual([]);
  });
});
