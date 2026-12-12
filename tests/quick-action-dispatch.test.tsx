// @vitest-environment jsdom
/**
 * SplitView must hand every quick action to some panel.
 *
 * The routing decision is already covered as a pure function in
 * `quick-action-routing.test.ts`; what is tested here is the wiring around it,
 * where two cold-open hazards live:
 *
 * 1. The layout is still its initial single panel on the frame the action
 *    dispatches, because it is read asynchronously from storage. Routing must not
 *    use the rendered count to decide which panels exist, or panels 1–2 become
 *    invisible and a busy panel 0 wins by default.
 * 2. An action must never be silently dropped — that is what made the menu look
 *    broken when the panel had been closed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import type { ChatPanelHandle } from '@/components/chat/ChatPanel';
import type { ContextMenuPendingData } from '@/lib/prompt/context-menu';
import { contextMenuPendingKey } from '@/lib/prompt/context-menu';
import { tabScope, windowScope, type PanelScope } from '@/lib/platform/panel-scope';
import { WindowIdContext } from '@/lib/platform/window-id';
import { setPanelScope } from '@/lib/platform/panel-scope-store';
import { RELEASE_TIMEOUT_MS } from '@/store/useContextMenuPending';

/** Per-panel state the stubbed panels report to routing. */
const panelState = new Map<number, { isBusy: boolean; hasUserContent: boolean }>();
/** Which panel received the action, and how. */
const applied: { slot: number; delivery: string }[] = [];

vi.mock('@/components/chat/ChatPanel', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    ChatPanel: forwardRef<ChatPanelHandle, { slot: number }>(function StubPanel(
      { slot },
      ref,
    ) {
      useImperativeHandle(ref, () => ({
        addImages: vi.fn(),
        addTextAttachment: vi.fn(),
        focus: vi.fn(),
        getCurrentSessionId: () => null,
          closePanel: () => {},
        getRoutingState: () =>
          panelState.get(slot) ?? { isBusy: false, hasUserContent: false },
        applyQuickAction: (_pending, delivery) => {
          applied.push({ slot: slot, delivery });
        },
      }));
      return null;
    }),
  };
});

/** The panel layout SplitView will read back from storage. */
let savedPanelCount = 1;

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getUISettings: async () => ({
      language: 'en',
      theme: 'light',
      maxSplitPanels: 3,
      sendKey: 'enter',
    }),
    // Deliberately slow, so the action dispatches before the layout has been
    // restored — hazard 1 above.
    getSplitViewLayout: async () => {
      await new Promise((r) => setTimeout(r, 30));
      return { order: Array.from({ length: savedPanelCount }, (_, i) => savedPanelCount - 1 - i) };
    },
    setSplitViewLayout: async () => {},
    setSplitViewVisible: async () => {},
  },
}));

vi.mock('@/lib/platform/use-storage-watch', () => ({ useStorageWatch: () => {} }));
vi.mock('@/lib/platform/panel-storage', () => ({
  releasePanelSlot: vi.fn(),
  openPanelSlot: vi.fn(),
  readScopeOrder: async (_scope: unknown, windowDefault: readonly number[]) => [...windowDefault],
  writeScopeOrder: vi.fn(),
  writeVisibleLayout: vi.fn(),
}));

/**
 * Rebuilt per test: `useContextMenuPending` discards payloads older than its
 * 30s TTL, so a hardcoded timestamp would be treated as an abandoned click and
 * never delivered.
 */
function freshPending(tabId = 5): ContextMenuPendingData {
  return {
    actionId: 'lumo-page-translate',
    type: 'page',
    pageContext: { tabId, title: 'T', url: 'u' },
    autoSend: true,
    timestamp: Date.now(),
  };
}

/**
 * What the worker has written, addressed by panel — the shape of the real
 * `chrome.storage.session`, where each action lives under its own scope key.
 */
const pendingByKey = new Map<string, ContextMenuPendingData>();

/**
 * Seeds the payload a click in `scope`'s panel would have written.
 *
 * The payload's own tab defaults to the scope's: the worker derives both from the
 * same click, so a mismatch is the stale case (tested separately).
 */
