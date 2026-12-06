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
import { render, act, cleanup } from '@testing-library/react';
import { createRef } from 'react';
import { ChatPanel, type ChatPanelHandle } from '@/components/chat/ChatPanel';
import type { ComposerDraft } from '@/lib/conversation/composer-draft';
import type { ContextMenuPendingData } from '@/lib/prompt/context-menu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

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
}));

vi.mock('@/store/useChatStream', () => ({
  useChatStream: () => ({
    conversations: [],
    currentConversation: null,
    isHistoryOpen: false,
    setIsHistoryOpen: vi.fn(),
    isStreaming: false,
    isCompacting: false,
    compactionNotice: null,
    streamingMessage: null,
    chatError: null,
    isRetrying: false,
    retryAttempt: 0,
    liveUsage: null,
    liveMetrics: null,
    queuedInputs: [],
    handleSend: stream.handleSend,
    handleRetry: vi.fn(),
    handleCompact: vi.fn(),
    handleStop: vi.fn(() => []),
    handleDequeue: vi.fn(() => null),
    handleNewChat: vi.fn(() => []),
    handleSelectConversation: vi.fn(async () => []),
    handleDeleteConversation: vi.fn(),
    handleDeleteMessage: vi.fn(),
    handleRegenerateMessage: vi.fn(),
    handleSwitchVariant: vi.fn(),
    handleClearAllConversations: vi.fn(),
  }),
}));

vi.mock('@/store/useModelSelection', () => ({
  useModelSelection: () => ({
    currentModelValue: '',
    allModels: [],
    providers: [],
    isLoaded: true,
    getSelectedProvider: () => undefined,
    getSelectedModel: () => undefined,
    isVisionModel: () => false,
    canAcceptImages: () => false,
    handleModelChange: vi.fn(async () => {}),
    loadData: vi.fn(async () => {}),
    selectedProviderId: '',
    selectedModelId: '',
  }),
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
      panelIndex={1}
      showSettings={false}
      showSplitButton={false}
      showClose
      occupiedSessionIds={[]}
    />
  );
}

const QUICK_ACTION: ContextMenuPendingData = {
  actionId: 'summarize',
  type: 'page',
  pageContext: { tabId: 3, title: 'Example', url: 'https://example.com' },
  prompt: 'Summarize this page',
  autoSend: true,
  timestamp: 0,
};

afterEach(cleanup);

beforeEach(() => {
  draft.isReady = false;
  draft.stored = null;
  draft.hasDraft = false;
  draft.save = vi.fn();
  stream.handleSend = vi.fn();
});

describe('ChatPanel composer hydration', () => {
  it('withholds the composer until the stored draft has been read', () => {
    const handle = createRef<ChatPanelHandle>();
    const view = render(panel(handle));

    expect(view.container.querySelector('textarea')).toBeNull();
    expect(handle.current!.getRoutingState().hasContent).toBe(false);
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
    expect(handle.current!.getRoutingState().hasContent).toBe(true);
  });

  it('holds a quick action until the draft is back, then applies it once', async () => {
    const handle = createRef<ChatPanelHandle>();
    const view = render(panel(handle));

    act(() => handle.current!.applyQuickAction(QUICK_ACTION, 'prefill'));

    // Nothing to write into yet: the action is parked rather than dropped.
    expect(draft.save).not.toHaveBeenCalled();
    expect(view.container.querySelector('textarea')).toBeNull();

    draft.isReady = true;
    await act(async () => {
      view.rerender(panel(handle));
    });

    expect(view.container.querySelector('textarea')?.value).toBe('Summarize this page');
  });

  it('downgrades a send that would land on a restored draft', async () => {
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

    // The routing decision predates the restored draft; overwriting it is the
    // one thing that must not happen, so the prompt is prefilled instead.
    expect(stream.handleSend).not.toHaveBeenCalled();
    expect(view.container.querySelector('textarea')?.value).toBe(
      'my own draft\nSummarize this page',
    );
  });
});
