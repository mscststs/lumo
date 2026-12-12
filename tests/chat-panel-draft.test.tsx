/**
 * @vitest-environment jsdom
 *
 * The panel's side of draft persistence.
 *
 * Two rules are pinned here, and both are only observable at the panel level:
 *
 * 1. The composer does not exist until the stored draft has been read, so the
 *    restored text is initial state rather than an update that could overwrite
 *    something typed (or prefilled by a quick action) in between.
 * 2. A quick action waits for the same signal, and a "send" decision made
 *    before the composer existed is re-validated — landing on a draft is the
 *    one outcome `lib/quick-action-routing.ts` exists to prevent.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import { ChatPanel, type ChatPanelHandle } from '@/components/chat/ChatPanel';
import type { ComposerDraft } from '@/lib/conversation/composer-draft';
import type { ContextMenuPendingData } from '@/lib/prompt/context-menu';
import type { TextAttachment } from '@/types';

vi.mock('react-i18next', async () => (await import('./helpers/mocks')).i18nMock());

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getUISettings: async () => ({ pasteThreshold: 500, sendKey: 'enter' }),
    getMentionSettings: async () => ({ enabled: false, tabsEnabled: false, filesEnabled: false }),
  },
}));

vi.mock('@/store/useCommands', () => ({
  useEnabledCommands: () => [],
  useCommandSettings: () => ({
    settings: { enabled: false, applyTiming: 'send', userCommands: [], disabledBuiltins: [] },
    isLoaded: true,
    setSettings: async () => {},
  }),
}));

vi.mock('@/lib/platform/use-storage-watch', () => ({
  useStorageWatch: () => {},
}));

const draft = vi.hoisted(() => ({
  isReady: false as boolean,
  stored: null as ComposerDraft | null,
  hasDraft: false as boolean,
  save: vi.fn(),
}));

vi.mock('@/store/useComposerDraft', () => ({
  useComposerDraft: () => ({
    isReady: draft.isReady,
    draft: draft.stored,
    hasDraft: () => draft.hasDraft,
    save: draft.save,
    flush: vi.fn(),
    append: vi.fn(),
  }),
}));

const stream = vi.hoisted(() => ({
  handleSend: vi.fn(),
  /** Whether the panel reports itself as executing. */
  isStreaming: false,
  isCompacting: false,
}));

// The getter form, not the object form: `beforeEach` replaces the spy, and an
// object captured at mock time would keep the hook calling the very first one —
// which makes every assertion about it vacuous.
vi.mock('@/store/useChatStream', async () =>
  (await import('./helpers/chat-panel')).chatStreamHookMock(() => ({
    handleSend: stream.handleSend,
    isStreaming: stream.isStreaming,
    isCompacting: stream.isCompacting,
  })),
);

/**
 * Whether the panel reports a usable model.
 *
 * A quick action parks instead of sending when nothing is selected, and running a
 * parked action needs one — so both sides of that rule are driven from here.
 */
const model = vi.hoisted(() => ({ selected: false }));
const PROVIDER = { id: 'p1', name: 'P', apiKey: 'k', baseUrl: 'https://x', models: [] };
const MODEL = { id: 'm1', modelId: 'm1', displayName: 'M1' };

vi.mock('@/store/useModelSelection', () => ({
  useModelSelection: () => ({
    currentModelValue: '',
    allModels: [],
    providers: [],
    isLoaded: true,
    getSelectedProvider: () => (model.selected ? PROVIDER : undefined),
    getSelectedModel: () => (model.selected ? MODEL : undefined),
    isVisionModel: () => false,
    canAcceptImages: () => false,
    handleModelChange: vi.fn(async () => {}),
    loadData: vi.fn(async () => {}),
    selectedProviderId: '',
    selectedModelId: '',
  }),
}));

/**
 * The tab-attach seam, captured rather than executed.
 *
 * The real hook needs a tab-scoped panel and a `chrome.tabs` probe; what this
 * suite is about is what the panel does with the chip once it arrives — the chip
 * is handed over here, on demand, so the case reads as the one behaviour it is.
 */
const tabAttach = vi.hoisted(() => ({ attach: null as null | ((a: TextAttachment) => void) }));
vi.mock('@/lib/hooks/use-tab-attach-autofill', () => ({
  useTabAttachAutofill: (options: {
    attach: (attachment: TextAttachment) => void;
    composerHasDraft: boolean;
    blankChatConsumed: boolean;
  }) => {
    tabAttach.attach = options.attach;
  },
}));

vi.mock('@/components/chat/ChatHeader', () => ({ ChatHeader: () => null }));
vi.mock('@/components/chat/ChatMessageList', () => ({ ChatMessageList: () => null }));
vi.mock('@/components/chat/ConversationFiles', () => ({ ConversationFiles: () => null }));
vi.mock('@/components/chat/ConversationHistory', () => ({ ConversationHistory: () => null }));
vi.mock('@/components/chat/CompactionNotice', () => ({ CompactionNotice: () => null }));

function panel(handle: React.RefObject<ChatPanelHandle | null>) {
  return (
    <ChatPanel
      ref={handle}
      slot={1}
      showSettings={false}
      showSplitButton={false}
      showClose
      occupiedSessionIds={[]}
    />
  );
}

/**
 * The prompt the panel resolves for the action.
 *
 * `i18nMock` echoes keys, so what the panel writes into the composer is the
 * action's prompt path — a reminder that the worker no longer sends copy.
 */
const SUMMARIZE_PROMPT = 'sidebar.quickActionPrompt.summarizePage';

