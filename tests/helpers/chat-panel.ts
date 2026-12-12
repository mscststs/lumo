import { vi } from 'vitest';

/**
 * The doubles every turn-stream test needs.
 *
 * Eight files drive the real `useChatStream` hook with only `chatStream` faked,
 * and each of them re-declared the same four things around it: the two `@/lib/ai`
 * exports nothing in these tests touches, `buildTurnSystemPrompt`, a `storage`
 * with the same three getters, and an in-memory `chrome.storage.local`. What the
 * *stream* does stays in the test file — that is the scenario, not boilerplate.
 *
 * `vi.mock` factories are hoisted, so they reach these through a dynamic import:
 *
 * ```ts
 * vi.mock('@/lib/ai', async () =>
 *   (await import('./helpers/chat-panel')).aiModuleMock(chatStream, { generateCompactionSummary }),
 * );
 * ```
 */

/** The `@/lib/ai` module, with `chatStream` supplied by the test. */
export function aiModuleMock(
  chatStream: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    // OCR is unavailable in every one of these tests; image handling has its own
    // suite. `resumeFingerprint` only has to be stable.
    isOcrAvailable: async () => false,
    resumeFingerprint: () => 'fp',
    chatStream,
    ...extra,
  };
}

/** No system prompt: these tests are about the transcript, not prompt assembly. */
export const turnPromptModuleMock = { buildTurnSystemPrompt: async () => undefined };

/** Settings an idle install has: no step cap, no compaction unless overridden. */
export const idleUISettings = {
  maxSteps: 0,
  compaction: { enabled: false, reserve: { unit: 'tokens', value: 16_384 }, keepRecentTokens: 20_000 },
};

/**
 * The `@/lib/platform/storage` module.
 *
 * `getUISettings` is a function so a test can hand back a live object whose
 * fields it mutates between turns (close-panel behaviour, busy-send).
 */
export function storageModule(
  overrides: {
    uiSettings?: Record<string, unknown> | (() => Record<string, unknown>);
    [key: string]: unknown;
  } = {},
): Record<string, unknown> {
  const { uiSettings = idleUISettings, ...rest } = overrides;
  return {
    storage: {
      getSystemPrompt: async () => ({ enabled: false, prompt: '' }),
      getUISettings: async () => ({
        ...idleUISettings,
        ...(typeof uiSettings === 'function' ? uiSettings() : uiSettings),
      }),
      bumpConversationsRevision: async () => {},
      ...rest,
    },
  };
}

/**
 * An in-memory `chrome.storage.local` that survives across reads.
 *
 * The real `get(key)` resolves `{ [key]: value }` for a missing key — i.e. the
 * key is present with an `undefined` value, not absent — and these tests depend
 * on that shape when they assert on a persisted record. `onChanged` is a no-op:
 * a suite that needs the event stream uses `installChrome()` instead.
 */
export function installChatChrome(): {
  local: Record<string, unknown>;
  session: Record<string, unknown>;
} {
  // The two areas are separate stores on purpose: a session key that leaked into
  // a local read would make a test pass for the wrong reason.
  const areas = { local: {} as Record<string, unknown>, session: {} as Record<string, unknown> };
  const area = (store: Record<string, unknown>) => ({
    get: async (key: string) => ({ [key]: store[key] }),
    set: async (values: Record<string, unknown>) => {
      Object.assign(store, values);
    },
    remove: async (key: string) => {
      delete store[key];
    },
  });
  vi.stubGlobal('chrome', {
    storage: {
      local: area(areas.local),
      session: area(areas.session),
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  });
  return areas;
}

/** Let pending macrotasks (the port round-trip, the runner's tick) settle. */
export const flush = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

/** The fields of `useChatStream` that exist so the panel can render. */
export interface ChatStreamStub {
  conversations: unknown[];
  currentConversation: unknown;
  isHistoryOpen: boolean;
  setIsHistoryOpen: () => void;
  isStreaming: boolean;
  isCompacting: boolean;
  compactionNotice: unknown;
  streamingMessage: unknown;
  chatError: unknown;
  isRetrying: boolean;
  retryAttempt: number;
  liveUsage: unknown;
  liveMetrics: unknown;
  queuedInputs: unknown[];
  appendedMessages: unknown[];
  streamConversationId: string | null;
  /** The conversation pointer has finished restoring (not "a chat is open"). */
  isConversationReady: boolean;
  handleSend: (...args: unknown[]) => unknown;
  handleRetry: () => void;
  handleCompact: () => void;
  handleStop: () => unknown[];
  handleDequeue: () => unknown;
  handleNewChat: () => unknown[];
  handleSelectConversation: (...args: unknown[]) => Promise<unknown>;
  handleDeleteConversation: () => void;
  handleDeleteMessage: () => void;
  handleRegenerateMessage: () => void;
  handleSwitchVariant: () => void;
  handleClearAllConversations: () => void;
  handleClosePanel: () => Promise<unknown[]>;
}

/**
 * `@/store/useChatStream` for the panel tests that stub the hook wholesale.
 *
 * Every one of those files listed all ~26 fields, so adding a field to the hook
 * broke a dozen unrelated tests. Defaults are inert; a test passes the spies it
 * asserts on.
 */
export function chatStreamHookMock(
  /** A function when a field has to stay live across renders (a getter). */
  overrides: Partial<ChatStreamStub> | (() => Partial<ChatStreamStub>) = {},
): { useChatStream: () => ChatStreamStub } {
  const stub: ChatStreamStub = {
    conversations: [],
    currentConversation: null,
    isHistoryOpen: false,
    setIsHistoryOpen: () => {},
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
    appendedMessages: [],
    streamConversationId: null,
    isConversationReady: true,
    handleSend: vi.fn(),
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
    handleClosePanel: vi.fn(async () => []),
  };
  const live = typeof overrides === 'function' ? overrides : () => overrides;
  return { useChatStream: () => ({ ...stub, ...live() }) };
}
