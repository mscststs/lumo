/**
 * @vitest-environment jsdom
 *
 * The rule that puts a tab-scoped panel's page into a brand-new chat.
 *
 * Only the decision is tested here — *when* a chip is seeded, and that a blank
 * chat is seeded once. What the chip looks like is `page-context.ts`'s contract;
 * what the composer does with a duplicate is `ChatInput`'s.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act, cleanup } from '@testing-library/react';
import { useTabAttachAutofill } from '@/lib/hooks/use-tab-attach-autofill';
import { pageContextTabId } from '@/lib/conversation/page-context';
import { tabScope, windowScope } from '@/lib/platform/panel-scope';
import type { PanelScope } from '@/lib/platform/panel-scope';

vi.mock('react-i18next', async () => (await import('./helpers/mocks')).i18nMock());

/** The stored setting, read by the hook on mount. */
const settings = vi.hoisted(() => ({ tabAttach: 'always' as string }));
vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getUISettings: async () => ({ attachTabToInput: settings.tabAttach }),
  },
}));

// The real one subscribes to `chrome.storage.onChanged`, which this suite has no
// reason to stand up: every case drives the hook through its props.
vi.mock('@/lib/platform/use-storage-watch', () => ({ useStorageWatch: () => {} }));

const TAB_ID = 34;
const tab = { id: TAB_ID, title: 'Docs', url: 'https://example.com/docs' };

/** `chrome.tabs.get` as the browser would answer it. */
const getTab = vi.fn(async (tabId: number) => (tabId === TAB_ID ? tab : Promise.reject(new Error('no such tab'))));

interface Props {
  scope: PanelScope | null;
  isNewChat: boolean;
  composerReady: boolean;
  newChatEpoch: number;
  composerHasDraft: boolean;
  blankChatConsumed: boolean;
  attach: (attachment: unknown) => void;
}

/** Flushes the settings read and the effects it schedules, without a sleep. */
const settle = () => act(async () => {});

function props(overrides: Partial<Props> = {}): Props {
  return {
    scope: tabScope(1, TAB_ID),
    isNewChat: true,
    composerReady: true,
    newChatEpoch: 0,
    composerHasDraft: false,
    blankChatConsumed: false,
    attach: () => {},
    ...overrides,
  };
}

beforeEach(() => {
  settings.tabAttach = 'always';
  getTab.mockClear();
  vi.stubGlobal('chrome', { tabs: { get: getTab } });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useTabAttachAutofill', () => {
  it('seeds a new chat with the page the panel follows', async () => {
    const attach = vi.fn();
    renderHook((p: Props) => useTabAttachAutofill(p), { initialProps: props({ attach }) });

    await waitFor(() => expect(attach).toHaveBeenCalledTimes(1));

    const attachment = attach.mock.calls[0]![0] as {
      kind: string;
      content: string;
      modelText?: string;
    };
    // The chip has to be actionable, not decorative: `tabId` is what the page
    // tools take, and the model only learns that from the model-facing text.
    expect(attachment.kind).toBe('page-context');
    expect(pageContextTabId(attachment as never)).toBe(TAB_ID);
    expect(attachment.content).toContain(tab.url);
    expect(attachment.modelText).toContain(`tabId ${TAB_ID}`);
  });

  it('leaves the composer empty when the setting is "never"', async () => {
    settings.tabAttach = 'never';
    const attach = vi.fn();
    const off = renderHook((p: Props) => useTabAttachAutofill(p), {
      initialProps: props({ attach }),
    });

    await settle();
    expect(attach).not.toHaveBeenCalled();
    off.unmount();

    // Same panel, same blank chat, the setting flipped: the only difference is
    // the mode, so this is the on/off pair for one behaviour.
    settings.tabAttach = 'always';
    renderHook((p: Props) => useTabAttachAutofill(p), { initialProps: props({ attach }) });
    await waitFor(() => expect(getTab).toHaveBeenCalledTimes(1));
  });

  it('does nothing in window scope, and starts attaching once the panel follows a tab', async () => {
    const attach = vi.fn();
    const { rerender } = renderHook((p: Props) => useTabAttachAutofill(p), {
      initialProps: props({ scope: windowScope(1), attach }),
    });

    await settle();
    expect(attach).not.toHaveBeenCalled();

    // The tab a window-scoped panel attaches to would be a guess, so the same
    // settings must stay inert until the scope actually names a tab.
    rerender(props({ scope: tabScope(1, TAB_ID), newChatEpoch: 1, attach }));
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
  });

  it('waits for the composer instead of writing into a panel that has none', async () => {
    const attach = vi.fn();
    const { rerender } = renderHook((p: Props) => useTabAttachAutofill(p), {
      initialProps: props({ composerReady: false, attach }),
    });

    await settle();
    expect(attach).not.toHaveBeenCalled();

    rerender(props({ composerReady: true, attach }));
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
  });

  it('seeds one blank chat once, and the next new chat again', async () => {
    const attach = vi.fn();
    const { rerender } = renderHook((p: Props) => useTabAttachAutofill(p), {
      initialProps: props({ attach }),
    });
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(1));

    // Re-renders of the same blank chat must not resurrect a chip the user
    // deleted — that is the whole reason the epoch exists.
    rerender(props({ attach }));
    await settle();
    expect(attach).toHaveBeenCalledTimes(1);

    // `+` / `/new`: a genuinely new blank chat earns a new seed.
    rerender(props({ newChatEpoch: 1, attach }));
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(2));
  });

  it('leaves a restored draft alone, and seeds once it is gone', async () => {
    const attach = vi.fn();
    const { rerender } = renderHook((p: Props) => useTabAttachAutofill(p), {
      initialProps: props({ composerHasDraft: true, attach }),
    });

    // The draft is the user's; it may even encode deleting this very chip, so the
    // seed must not re-add it behind their back.
    await settle();
    expect(attach).not.toHaveBeenCalled();

    rerender(props({ composerHasDraft: false, attach }));
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
  });

  it('leaves a chat a right-click action already sent into alone', async () => {
    const attach = vi.fn();
    const { rerender } = renderHook((p: Props) => useTabAttachAutofill(p), {
      initialProps: props({ blankChatConsumed: true, attach }),
    });

    // The action carried the page identity and emptied the composer; a seed here
    // would put a chip into a chat that is no longer blank.
    await settle();
    expect(attach).not.toHaveBeenCalled();

    // `+` starts a new chat, which earns its own seed.
    rerender(props({ blankChatConsumed: false, newChatEpoch: 1, attach }));
    await waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
  });

  it('stays quiet when the tab cannot be read, and does not retry the same chat', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const attach = vi.fn();
    const { rerender } = renderHook((p: Props) => useTabAttachAutofill(p), {
      initialProps: props({ scope: tabScope(1, 999), attach }),
    });

    await settle();
    expect(attach).not.toHaveBeenCalled();
    expect(getTab).toHaveBeenCalledTimes(1);

    rerender(props({ scope: tabScope(1, 999), attach }));
    await settle();
    expect(getTab).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