const QUICK_ACTION: ContextMenuPendingData = {
  actionId: 'lumo-page-summarize',
  type: 'page',
  pageContext: { tabId: 3, title: 'Example', url: 'https://example.com' },
  autoSend: true,
  timestamp: 0,
};

afterEach(cleanup);

beforeEach(() => {
  tabAttach.attach = null;
  model.selected = false;
  draft.isReady = false;
  draft.stored = null;
  draft.hasDraft = false;
  draft.save = vi.fn();
  stream.handleSend = vi.fn();
  stream.isStreaming = false;
  stream.isCompacting = false;
});

describe('ChatPanel composer hydration', () => {
  it('withholds the composer until the stored draft has been read', () => {
    const handle = createRef<ChatPanelHandle>();
    const view = render(panel(handle));

    expect(view.container.querySelector('textarea')).toBeNull();
    expect(handle.current!.getRoutingState().hasUserContent).toBe(false);
  });

  it('mounts the composer with the restored draft as its initial state', () => {
    draft.isReady = true;
    draft.hasDraft = true;
    draft.stored = {
      id: '7:1',
      text: 'unfinished question',
      images: [],
      textAttachments: [],
      updatedAt: 1,
    };

    const handle = createRef<ChatPanelHandle>();
    const view = render(panel(handle));

    const textarea = view.container.querySelector('textarea');
    expect(textarea?.value).toBe('unfinished question');
    expect(handle.current!.getRoutingState().hasUserContent).toBe(true);
  });

  it('holds a quick action until the panel is ready, then runs it once', async () => {
    model.selected = true;
    const handle = createRef<ChatPanelHandle>();
    const view = render(panel(handle));

    act(() => handle.current!.applyQuickAction(QUICK_ACTION, 'send'));

    // Nothing can be applied before the panel knows its inputs: deferred, never
    // dropped.
    expect(stream.handleSend).not.toHaveBeenCalled();
    expect(view.container.querySelector('textarea')).toBeNull();

    draft.isReady = true;
    await act(async () => {
      view.rerender(panel(handle));
    });

    // Then it runs once — and the composer, mounted empty, stays empty because a
    // send carries its own prompt.
    expect(stream.handleSend).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('textarea')?.value).toBe('');
  });

  it('sends over a restored draft and empties the composer with it', async () => {
    model.selected = true;
    draft.isReady = true;
    draft.hasDraft = true;
    draft.stored = {
      id: '7:1',
      text: 'my own draft',
      images: [],
      textAttachments: [],
      updatedAt: 1,
    };

    const handle = createRef<ChatPanelHandle>();
    const view = render(panel(handle));

    await act(async () => {
      handle.current!.applyQuickAction(QUICK_ACTION, 'send');
    });

    // The click outranks the draft (`草稿 < 右键拉起`) and takes the composer with
    // it: the prompt is the whole turn, and leaving the draft behind would attach
    // it to the user's next message as though it were still pending.
    expect(stream.handleSend).toHaveBeenCalledTimes(1);
    expect(stream.handleSend.mock.calls[0]![0]).toBe(SUMMARIZE_PROMPT);
    expect(view.container.querySelector('textarea')?.value).toBe('');
    expect(draft.save).toHaveBeenLastCalledWith({
      text: '',
      images: [],
      textAttachments: [],
    });
  });

  it('takes the seeded page chip with it when it sends', async () => {
    model.selected = true;
    draft.isReady = true;

    const handle = createRef<ChatPanelHandle>();
    const view = render(panel(handle));

    // The chip a tab-scoped panel puts on its own blank chat is what the action is
    // about, not a draft a send would destroy — and once sent it is a second copy
    // of the identity the action already carried.
    act(() => {
      tabAttach.attach!({
        id: 'seeded-1',
        kind: 'page-context',
        mediaType: 'text/plain',
        content: 'tabId: 3',
        preview: 'Page',
      });
    });
    view.getByText('Page');
    expect(handle.current!.getRoutingState().hasUserContent).toBe(false);

    await act(async () => {
      handle.current!.applyQuickAction(QUICK_ACTION, 'send');
    });

    expect(stream.handleSend).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(view.queryByText('Page')).toBeNull());
    expect(handle.current!.getRoutingState().hasUserContent).toBe(false);
  });

  it('writes the click into the input when the panel is executing', async () => {
    model.selected = true;
    stream.isStreaming = true;
    draft.isReady = true;

    const handle = createRef<ChatPanelHandle>();
    const view = render(panel(handle));

    // Routing said send, but the panel started a turn before the delivery landed
    // (an image fetch is enough time). `正在执行中` means the click waits in the
    // input, and nothing is sent.
    await act(async () => {
      handle.current!.applyQuickAction(QUICK_ACTION, 'send');
    });

    expect(stream.handleSend).not.toHaveBeenCalled();
    expect(view.container.querySelector('textarea')?.value).toBe(SUMMARIZE_PROMPT);
  });

  it('falls back to the input rather than dropping a click nothing can send', async () => {
    // No model selected: `onSend` refuses. The click must still produce something
    // visible — the panel's own empty state explains what is missing.
    draft.isReady = true;

    const handle = createRef<ChatPanelHandle>();
    const view = render(panel(handle));

    await act(async () => {
      handle.current!.applyQuickAction(QUICK_ACTION, 'send');
    });

    expect(stream.handleSend).not.toHaveBeenCalled();
    expect(view.container.querySelector('textarea')?.value).toBe(SUMMARIZE_PROMPT);
  });
});
