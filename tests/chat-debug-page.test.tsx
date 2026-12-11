// @vitest-environment jsdom
/**
 * The chat debug view: which panel it inspects, how it labels them, and what it
 * does when the sidebar layout changes underneath it.
 *
 * The three failures pinned here share one cause — resolving a target from the
 * layout instead of from identity:
 *
 * 1. **Opening.** Slots are sparse: a reorder can leave the only open panel in
 *    slot 1, and closing slot 0 leaves a layout with no slot 0 at all. Reading
 *    the unsuffixed pointer therefore found nothing, and the page claimed there
 *    was no active conversation with no way to say otherwise.
 * 2. **Labels.** Left/Middle/Right come from a panel's *position*, never its
 *    storage slot. The two used to coincide; once panels could be reordered,
 *    slot-derived labels named the wrong side (and the buttons were sorted
 *    "primary first", inverting the control relative to the sidebar).
 * 3. **Live changes.** Reordering moves no storage, so a view that re-resolved
 *    its target on every layout change swapped itself onto another panel's chat
 *    — visibly, as a flash through the loading state onto someone else's
 *    conversation, or onto the empty state when the panel dragged rightmost had
 *    no chat yet.
 *
 * These were three files: one per failure, each rebuilding the same storage
 * double, conversation database and pointer stub.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import type { Conversation } from '@/types';

const LABELS: Record<string, string> = {
  'options.chatDebug.panelLeft': 'Left',
  'options.chatDebug.panelMiddle': 'Middle',
  'options.chatDebug.panelRight': 'Right',
  'options.chatDebug.panelSelect': 'Panel',
};

vi.mock('react-i18next', async () => (await import('./helpers/mocks')).i18nMock({ labels: LABELS }));

/** The visible layout the side panel has published. */
let visibleOrder: number[] = [0];

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getSplitViewVisible: async () => ({ order: visibleOrder }),
  },
}));

vi.mock('@/entrypoints/options/components/SettingsHeader', () => ({
  SettingsHeader: () => null,
}));

/** Conversations keyed by id, as the database would hold them. */
const database: Record<string, Conversation> = {};

vi.mock('@/lib/conversation/store', () => ({
  getConversation: async (id: string) => database[id] ?? null,
}));

type StorageListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string,
) => void;

/** Panel conversation pointers, as they sit in `chrome.storage.local`. */
let pointers: Record<string, string> = {};
/** Every pointer key read, so a needless re-read — i.e. a flash — is visible. */
let pointerReads: string[] = [];
let listeners: StorageListener[] = [];

