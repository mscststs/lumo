// @vitest-environment jsdom
/**
 * The composer's waiting state is driven entirely by `isStreaming`: it decides
 * whether the send button becomes Stop and whether the list shows its "thinking"
 * row. The reducer rewrite briefly made `turn/start` reset that flag to `false`,
 * so a sent message produced neither — and every `if (isStreaming) return` guard
 * in the store silently stopped holding.
 *
 * These tests pin the flag across the three ways a turn can leave the phase:
 * settle, stop, and a stop that lands before the runner even exists.
 */
import 'fake-indexeddb/auto';
import { flush, installChatChrome } from './helpers/chat-panel';
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { ChatMessagePart } from '@/types';
import { providerWithModel } from './helpers/fixtures';

// Large context window on purpose: pre-send compaction never fires here, since
// this is about the streaming flag, not folding.
const { provider, model } = providerWithModel();

/** Set while `chatStream` is awaiting; calling it delivers the reply. */
let finishStream: (() => void) | null = null;
/** When set, the next `saveConversation` call waits for it. */
let nextSaveGate: Promise<void> | null = null;

const chatStream = vi.fn(
  async (opts: { onFinish: (parts: ChatMessagePart[], reason: string) => void }) => {
    await new Promise<void>((resolve) => {
      finishStream = resolve;
    });
    opts.onFinish([{ type: 'text', text: 'reply', state: 'done' }], 'finished');
  },
);

vi.mock('@/lib/ai', async () =>
  (await import('./helpers/chat-panel')).aiModuleMock(chatStream, {
    generateCompactionSummary: async () => ({ text: 'SUMMARY' }),
  }),
);

vi.mock('@/lib/prompt/turn-prompt', async () => (await import('./helpers/chat-panel')).turnPromptModuleMock);

vi.mock('@/lib/platform/storage', async () =>
  (await import('./helpers/chat-panel')).storageModule({
    uiSettings: { compaction: { enabled: true, reserve: { unit: 'tokens', value: 100 }, keepRecentTokens: 1 } },
  }),
);

// Only `saveConversation` is gated: it is the one write `handleSend` waits on
// before the runner starts, i.e. the window where Stop has nothing to abort.
vi.mock('@/lib/conversation/store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/conversation/store')>();
  return {
    ...actual,
    saveConversation: async (...args: Parameters<typeof actual.saveConversation>) => {
      const gate = nextSaveGate;
      if (gate) {
        nextSaveGate = null;
        await gate;
      }
      return actual.saveConversation(...args);
    },
  };
});

const { useChatStream } = await import('@/store/useChatStream');

function reset() {
  chatStream.mockClear();
  finishStream = null;
  nextSaveGate = null;
  installChatChrome();
}

describe('streaming indication', () => {
  it('enters the streaming phase as soon as the turn is sent', async () => {
    reset();
    const { result } = renderHook(() => useChatStream({ slot: 0 }));

    let send: Promise<void> | undefined;
    await act(async () => {
      send = result.current.handleSend('hi', [], [], () => provider, () => model, 'p1', 'm1');
      await flush(60);
    });

    // This is what makes the composer render Stop instead of Send and the list
    // render its "thinking" row while the request is still open.
    expect(result.current.isStreaming).toBe(true);
    expect(chatStream).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishStream?.();
      await flush(150);
    });
    await waitFor(() => expect(result.current.isStreaming).toBe(false), { timeout: 3000 });
    await act(async () => {
      await send;
    });
  }, 20_000);

  it('leaves the phase when the user stops', async () => {
    reset();
    const { result } = renderHook(() => useChatStream({ slot: 0 }));

    await act(async () => {
      void result.current.handleSend('hi', [], [], () => provider, () => model, 'p1', 'm1');
      await flush(60);
    });
    expect(result.current.isStreaming).toBe(true);

    act(() => {
      result.current.handleStop();
    });
    expect(result.current.isStreaming).toBe(false);

    // Let the aborted stream unwind so nothing is left in flight.
    await act(async () => {
      finishStream?.();
      await flush(120);
    });
  }, 20_000);

  it('does not start the request when stopped during the pre-flight save', async () => {
    reset();
    const { result } = renderHook(() => useChatStream({ slot: 0 }));
    let releaseGate: (() => void) | null = null;
    nextSaveGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    let send: Promise<void> | undefined;
    await act(async () => {
      send = result.current.handleSend('hi', [], [], () => provider, () => model, 'p1', 'm1');
      await flush(60);
    });

    expect(result.current.isStreaming).toBe(true);
    expect(chatStream).not.toHaveBeenCalled();

    act(() => {
      result.current.handleStop();
    });

    await act(async () => {
      releaseGate?.();
      await send;
      await flush(100);
    });

    // The user turn may be stored, but nothing was sent and nothing is streaming.
    expect(result.current.isStreaming).toBe(false);
    expect(chatStream).not.toHaveBeenCalled();
  }, 20_000);
});
