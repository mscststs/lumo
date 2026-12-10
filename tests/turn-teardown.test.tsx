// @vitest-environment jsdom
/**
 * What happens to a running turn when its panel leaves the screen.
 *
 * The product rule is that a view leaving never cancels a turn: the slot keeps
 * running in the host, and the panel re-attaches to it when it comes back. The
 * hosted engine is what makes that possible, and `tests/turn-host.test.ts` pins it
 * for both ways a view can go away (a closed column and a narrowed one).
 *
 * This file pins the *other* half of the contract — the two teardown paths that
 * every engine has to distinguish — through the inline engine, which is what runs
 * without an offscreen document (Firefox, and jsdom). Its slot dies with the
 * document, so "keep it running" is not available there and it abandons instead;
 * what must still hold is that `pagehide`/`beforeunload` apply the user's
 * `closePanelBehavior` and that the teardown following them does not restate it
 * in another voice.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { ChatMessagePart, ModelConfig, ProviderConfig } from '@/types';

const provider: ProviderConfig = {
  id: 'p1',
  name: 'P',
  type: 'openai-chat',
  baseUrl: 'https://x/v1',
  apiKey: 'k',
  models: [
    {
      id: 'm1',
      modelId: 'gpt-x',
      displayName: 'M',
      isVision: false,
      contextWindow: 1_000_000,
    },
  ],
};
const model: ModelConfig = provider.models[0]!;

/** Every abort signal a stream was started with, in order. */
const signals: AbortSignal[] = [];

interface StreamOptions {
  signal?: AbortSignal;
  onUpdate?: (parts: ChatMessagePart[]) => void;
  onFinish: (parts: ChatMessagePart[], reason: string) => void;
}

const chatStream = vi.fn(async (opts: StreamOptions) => {
  if (opts.signal) signals.push(opts.signal);
  opts.onUpdate?.([{ type: 'text', text: 'working', state: 'streaming' }]);
  await new Promise<void>((resolve) => {
    if (opts.signal?.aborted) {
      resolve();
      return;
    }
    opts.signal?.addEventListener('abort', () => resolve(), { once: true });
  });
  opts.onFinish(
    [{ type: 'text', text: 'working', state: 'done' }],
    opts.signal?.aborted ? 'aborted' : 'finished',
  );
});

vi.mock('@/lib/ai', () => ({
  isOcrAvailable: async () => false,
  resumeFingerprint: () => 'fp',
  generateCompactionSummary: async () => ({ text: 'SUMMARY' }),
  chatStream: (opts: StreamOptions) => chatStream(opts),
}));

vi.mock('@/lib/prompt/turn-prompt', () => ({
  buildTurnSystemPrompt: async () => undefined,
}));

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getSystemPrompt: async () => ({ enabled: false, prompt: '' }),
    getUISettings: async () => ({
      maxSteps: 0,
      busySend: 'steer',
      compaction: {
        enabled: false,
        reserve: { unit: 'tokens', value: 100 },
        keepRecentTokens: 1,
      },
    }),
    bumpConversationsRevision: async () => {},
  },
}));

const { useChatStream } = await import('@/store/useChatStream');

function stubChrome() {
  chatStream.mockClear();
  signals.length = 0;
  const store: Record<string, unknown> = {};
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (k: string) => ({ [k]: store[k] }),
        set: async (o: Record<string, unknown>) => {
          Object.assign(store, o);
        },
      },
      session: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts a turn and waits until it is streaming. */
async function startTurn(
  result: { current: ReturnType<typeof useChatStream> },
): Promise<void> {
  await act(async () => {
    void result.current.handleSend('hi', [], [], () => provider, () => model, 'p1', 'm1');
    await sleep(80);
  });
  expect(result.current.isStreaming).toBe(true);
}

describe('a panel leaving the screen', () => {
  it('abandons the turn on unmount, because an inline slot cannot outlive it', async () => {
    // The degradation, not the policy: keeping this slot would leak a second writer
    // for the same conversation record the moment the panel remounted. The hosted
    // engine keeps it instead — same call, different capability.
    stubChrome();
    const { result, unmount } = renderHook(() => useChatStream({ slot: 0 }));
    await startTurn(result);

    const signal = signals[0]!;
    expect(signal.aborted).toBe(false);

    // The layout dropped the panel — narrowing, or a closed column. No `pagehide`
    // happened, so this is not "the side panel was closed".
    unmount();
    await act(async () => {
      await sleep(60);
    });

    expect(signal.aborted).toBe(true);
  });

  it('abandons too when the column is closed through the panel handle', async () => {
    // X goes through `park` rather than through the teardown, and the inline engine
    // still has nothing to park in.
    stubChrome();
    const { result, unmount } = renderHook(() => useChatStream({ slot: 0 }));
    await startTurn(result);

    const signal = signals[0]!;
    act(() => {
      result.current.handleClosePanel();
    });
    await act(async () => {
      await sleep(60);
    });

    expect(signal.aborted).toBe(true);
    unmount();
  });

  it('keeps the user policy in charge when the document unloads', async () => {
    stubChrome();
    const { result, unmount } = renderHook(() => useChatStream({ slot: 0 }));
    await startTurn(result);

    const signal = signals[0]!;

    // Closing the whole side panel: `pagehide` fires while the document is still
    // alive, and the default behaviour lets the turn continue in the host.
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
      await sleep(40);
    });
    expect(signal.aborted).toBe(false);

    // React teardown follows the unload and must not turn the policy into a stop.
    unmount();
    await act(async () => {
      await sleep(60);
    });
    expect(signal.aborted).toBe(false);
  });
});
