/**
 * @vitest-environment jsdom
 *
 * Choosing a history row retracts the list even when the click sends the user
 * somewhere else.
 *
 * The click has three endings: adopt the conversation here, travel to the tab
 * whose slot still owns it (`owningTabToFocus`), or travel to the panel holding
 * it (`heldElsewhere`). Only the first one closed the overlay, because the close
 * lived inside `handleSelectConversation` — the redirects returned before ever
 * reaching it. That was invisible while some remount cleaned up after them, but
 * a panel document is not re-keyed when the target tab lives in another window
 * (and in window scope it is never re-keyed at all), so the list was still open
 * when the user came back.
 *
 * The rule pinned here is therefore about the gesture, not the destination: a
 * chosen row closes the list, and the redirect it triggers is not a local open.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { ChatPanel } from '@/components/chat/ChatPanel';
import { setBackgroundTurns } from '@/lib/platform/background-turns';
import type { RunningTurnInfo } from '@/lib/turn-host/protocol';
import type { ConversationMeta } from '@/lib/conversation/store';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { dir: () => 'ltr', language: 'en' },
  }),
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

vi.mock('@/store/useComposerDraft', () => ({
  useComposerDraft: () => ({
    isReady: false,
    draft: null,
    hasDraft: () => false,
    save: vi.fn(),
    flush: vi.fn(),
    append: vi.fn(),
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

/** The panel is tab-scoped on tab 22; the running turn belongs to tab 11. */
vi.mock('@/lib/hooks/use-panel-scope', () => ({
  usePanelScope: () => ({ windowId: 1, tabId: 22 }),
}));

const focus = vi.hoisted(() => ({
  focusTab: vi.fn(async () => true),
  focusWindow: vi.fn(async () => true),
}));

vi.mock('@/lib/platform/focus-tab', () => ({
  focusTab: focus.focusTab,
  focusWindow: focus.focusWindow,
}));

const META: ConversationMeta = {
  id: 'conv-busy',
  title: 'Working elsewhere',
  createdAt: 0,
  updatedAt: 1,
  preview: 'in another tab',
  messageCount: 1,
  providerId: 'p',
  modelId: 'm',
};

/** The running turn as the host reports it, with its own tab's panel open. */
function runningTurn(overrides: Partial<RunningTurnInfo> = {}): RunningTurnInfo {
  return {
    conversationId: META.id,
    scope: { windowId: 1, tabId: 11 },
    slot: 0,
    startedAt: 0,
    attached: true,
    visible: false,
    parked: false,
    ...overrides,
  };
}

const stream = vi.hoisted(() => ({
  setIsHistoryOpen: vi.fn(),
  handleSelectConversation: vi.fn(async () => {}),
}));

vi.mock('@/store/useChatStream', async () =>
  (await import('./helpers/chat-panel')).chatStreamHookMock(() => ({
    conversations: [META],
    isHistoryOpen: true,
    setIsHistoryOpen: stream.setIsHistoryOpen,
    handleSelectConversation: stream.handleSelectConversation,
  })),
);

// The panel's chrome is irrelevant here; the history list is the subject.
vi.mock('@/components/chat/ChatHeader', () => ({ ChatHeader: () => null }));
vi.mock('@/components/chat/ChatMessageList', () => ({ ChatMessageList: () => null }));
vi.mock('@/components/chat/ConversationFiles', () => ({ ConversationFiles: () => null }));
vi.mock('@/components/chat/CompactionNotice', () => ({ CompactionNotice: () => null }));

function renderPanel() {
  return render(
    <ChatPanel
      slot={1}
      showSettings={false}
      showSplitButton={false}
      showClose
      occupiedSessionIds={[]}
    />,
  );
}

beforeEach(() => {
  // Reset, never replace: the mocked modules captured these references.
  focus.focusTab.mockClear();
  focus.focusTab.mockResolvedValue(true);
  focus.focusWindow.mockClear();
  focus.focusWindow.mockResolvedValue(true);
  stream.setIsHistoryOpen.mockClear();
  stream.handleSelectConversation.mockClear();
  setBackgroundTurns([runningTurn()], []);
});

afterEach(() => {
  cleanup();
  setBackgroundTurns([], []);
});

describe('history row selection', () => {
  it('closes the list when the click travels to the owning tab', async () => {
    const view = renderPanel();

    fireEvent.click(view.getByText('Working elsewhere'));

    expect(stream.setIsHistoryOpen).toHaveBeenCalledWith(false);
    // The redirect is what makes this test meaningful: the close must not have
    // come from the local open path.
    await vi.waitFor(() => expect(focus.focusTab).toHaveBeenCalledWith(11));
    expect(stream.handleSelectConversation).not.toHaveBeenCalled();
  });

  it('adopts the turn instead of travelling when its tab has no panel', async () => {
    // `tab + isolated`: the user opened the panel on tab 11, sent a message,
    // closed the panel (the turn kept running in the offscreen host), then came
    // here. The tab is still open and still points at the conversation, but
    // nothing would render it there — travelling would strand the user on a tab
    // with no panel, so the reply has to arrive in this one.
    setBackgroundTurns([runningTurn({ attached: false })], []);
    const view = renderPanel();

    fireEvent.click(view.getByText('Working elsewhere'));

    expect(stream.setIsHistoryOpen).toHaveBeenCalledWith(false);
    await vi.waitFor(() => expect(stream.handleSelectConversation).toHaveBeenCalledWith(META.id));
    expect(focus.focusTab).not.toHaveBeenCalled();
  });
});