/** Publishes a layout the way the side panel does, and lets React settle. */
async function publishLayout(order: number[]) {
  visibleOrder = order;
  await act(async () => {
    for (const listener of [...listeners]) {
      listener({ splitViewVisible: { newValue: { order } } }, 'local');
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

beforeEach(() => {
  visibleOrder = [0];
  pointers = {};
  pointerReads = [];
  listeners = [];
  for (const key of Object.keys(database)) delete database[key];
  const globals = globalThis as unknown as { chrome: unknown };
  globals.chrome = {
    storage: {
      local: {
        get: async (key: string) => {
          pointerReads.push(key);
          return key in pointers ? { [key]: pointers[key] } : {};
        },
        set: async () => {},
      },
      onChanged: {
        addListener: (listener: StorageListener) => {
          listeners.push(listener);
        },
        removeListener: (listener: StorageListener) => {
          listeners = listeners.filter((candidate) => candidate !== listener);
        },
      },
    },
  };
});

afterEach(cleanup);

async function renderDebugPage() {
  const { ChatDebugPage } = await import('@/entrypoints/options/ChatDebug');
  const utils = render(<ChatDebugPage />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  return utils;
}

function conversation(id: string, title: string): Conversation {
  return {
    id,
    title,
    messages: [],
    modelId: 'm',
    providerId: 'p',
    createdAt: 1,
    updatedAt: 1,
  };
}

/** Two panels: slot 1 on the left, slot 0 rightmost, each with its own chat. */
function twoPanels() {
  visibleOrder = [1, 0];
  pointers.currentConversationId = 'c0';
  pointers.currentConversationId_1 = 'c1';
  database.c0 = conversation('c0', 'Zero chat');
  database.c1 = conversation('c1', 'One chat');
}

/** The switcher button labels, in the order they are laid out on screen. */
function switcherLabels(container: HTMLElement): string[] {
  return [...container.querySelectorAll('button')]
    .map((button) => button.textContent?.trim() ?? '')
    .filter((label) => ['Left', 'Middle', 'Right'].includes(label));
}

/** Maps each label to the slot its button selects, via DOM order. */
function labelToSlot(container: HTMLElement, order: number[]): Record<string, number> {
  const labels = switcherLabels(container);
  const out: Record<string, number> = {};
  labels.forEach((label, index) => {
    out[label] = order[index]!;
  });
  return out;
}

describe('initial panel selection', () => {
  it('reads the unsuffixed key for a single panel in slot 0', async () => {
    visibleOrder = [0];
    pointers.currentConversationId = 'c0';
    database.c0 = conversation('c0', 'Slot zero chat');

    const { container } = await renderDebugPage();

    expect(container.textContent).toContain('Slot zero chat');
  });

  it('finds the conversation when a reorder left the only panel in slot 1', async () => {
    // Split (order [1,0]), drag slot 0 left (order [0,1]), close it. Slot 0's
    // pointer goes with the panel, so `currentConversationId` finds nothing.
    visibleOrder = [1];
    pointers.currentConversationId_1 = 'c1';
    database.c1 = conversation('c1', 'Survivor chat');

    const { container } = await renderDebugPage();

    expect(container.textContent).toContain('Survivor chat');
    expect(container.textContent).not.toContain('options.chatDebug.noConversation');
  });

  it('defaults to the primary panel, which is the rightmost slot', async () => {
    visibleOrder = [0, 1];
    pointers.currentConversationId = 'left';
    pointers.currentConversationId_1 = 'right';
    database.left = conversation('left', 'Left chat');
    database.right = conversation('right', 'Right chat');

    const { container } = await renderDebugPage();

    expect(container.textContent).toContain('Right chat');
    expect(container.textContent).not.toContain('Left chat');
  });

  it('still reports an empty state for a panel with no conversation', async () => {
    // The fix must not paper over the genuine case by borrowing a neighbour's
    // chat: a fresh panel really has nothing to show.
    visibleOrder = [2];

    const { container } = await renderDebugPage();

    expect(container.textContent).toContain('options.chatDebug.noConversation');
  });
});

describe('switcher layout and labels', () => {
  it('lays the buttons out left to right, matching the sidebar', async () => {
    // Default order [2,1,0]: slot 2 leftmost, slot 0 rightmost. The button
    // labelled "Right" must come last, not first.
    visibleOrder = [2, 1, 0];
    const { container } = await renderDebugPage();

    expect(switcherLabels(container)).toEqual(['Left', 'Middle', 'Right']);
  });

  it('lays out two panels left to right', async () => {
    visibleOrder = [1, 0];
    const { container } = await renderDebugPage();

    expect(switcherLabels(container)).toEqual(['Left', 'Right']);
  });

  it('hides the switcher when only one panel is open', async () => {
    visibleOrder = [0];
    const { container } = await renderDebugPage();

    expect(switcherLabels(container)).toEqual([]);
  });

  it('names slot 0 the right panel in the default layout', async () => {
    visibleOrder = [2, 1, 0];
    const { container } = await renderDebugPage();

    expect(labelToSlot(container, visibleOrder)).toEqual({ Left: 2, Middle: 1, Right: 0 });
  });

  it('names the reordered rightmost slot the right panel', async () => {
    // With slot-derived labels, slot 0 would still be called "Right" while
    // sitting on the left.
    visibleOrder = [0, 2, 1];
    const { container } = await renderDebugPage();

    expect(labelToSlot(container, visibleOrder)).toEqual({ Left: 0, Middle: 2, Right: 1 });
    expect(switcherLabels(container)).toEqual(['Left', 'Middle', 'Right']);
  });

  it('names a reordered two-panel layout by position', async () => {
    visibleOrder = [0, 1];
    const { container } = await renderDebugPage();

    expect(labelToSlot(container, visibleOrder)).toEqual({ Left: 0, Right: 1 });
  });
});

describe('switching panels by hand', () => {
  it('follows the user pick instead of the primary panel', async () => {
    visibleOrder = [2, 1];
    pointers.currentConversationId_2 = 'c2';
    pointers.currentConversationId_1 = 'c1';
    database.c2 = conversation('c2', 'Left chat');
    database.c1 = conversation('c1', 'Right chat');

    const { container } = await renderDebugPage();
    expect(container.textContent).toContain('Right chat');

    const leftButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Left',
    )!;
    await act(async () => {
      leftButton.click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(container.textContent).toContain('Left chat');
  });
});

describe('a live reorder', () => {
  it('keeps the view on the panel it was showing', async () => {
    twoPanels();
    const { container } = await renderDebugPage();
    expect(container.textContent).toContain('Zero chat');

    // The drag makes slot 1 rightmost. Slot 0 is now on the left, but it is
    // still the panel this view attached itself to.
    await publishLayout([0, 1]);

    expect(container.textContent).toContain('Zero chat');
    expect(container.textContent).not.toContain('One chat');
  });

  it('does not re-read the conversation, so the view cannot flash', async () => {
    twoPanels();
    await renderDebugPage();
    pointerReads = [];

    await publishLayout([0, 1]);

    expect(pointerReads).toEqual([]);
  });

  it('relabels the tracked panel by where it now sits', async () => {
    twoPanels();
    const { container } = await renderDebugPage();
    const selectedLabel = () =>
      [...container.querySelectorAll('button')]
        .find((button) => !button.className.includes('border-input'))
        ?.textContent?.trim();
    expect(selectedLabel()).toBe('Right');

    await publishLayout([0, 1]);

    expect(selectedLabel()).toBe('Left');
  });

  it('survives a reorder that moves the hand-picked panel', async () => {
    twoPanels();
    const { container } = await renderDebugPage();

    const leftButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Left',
    )!;
    await act(async () => {
      leftButton.click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(container.textContent).toContain('One chat');

    // Slot 1 — the pick — is dragged rightmost. It is the same panel either way.
    await publishLayout([0, 1]);

    expect(container.textContent).toContain('One chat');
    expect(container.textContent).not.toContain('Zero chat');
  });

  it('hands the view to the new primary panel when a panel leaves', async () => {
    twoPanels();
    const { container } = await renderDebugPage();
    expect(container.textContent).toContain('Zero chat');

    // Slot 0 is closed, which releases its pointer as well.
    delete pointers.currentConversationId;
    await publishLayout([1]);

    expect(container.textContent).toContain('One chat');
  });

  it('does not go back to a closed panel when its slot is reused', async () => {
    // Slots are handed out lowest-free-first, so a later split reopens slot 0 on
    // an unrelated chat. Holding on to the tracked slot would pull the view onto
    // it behind the user's back.
    twoPanels();
    const { container } = await renderDebugPage();

    delete pointers.currentConversationId;
    await publishLayout([1]);
    expect(container.textContent).toContain('One chat');

    pointers.currentConversationId = 'fresh';
    database.fresh = conversation('fresh', 'Freshly split chat');
    await publishLayout([0, 1]);

    expect(container.textContent).toContain('One chat');
    expect(container.textContent).not.toContain('Freshly split chat');
  });
});
