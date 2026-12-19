// @vitest-environment jsdom
/**
 * `TurnSlot`: the turn lifecycle without React and without a transport.
 *
 * The same class backs the offscreen host and the in-document fallback, so these
 * assertions cover production behaviour directly. The transport (Port, attach,
 * detach policy) is covered by `turn-host.test.ts`.
 *
 * The model is a controllable fake: `chatStream` resolves without finishing, so
 * a test can decide exactly when a turn settles, errors or is interrupted.
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatMessagePart, QueuedUserInput } from '@/types';
import type { SlotSnapshot } from '@/lib/turn-host/protocol';
import type { CompactionNotice, Conversation } from '@/types';
import { providerWithModel } from './helpers/fixtures';

const { provider, model } = providerWithModel();

interface PendingStream {
  messages: unknown[];
  /** Stream some parts without finishing (a live turn). */
  update: (parts: ChatMessagePart[]) => void;
  finish: (text?: string) => void;
  fail: (message: string) => void;
  parts: () => ChatMessagePart[];
  /** Behave like the agent loop's step boundary: take the queue and deliver it. */
  inject: () => Promise<void>;
}

let streams: PendingStream[] = [];

vi.mock('@/lib/ai', () => ({
  isOcrAvailable: async () => false,
  resumeFingerprint: () => 'fp',
  generateCompactionSummary: async () => ({ text: 'SUMMARY' }),
  chatStream: (opts: {
    messages: unknown[];
    signal?: AbortSignal;
    onUpdate: (parts: ChatMessagePart[]) => void;
    onFinish: (parts: ChatMessagePart[], reason: string) => void;
    onError: (error: Error) => void;
    pullQueuedInput?: () => QueuedUserInput[];
    onInputInjected?: (input: QueuedUserInput) => Promise<void> | void;
  }) => {
    let parts: ChatMessagePart[] = [];
    const update = (next: ChatMessagePart[]) => {
      parts = next;
      opts.onUpdate(next);
    };
    // Mirror the real `chatStream`: an abort keeps what streamed and finishes as
    // `aborted`, which is what lets a Stop (or an interrupting send) settle.
    opts.signal?.addEventListener(
      'abort',
      () => opts.onFinish(parts, 'aborted'),
      { once: true },
    );
    streams.push({
      messages: opts.messages,
      update,
      parts: () => parts,
      finish: (text = 'reply') =>
        opts.onFinish([{ type: 'text', text, state: 'done' }] as ChatMessagePart[], 'finished'),
      fail: (message) => opts.onError(new Error(message)),
      inject: async () => {
        const pulled = opts.pullQueuedInput?.() ?? [];
        for (const input of pulled) await opts.onInputInjected?.(input);
      },
    });
    return Promise.resolve();
  },
}));

vi.mock('@/lib/prompt/turn-prompt', () => ({
  buildTurnSystemPrompt: async () => undefined,
}));

const uiSettings = {
  maxSteps: 0,
  compaction: { enabled: false, reserve: { unit: 'tokens', value: 100 }, keepRecentTokens: 1 },
};
vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getSystemPrompt: async () => ({ enabled: false, prompt: '' }),
    getUISettings: async () => uiSettings,
    bumpConversationsRevision: async () => {},
  },
}));

vi.mock('@/lib/mcp', () => ({
  initMcpRegistry: async () => {},
  startMcpRuntime: () => {},
}));

const { TurnSlot } = await import('@/store/turn/slot');

interface Harness {
  slot: InstanceType<typeof TurnSlot>;
  snapshots: SlotSnapshot[];
  notices: CompactionNotice[];
  settled: Array<string | null>;
  adopted: Array<string | null>;
  conversations: Map<string, Conversation>;
  current: () => Conversation | null;
  last: () => SlotSnapshot;
  finishTurn: (text?: string) => void;
  wait: (ms?: number) => Promise<void>;
}

function createHarness(): Harness {
  const snapshots: SlotSnapshot[] = [];
  const notices: CompactionNotice[] = [];
  const settled: Array<string | null> = [];
  const adopted: Array<string | null> = [];
  const conversations = new Map<string, Conversation>();
  let opened: Conversation | null = null;

  const slot = new TurnSlot({
    publish: (snapshot) => snapshots.push(snapshot),
    notice: (notice) => notices.push(notice),
    conversationSaved: (conversationId) => settled.push(conversationId),
    conversation: (conversationId) => adopted.push(conversationId),
    // Mirrors the host: a successful full save tells the view to re-read, which
    // is also how the outgoing user message appears before the turn settles.
    save: async (conversation, options) => {
      if (options?.create === false && !conversations.has(conversation.id)) return;
      conversations.set(conversation.id, conversation);
      slot.noteSaved(conversation);
      settled.push(conversation.id);
    },
    remove: async (conversationId) => {
      conversations.delete(conversationId);
    },
    saveDraft: async (conversation) => {
      conversations.set(conversation.id, conversation);
    },
    open: async (conversation) => {
      opened = conversation;
      slot.adoptConversation(conversation);
    },
    load: async (conversationId) => conversations.get(conversationId) ?? null,
    isPanelVisible: () => true,
  });

  return {
    slot,
    snapshots,
    notices,
    settled,
    adopted,
    conversations,
    current: () => opened,
    last: () => snapshots[snapshots.length - 1]!,
    finishTurn: (text) => {
      const stream = streams[streams.length - 1];
      if (!stream) throw new Error('no stream to finish');
      stream.finish(text);
    },
    wait: async (ms = 30) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
  };
}