function writePending(
  scope: PanelScope,
  payload: ContextMenuPendingData = freshPending(scope.tabId ?? 5),
) {
  pendingByKey.set(contextMenuPendingKey(scope), payload);
}

/**
 * Makes `ResizeObserver` report a fixed container width.
 *
 * jsdom has no layout, so SplitView measures 0 and caps itself at one panel.
 * Tests that need a sibling panel to mount have to supply a width past the
 * split thresholds.
 */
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

/** Storage-change listeners the panel registered, so a test can fire a click. */
const changeListeners: ((
  changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
  area: string,
) => void)[] = [];

beforeEach(() => {
  applied.length = 0;
  panelState.clear();
  pendingByKey.clear();
  changeListeners.length = 0;
  // The document under test resolves to window scope of window 1 (see the
  // `WindowIdContext` provider), which is the shipped default.
  writePending(windowScope(1));
  // A real side panel always has a width. Default to a narrow one (single
  // panel); tests needing a sibling widen it.
  stubContainerWidth(400);
  const g = globalThis as unknown as { chrome: unknown };
  g.chrome = {
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
      },
      // Mirrors real session storage: an absent key reads as `{}`, and the panel
      // removes the payload it consumed, so a second read finds nothing. A stub
      // that kept handing out a fresh payload would mask a double-delivery bug.
      session: {
        get: async (key: string) =>
          pendingByKey.has(key) ? { [key]: pendingByKey.get(key) } : {},
        remove: async (key: string) => {
          pendingByKey.delete(key);
        },
      },
      onChanged: {
        addListener: (listener: (typeof changeListeners)[number]) => {
          changeListeners.push(listener);
        },
        removeListener: (listener: (typeof changeListeners)[number]) => {
          const index = changeListeners.indexOf(listener);
          if (index >= 0) changeListeners.splice(index, 1);
        },
      },
    },
    runtime: { openOptionsPage: vi.fn() },
  };
});

// Each tab-owned document publishes its own scope (Chrome keeps hidden ones alive).
afterEach(() => {
  setPanelScope(null);
  cleanup();
});

/** Mounts the chat tree; the caller decides how its async reads settle. */
async function mountSplitView() {
  const { SplitView } = await import('@/components/chat/SplitView');
  // The side panel document always has its window by the time the chat tree
  // mounts (`entrypoints/sidepanel/App.tsx`), and the pending key is derived from
  // it — a test without a window id would be testing an unreachable state.
  render(
    <WindowIdContext.Provider value={1}>
      <SplitView />
    </WindowIdContext.Provider>,
  );
}

async function renderSplitView() {
  await mountSplitView();
  // Let the mount-time session read, the slower panel-count read, and the
  // readiness gate that releases the held action all settle.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 120));
  });
}

