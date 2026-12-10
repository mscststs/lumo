// @vitest-environment jsdom
/**
 * Navigation: `+`, `/new` and switching conversations.
 *
 * The regression these pin down: the panel moved to a blank chat, but the host
 * still held the old conversation id, so the next message was appended to the
 * conversation the user had just left — and a "follow the snapshot" effect pulled
 * the view straight back to it, which read as the current chat being refreshed
 * instead of a new one being opened.
 *
 * The window id matters: without it `useConversations` never finishes restoring
 * and the attach path (where the bug lived) never runs.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { ChatMessagePart, ModelConfig, ProviderConfig } from '@/types';

const provider: ProviderConfig = {
  id: 'p1',
  name: 'P',
  type: 'openai-chat',
  baseUrl: 'https://x/v1',
  apiKey: 'k',
  models: [{ id: 'm1', modelId: 'gpt-x', displayName: 'M', isVision: false }],
};
const model: ModelConfig = provider.models[0]!;

/** Every prompt the fake model was asked, in order (last user text). */
const prompts: string[] = [];

vi.mock('@/lib/ai', () => ({
  isOcrAvailable: async () => false,
  resumeFingerprint: () => 'fp',
  generateCompactionSummary: async () => ({ text: 'S' }),
  chatStream: async (opts: {
    messages: Array<{ parts?: Array<{ text?: string }> }>;
    onFinish: (parts: ChatMessagePart[], reason: string) => void;
  }) => {
    const last = opts.messages[opts.messages.length - 1];
    prompts.push(
      (last?.parts ?? []).map((part) => part.text ?? '').join('') ||
        JSON.stringify(last ?? null),
    );
    opts.onFinish([{ type: 'text', text: 'reply', state: 'done' }] as ChatMessagePart[], 'finished');
  },
}));

vi.mock('@/lib/prompt/turn-prompt', () => ({ buildTurnSystemPrompt: async () => undefined }));
vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getSystemPrompt: async () => ({ enabled: false, prompt: '' }),
    getUISettings: async () => ({
      maxSteps: 0,
      compaction: { enabled: false, reserve: { unit: 'tokens', value: 0 }, keepRecentTokens: 0 },
    }),
    bumpConversationsRevision: async () => {},
  },
}));
vi.mock('@/lib/mcp', () => ({
  initMcpRegistry: async () => {},
  startMcpRuntime: () => {},
}));

const { useChatStream } = await import('@/store/useChatStream');
const { WindowIdContext } = await import('@/lib/platform/window-id');
const React = await import('react');

const wrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(WindowIdContext.Provider, { value: 1 }, children);

const settle = async (ms = 120) => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
};

beforeEach(() => {
  prompts.length = 0;
  const local: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: local[key] }),
        set: async (values: Record<string, unknown>) => Object.assign(local, values),
        remove: async (keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete local[key];
        },
      },
      session: {
        get: async (key: string) => ({ [key]: session[key] }),
        set: async (values: Record<string, unknown>) => Object.assign(session, values),
        remove: async (keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete session[key];
        },
      },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  });
});

describe('new chat and conversation switching', () => {
  it('opens a blank chat and keeps it blank', async () => {
    const { result } = renderHook(() => useChatStream({ slot: 0 }), { wrapper });
    await settle();

    await act(async () => {
      await result.current.handleSend('hello', [], [], () => provider, () => model, 'p1', 'm1');
    });
    await settle();
    expect(result.current.currentConversation).not.toBeNull();
    const first = result.current.currentConversation!.id;

    await act(async () => {
      await result.current.handleNewChat();
    });
    await settle();

    // The view is blank and stays blank: nothing pulls the old chat back.
    expect(result.current.currentConversation).toBeNull();
    expect(result.current.isStreaming).toBe(false);

    // And the next message starts a NEW conversation rather than continuing the
    // old one — the part of the bug that would have silently written into a chat
    // the user thought they had left.
    await act(async () => {
      await result.current.handleSend('fresh', [], [], () => provider, () => model, 'p1', 'm1');
    });
    await settle();
    expect(result.current.currentConversation?.id).not.toBe(first);
    expect(result.current.currentConversation?.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ]);
  });

  it('switches to another conversation and keeps the two apart', async () => {
    const { result } = renderHook(() => useChatStream({ slot: 0 }), { wrapper });
    await settle();

    await act(async () => {
      await result.current.handleSend('one', [], [], () => provider, () => model, 'p1', 'm1');
    });
    await settle();
    const first = result.current.currentConversation!.id;

    await act(async () => {
      await result.current.handleNewChat();
    });
    await settle();
    await act(async () => {
      await result.current.handleSend('two', [], [], () => provider, () => model, 'p1', 'm1');
    });
    await settle();
    const second = result.current.currentConversation!.id;
    expect(second).not.toBe(first);

    await act(async () => {
      await result.current.handleSelectConversation(first);
    });
    await settle();

    // Selecting another conversation wins over whatever the stream snapshot said.
    expect(result.current.currentConversation?.id).toBe(first);
    expect(result.current.currentConversation?.messages[0]?.parts?.[0]).toMatchObject({
      text: 'one',
    });

    // The other conversation is untouched.
    await act(async () => {
      await result.current.handleSelectConversation(second);
    });
    await settle();
    expect(result.current.currentConversation?.messages[0]?.parts?.[0]).toMatchObject({
      text: 'two',
    });
  });
});