function sendInput(text: string): Parameters<Harness['slot']['send']>[0] {
  const content: QueuedUserInput = {
    id: `u-${text}`,
    text,
    images: [],
    textAttachments: [],
    timestamp: Date.now(),
  };
  return {
    content,
    provider,
    model,
    selectedProviderId: 'p1',
    selectedModelId: 'm1',
    busySend: 'steer',
  };
}

beforeEach(() => {
  streams = [];
});

describe('TurnSlot', () => {
  it('runs a turn, keeps the conversation and settles with the reply persisted', async () => {
    const h = createHarness();
    await h.slot.send(sendInput('hello'));

    expect(h.slot.snapshot.isStreaming).toBe(true);
    const conversationId = h.slot.currentConversationId;
    expect(conversationId).toBeTruthy();
    // The new conversation is announced so the view can follow it.
    expect(h.adopted).toContain(conversationId);

    h.finishTurn('hi there');
    await h.wait();

    expect(h.slot.snapshot.isStreaming).toBe(false);
    expect(h.settled).toContain(conversationId);
    const saved = h.conversations.get(conversationId!)!;
    expect(saved.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(saved.messages[1]!.parts?.[0]).toMatchObject({ type: 'text', text: 'hi there' });
  });

  it('hands the boundary tail to the view instead of making it wait for a read', async () => {
    const h = createHarness();
    await h.slot.send(sendInput('first'));
    const stream = streams[0]!;
    const firstTurnId = h.slot.snapshot.turn!.id;
    stream.update([{ type: 'text', text: 'working', state: 'done' }]);

    await h.slot.send(sendInput('second'));
    expect(h.slot.snapshot.queued.map((item) => item.text)).toEqual(['second']);
    // The first message is a transcript row from the moment it was sent, so the
    // panel never has to wait for the write to be read back.
    expect(h.slot.snapshot.appended.map((message) => message.id)).toEqual(['u-first']);

    await stream.inject();
    await h.wait();

    const snap = h.slot.snapshot;
    // The queue emptied with the boundary, and the transcript it produced rides
    // along: the closed segment (under the identity it streamed with) and the
    // user's message.
    expect(snap.queued).toHaveLength(0);
    expect(snap.appended.map((message) => [message.role, message.id])).toEqual([
      ['user', 'u-first'],
      ['assistant', firstTurnId],
      ['user', 'u-second'],
    ]);
    expect(snap.appended[1]!.interrupted).toBeUndefined();
    // The continuation streams under a new identity, so the closed segment is
    // never rewritten by it.
    expect(snap.turn!.id).not.toBe(firstTurnId);

    const conversationId = h.slot.currentConversationId!;
    const stored = h.conversations.get(conversationId)!;
    expect(stored.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
  });

  it('queues a message while streaming and delivers it after the turn settles', async () => {
    const h = createHarness();
    await h.slot.send(sendInput('first'));
    expect(streams).toHaveLength(1);

    await h.slot.send(sendInput('second'));
    expect(h.slot.snapshot.queued.map((item) => item.text)).toEqual(['second']);
    expect(streams).toHaveLength(1);

    h.finishTurn();
    await h.wait(80);

    // The queued message became its own turn without the view asking again, and
    // it is a transcript row on the same snapshot that emptied the queue.
    expect(streams).toHaveLength(2);
    expect(h.slot.snapshot.queued).toHaveLength(0);
    // The previous message is already in the record; only the new turn's message
    // has to ride along with the snapshot.
    expect(h.slot.snapshot.appended.map((message) => message.id)).toEqual(['u-second']);
    h.finishTurn();
    await h.wait();
    expect(h.slot.snapshot.isStreaming).toBe(false);
  });

  it('interrupts the running reply when the user chose to send right away', async () => {
    const h = createHarness();
    await h.slot.send(sendInput('first'));
    const conversationId = h.slot.currentConversationId!;
    h.finishTurn('partial reply');
    // A second turn so there is a live runner to interrupt.
    await h.wait();
    await h.slot.send(sendInput('second'));
    expect(streams).toHaveLength(2);

    await h.slot.send({ ...sendInput('third'), busySend: 'interrupt' });
    await h.wait(50);

    // The new turn starts without waiting for the interrupted one.
    expect(streams).toHaveLength(3);
    h.finishTurn('answer to third');
    await h.wait(50);

    const saved = h.conversations.get(conversationId)!;
    const texts = saved.messages.flatMap((message) =>
      (message.parts ?? []).map((part) => (part.type === 'text' ? part.text : '')),
    );
    // The interrupted reply is kept, and the replacement is ordered after it.
    expect(texts).toContain('answer to third');
    expect(saved.messages.filter((message) => message.role === 'user').length).toBe(3);
  });

  it('stop returns the queue and persists what had already streamed', async () => {
    const h = createHarness();
    await h.slot.send(sendInput('first'));
    const conversationId = h.slot.currentConversationId!;
    // Let the stream produce something before it is stopped.
    streams[0]!.update([{ type: 'text', text: 'half', state: 'streaming' }] as ChatMessagePart[]);
    await h.slot.send(sendInput('queued'));
    expect(h.slot.snapshot.queued).toHaveLength(1);

    const returned = h.slot.stop();
    expect(returned.map((item) => item.text)).toEqual(['queued']);
    await h.wait(50);

    expect(h.slot.snapshot.isStreaming).toBe(false);
    const saved = h.conversations.get(conversationId)!;
    const assistant = saved.messages.find((message) => message.role === 'assistant');
    expect(assistant?.interrupted).toBe(true);
    expect(assistant?.parts?.[0]).toMatchObject({ text: 'half' });
  });

  it('abandons a slot without carrying its queue into the next conversation', async () => {
    const h = createHarness();
    await h.slot.send(sendInput('first'));
    await h.slot.send(sendInput('queued'));

    const returned = h.slot.abandon();
    expect(returned.map((item) => item.text)).toEqual(['queued']);
    expect(h.slot.snapshot.isStreaming).toBe(false);
    expect(h.slot.snapshot.queued).toHaveLength(0);
    expect(h.slot.snapshot.parts).toHaveLength(0);
  });

  it('selecting the conversation it is already on keeps the live turn', async () => {
    const h = createHarness();
    await h.slot.send(sendInput('first'));
    const conversationId = h.slot.currentConversationId!;
    streams[0]!.update([{ type: 'text', text: 'live', state: 'streaming' }] as ChatMessagePart[]);

    h.slot.select(conversationId);
    expect(h.slot.snapshot.isStreaming).toBe(true);
    expect(h.slot.snapshot.parts).toHaveLength(1);
  });

  it('deletes a message and stops advertising the removed row', async () => {
    const h = createHarness();
    await h.slot.send(sendInput('first'));
    h.finishTurn('first answer');
    await h.wait(50);
    await h.slot.send(sendInput('second'));
    h.finishTurn('second answer');
    await h.wait(50);

    const conversationId = h.slot.currentConversationId!;
    const before = h.conversations.get(conversationId)!;
    // The last user row is the one the slot advertises through `appended`: the
    // view appends an id-miss row, so leaving it in would resurrect the deletion.
    expect(h.slot.snapshot.appended.map((message) => message.id)).toEqual(['u-second']);
    expect(before.messages.map((message) => message.id)).toContain('u-second');

    h.slot.deleteMessage('u-second');
    await h.wait(50);

    const after = h.conversations.get(conversationId)!;
    expect(after.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(after.messages.map((message) => message.id)).not.toContain('u-second');
    expect(h.slot.snapshot.appended).toHaveLength(0);
    expect(h.current()?.messages.map((message) => message.id)).toEqual(
      after.messages.map((message) => message.id),
    );
  });

  it('removes the conversation when its first message is deleted', async () => {
    const h = createHarness();
    await h.slot.send(sendInput('only'));
    h.finishTurn('answer');
    await h.wait(50);
    const conversationId = h.slot.currentConversationId!;

    h.slot.deleteMessage('u-only');
    await h.wait(50);

    expect(h.conversations.has(conversationId)).toBe(false);
    expect(h.slot.currentConversationId).toBeNull();
    expect(h.slot.snapshot.appended).toHaveLength(0);
    expect(h.adopted.at(-1)).toBeNull();
  });

  it('regenerates the last reply, archiving the previous one as a variant', async () => {
    const h = createHarness();
    await h.slot.send(sendInput('question'));
    h.finishTurn('first answer');
    await h.wait(50);

    const conversationId = h.slot.currentConversationId!;
    const conversation = h.conversations.get(conversationId)!;
    const last = conversation.messages[conversation.messages.length - 1]!;
    expect(last.role).toBe('assistant');

    h.slot.regenerate(last.id, { provider, model });
    await h.wait(50);

    expect(streams).toHaveLength(2);
    h.finishTurn('second answer');
    await h.wait(50);

    const saved = h.conversations.get(conversationId)!;
    const regenerated = saved.messages[saved.messages.length - 1]!;
    expect(regenerated.parts?.[0]).toMatchObject({ text: 'second answer' });
    expect(regenerated.variants?.[0]).toMatchObject({ id: last.id });
  });
});