describe('SplitView quick action dispatch', () => {
  it.each([5, 9])('reads only the action addressed to tab %i', async (tab) => {
    // One click in tab 5 and another in tab 9 before either panel looked: with a
    // single global key the second write erased the first, and whichever document
    // reacted first claimed it. Each action now has its own address.
    const other = tab === 5 ? 9 : 5;
    writePending(tabScope(1, 5));
    writePending(tabScope(1, 9));
    setPanelScope(tabScope(1, tab));

    savedPanelCount = 1;
    await renderSplitView();

    expect(applied).toEqual([{ slot: 0, delivery: 'send' }]);
    // Its own payload is consumed; the other tab's is neither taken nor cleared.
    expect(pendingByKey.has(contextMenuPendingKey(tabScope(1, tab)))).toBe(false);
    expect(pendingByKey.has(contextMenuPendingKey(tabScope(1, other)))).toBe(true);
  });

  it('discards an action whose own tab is not the one it is filed under', async () => {
    // Tab ids are unique only within a session, so an unconsumed action can
    // outlive its tab and a later tab can inherit the id. The payload names the
    // tab it came from; when that disagrees with the address it is unusable, and
    // it must not fire in the tab that inherited the id.
    writePending(tabScope(1, 5), freshPending(9));
    setPanelScope(tabScope(1, 5));

    savedPanelCount = 1;
    await renderSplitView();

    expect(applied).toEqual([]);
    expect(pendingByKey.has(contextMenuPendingKey(tabScope(1, 5)))).toBe(false);
  });

  it('never applies an action addressed to another tab', async () => {
    writePending(tabScope(1, 9));
    setPanelScope(tabScope(1, 5));

    savedPanelCount = 1;
    await renderSplitView();

    // Before the action carried an address, whichever document reacted first
    // claimed it — a click on one tab landed in another tab's conversation.
    expect(applied).toEqual([]);
    expect(pendingByKey.has(contextMenuPendingKey(tabScope(1, 9)))).toBe(true);
  });

  it('delivers a cold-open action to panel 0 when it is the only panel', async () => {
    savedPanelCount = 1;
    await renderSplitView();
    expect(applied).toEqual([{ slot: 0, delivery: 'send' }]);
  });

  it('never drops the action, even when the only panel is executing', async () => {
    savedPanelCount = 1;
    panelState.set(0, { isBusy: true, hasUserContent: true });
    await renderSplitView();
    // `正在执行中` means the click waits in the input — and it must actually land
    // there, so the action never disappears.
    expect(applied).toEqual([{ slot: 0, delivery: 'prefill' }]);
  });

  it('routes to an idle sibling instead of a busy panel 0', async () => {
    // Regression for hazard 1: routing must enumerate the panels that actually
    // exist. If it trusted the rendered count — still 1 when the action
    // dispatches — panel 1 would be invisible and this would land on the busy
    // panel 0 as a prefill instead of sending on panel 1.
    savedPanelCount = 2;
    // jsdom reports a 0-wide container, which would cap the layout at one panel.
    // Report a width past the 2-panel threshold so panel 1 really mounts.
    stubContainerWidth(1200);
    panelState.set(0, { isBusy: true, hasUserContent: false });
    panelState.set(1, { isBusy: false, hasUserContent: false });
    await renderSplitView();
    expect(applied).toEqual([{ slot: 1, delivery: 'send' }]);
  });

  it('applies the action exactly once', async () => {
    // The mount-time read and the storage-change listener both feed the same
    // consumer; deduplication must keep that to a single delivery.
    savedPanelCount = 1;
    await renderSplitView();
    expect(applied).toHaveLength(1);
  });

  it('delivers the click even when the layout never settles', async () => {
    // The readiness gate exists so routing sees the restored split layout. It must
    // not be able to swallow a click: when the panel never reports a width (a
    // panel opened before it is on screen, a measurement that never arrives), the
    // action is released on a deadline instead of waiting for a state that never
    // comes — the "right-click did nothing" report.
    savedPanelCount = 1;
    stubContainerWidth(0);
    // Fake timers rather than a two-second sleep: this case is *about* a deadline,
    // and waiting for it in real time is the slowest thing in the suite.
    vi.useFakeTimers();
    try {
      await mountSplitView();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(applied).toEqual([]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(RELEASE_TIMEOUT_MS + 50);
      });
      expect(applied).toEqual([{ slot: 0, delivery: 'send' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies two clicks that share a timestamp', async () => {
    // Deduplication compares payloads, not a clock. A monotonic `timestamp > last`
    // guard treated the second click of a quick double right-click as a repeat of
    // the first — the "sometimes the menu does nothing" report.
    savedPanelCount = 1;
    await renderSplitView();
    expect(applied).toHaveLength(1);

    const scope = windowScope(1);
    const key = contextMenuPendingKey(scope);
    const timestamp = Date.now();
    for (const actionId of ['lumo-page-translate', 'lumo-page-summarize']) {
      const payload = { ...freshPending(5), actionId, timestamp };
      pendingByKey.set(key, payload);
      for (const listener of changeListeners) listener({ [key]: { newValue: payload } }, 'session');
    }

    expect(applied).toHaveLength(3);
  });
});
