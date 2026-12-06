// @vitest-environment jsdom
/**
 * Turn host ⇄ panel client over a real Port protocol.
 *
 * The point of the whole feature is the case these tests pin: a panel goes away
 * and the turn does not. They drive the production classes — `TurnHost`,
 * `TurnHostClient`, `TurnSlot` — over an in-memory `chrome.runtime` Port, with
 * only the model call faked. That covers the transport, the attach/replay
 * convergence, the snapshot coalescing order and the detach policy, none of which
 * the inline engine can exercise.
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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

interface PendingStream {
  finish: (text?: string) => void;
  update: (parts: ChatMessagePart[]) => void;
  aborted: boolean;
}

let streams: PendingStream[] = [];

vi.mock('@/lib/ai', () => ({
  resumeFingerprint: () => 'fp',
  generateCompactionSummary: async () => ({ text: 'SUMMARY' }),
  chatStream: (opts: {
    signal?: AbortSignal;
    onUpdate: (parts: ChatMessagePart[]) => void;
    onFinish: (parts: ChatMessagePart[], reason: string) => void;
    onError: (error: Error) => void;
  }) => {
    let parts: ChatMessagePart[] = [];
    const stream: PendingStream = {
      aborted: false,
      update: (next) => {
        parts = next;
        opts.onUpdate(next);
      },
      finish: (text = 'reply') =>
        opts.onFinish([{ type: 'text', text, state: 'done' }] as ChatMessagePart[], 'finished'),
    };
    opts.signal?.addEventListener(
      'abort',
      () => {
        stream.aborted = true;
        opts.onFinish(parts, 'aborted');
      },
      { once: true },
    );
    streams.push(stream);
    return Promise.resolve();
  },
}));

vi.mock('@/lib/prompt/turn-prompt', () => ({
  buildTurnSystemPrompt: async () => undefined,
}));

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getSystemPrompt: async () => ({ enabled: false, prompt: '' }),
    getUISettings: async () => ({
      maxSteps: 0,
      compaction: { enabled: false, reserve: { unit: 'tokens', value: 100 }, keepRecentTokens: 1 },
    }),
    bumpConversationsRevision: async () => {},
  },
}));

vi.mock('@/lib/mcp', () => ({
  initMcpRegistry: async () => {},
  startMcpRuntime: () => {},
}));

const { TurnHost } = await import('@/store/turn/host');

/**
 * Hosts created by this file.
 *
 * Each test gets its own instance, and every instance must be disposed: a host
 * that kept listening would deliver its slots' badge updates and disconnect
 * timers into the next test.
 */
const hosts: Array<InstanceType<typeof TurnHost>> = [];
function createHost() {
  const host = new TurnHost();
  host.start();
  hosts.push(host);
  return host;
}
const { TurnHostClient } = await import('@/store/turn/host-client');
const { installRemoteStorage } = await import('@/lib/platform/runtime-storage');
const { getConversation } = await import('@/lib/conversation/store');

/** Minimal `chrome.runtime.Port` pair. */
class FakePort {
  readonly name: string;
  peer: FakePort | null = null;
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly disconnectListeners = new Set<() => void>();

  onMessage = {
    addListener: (listener: (message: unknown) => void) => this.messageListeners.add(listener),
    removeListener: (listener: (message: unknown) => void) => this.messageListeners.delete(listener),
  };

  onDisconnect = {
    addListener: (listener: () => void) => this.disconnectListeners.add(listener),
    removeListener: (listener: () => void) => this.disconnectListeners.delete(listener),
  };

  constructor(name: string) {
    this.name = name;
  }

  postMessage(message: unknown): void {
    const peer = this.peer;
    if (!peer) throw new Error('Attempting to use a disconnected port object');
    // Ports are asynchronous; deliver on a macrotask to interleave like Chrome.
    setTimeout(() => {
      if (this.peer === peer) peer.deliver(message);
    }, 0);
  }

  deliver(message: unknown): void {
    for (const listener of [...this.messageListeners]) listener(message);
  }

  disconnect(): void {
    const peer = this.peer;
    this.peer = null;
    if (!peer) return;
    peer.peer = null;
    for (const listener of [...peer.disconnectListeners]) listener();
  }
}

const storageData = new Map<string, Record<string, unknown>>();
/** Every bridge request the host sent to the "worker". */
const bridgeCalls: Array<Record<string, unknown>> = [];

function installChrome(): void {
  const connectListeners: Array<(port: FakePort) => void> = [];

  vi.stubGlobal('chrome', {
    runtime: {
      id: 'test-extension',
      connect: ({ name }: { name: string }) => {
        const hostSide = new FakePort(name);
        const clientSide = new FakePort(name);
        hostSide.peer = clientSide;
        clientSide.peer = hostSide;
        for (const listener of [...connectListeners]) listener(hostSide);
        return clientSide;
      },
      onConnect: {
        addListener: (listener: (port: FakePort) => void) => connectListeners.push(listener),
        removeListener: (listener: (port: FakePort) => void) => {
          const index = connectListeners.indexOf(listener);
          if (index >= 0) connectListeners.splice(index, 1);
        },
      },
      sendMessage: async (message: Record<string, unknown>) => {
        bridgeCalls.push(message);
        // The worker answers every request with an envelope.
        return { ok: true, value: null };
      },
      getURL: (path: string) => `chrome-extension://test/${path}`,
    },
    storage: {
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  });

  // The host has no `chrome.storage`; the bridge stands in for it.
  installRemoteStorage({
    get: async (area, keys) => {
      const all = storageData.get(area) ?? {};
      if (keys == null) return { ...all };
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.map((key) => [key, all[key]]));
    },
    set: async (area, values) => {
      storageData.set(area, { ...(storageData.get(area) ?? {}), ...values });
    },
    remove: async (area, keys) => {
      const all = { ...(storageData.get(area) ?? {}) };
      for (const key of Array.isArray(keys) ? keys : [keys]) delete all[key];
      storageData.set(area, all);
    },
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Badge counts the host pushed, in order. */
const badgeCounts = () =>
  bridgeCalls
    .filter((call) => call.lumoBridge === 'badge:set')
    .map((call) => Number(call.count));

const attachInfo = (overrides: Partial<{
  windowId: number | null;
  panelId: number;
  conversationId: string | null;
  closeBehavior: 'continue' | 'stop';
  panelVisible: boolean;
}> = {}) => ({
  windowId: 1,
  panelId: 0,
  conversationId: null as string | null,
  closeBehavior: 'continue' as const,
  panelVisible: true,
  ...overrides,
});

const sendInput = (text: string) => ({
  content: { id: `u-${text}`, text, images: [], textAttachments: [], timestamp: Date.now() },
  provider,
  model,
  selectedProviderId: 'p1',
  selectedModelId: 'm1',
  busySend: 'steer' as const,
});

afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
});

beforeEach(() => {
  streams = [];
  storageData.clear();
  bridgeCalls.length = 0;
  installChrome();
});

describe('turn host over the port protocol', () => {
  it('publishes the stream to the attached panel and persists the settled turn', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo());
    await sleep(20);

    expect(client.snapshot()).not.toBeNull();
    expect(client.snapshot()?.conversationId).toBeNull();

    const saved: Array<string | null> = [];
    client.onConversationSaved((conversationId) => saved.push(conversationId));

    await client.send(sendInput('hello'));
    await sleep(60);

    expect(streams).toHaveLength(1);
    expect(client.snapshot()?.isStreaming).toBe(true);
    const conversationId = client.snapshot()?.conversationId;
    expect(conversationId).toBeTruthy();

    streams[0]!.update([{ type: 'text', text: 'par', state: 'streaming' }] as ChatMessagePart[]);
    await sleep(60);
    expect(client.snapshot()?.parts).toHaveLength(1);

    streams[0]!.finish('done');
    await sleep(80);

    expect(client.snapshot()?.isStreaming).toBe(false);
    expect(saved).toContain(conversationId);
    client.dispose();
  });

  it('announces the outgoing message while the turn is still streaming', async () => {
    // The reported bug: after switching conversations, the sent message stayed
    // invisible until the turn settled, because only the end of a turn told the
    // panel to re-read the conversation.
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo());
    await sleep(20);

    const saved: Array<string | null> = [];
    client.onConversationSaved((conversationId) => saved.push(conversationId));

    await client.send(sendInput('visible immediately'));
    await sleep(80);

    const conversationId = client.snapshot()!.conversationId!;
    expect(client.snapshot()?.isStreaming).toBe(true);
    // The write was announced before the model finished...
    expect(saved).toContain(conversationId);
    // ...and the stored record the panel would re-read already holds the message.
    const stored = await getConversation(conversationId);
    expect(stored?.messages.at(-1)).toMatchObject({ role: 'user' });

    streams[0]!.finish('done');
    await sleep(60);
    client.dispose();
  });

  it('keeps the turn running after the panel disconnects, and replays it on reattach', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo());
    await sleep(20);

    await client.send(sendInput('long task'));
    await sleep(60);
    const conversationId = client.snapshot()!.conversationId!;
    streams[0]!.update([{ type: 'text', text: 'still working', state: 'streaming' }] as ChatMessagePart[]);
    await sleep(60);

    // The panel goes away (document closed). Policy: keep running.
    client.dispose();
    await sleep(400);

    expect(streams[0]!.aborted).toBe(false);
    const live = host.snapshotFor('w1:p0');
    expect(live?.isStreaming).toBe(true);
    expect(live?.conversationId).toBe(conversationId);

    // Reopening the panel attaches to the *same* conversation and sees the live
    // turn, without restarting it.
    const reopened = new TurnHostClient();
    reopened.attach(attachInfo({ conversationId }));
    await sleep(60);

    expect(reopened.snapshot()?.isStreaming).toBe(true);
    expect(reopened.snapshot()?.conversationId).toBe(conversationId);
    expect(reopened.snapshot()?.parts[0]).toMatchObject({ text: 'still working' });
    expect(streams).toHaveLength(1);

    streams[0]!.finish('finished while away');
    await sleep(80);
    expect(reopened.snapshot()?.isStreaming).toBe(false);
    reopened.dispose();
  });

  it('stops the turn when the panel closes and the user chose interrupt', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo({ closeBehavior: 'stop' }));
    await sleep(20);

    await client.send(sendInput('long task'));
    await sleep(60);
    streams[0]!.update([{ type: 'text', text: 'partial', state: 'streaming' }] as ChatMessagePart[]);
    await sleep(40);

    client.dispose();
    await sleep(400);

    expect(streams[0]!.aborted).toBe(true);
    expect(host.snapshotFor('w1:p0')?.isStreaming).toBe(false);
  });

  it('does not abandon a live turn when the same conversation reattaches', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo());
    await sleep(20);
    await client.send(sendInput('question'));
    await sleep(60);
    const conversationId = client.snapshot()!.conversationId!;

    // A StrictMode-style remount: detach and attach again in quick succession.
    client.detach(false);
    client.attach(attachInfo({ conversationId }));
    await sleep(80);

    expect(streams[0]!.aborted).toBe(false);
    expect(host.snapshotFor('w1:p0')?.isStreaming).toBe(true);
    client.dispose();
  });

  it('handles two panels independently', async () => {
    const host = createHost();
    const first = new TurnHostClient();
    const second = new TurnHostClient();
    first.attach(attachInfo({ panelId: 0 }));
    second.attach(attachInfo({ panelId: 1 }));
    await sleep(20);

    await first.send(sendInput('panel zero'));
    await second.send(sendInput('panel one'));
    await sleep(80);

    expect(streams).toHaveLength(2);
    expect(first.snapshot()!.conversationId).not.toBe(second.snapshot()!.conversationId);
    expect(host.snapshotFor('w1:p0')?.isStreaming).toBe(true);
    expect(host.snapshotFor('w1:p1')?.isStreaming).toBe(true);

    streams[0]!.finish('zero done');
    await sleep(80);
    expect(first.snapshot()?.isStreaming).toBe(false);
    expect(second.snapshot()?.isStreaming).toBe(true);

    first.dispose();
    second.dispose();
  });

  it('abandoning clears the slot conversation so the next send starts fresh', async () => {
    // The `+` regression: the panel went blank but the host kept the old id, so
    // the next message continued the conversation the user had left and the view
    // was pulled straight back to it.
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo());
    await sleep(20);

    await client.send(sendInput('hello'));
    await sleep(60);
    const conversationId = client.snapshot()!.conversationId!;
    expect(conversationId).toBeTruthy();

    await client.abandon();
    await sleep(40);

    expect(client.snapshot()?.conversationId).toBeNull();
    expect(host.debugState()[0]?.snapshot.conversationId).toBeNull();
    // The host agrees with the view: a new chat is a new chat.
    expect(client.snapshot()?.isStreaming).toBe(false);
    client.dispose();
  });

  it('release stops the turn and drops the slot for the next panel on that id', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo());
    await sleep(20);

    await client.send(sendInput('work'));
    await sleep(60);
    streams[0]!.update([{ type: 'text', text: 'half', state: 'streaming' }] as ChatMessagePart[]);
    await sleep(40);

    await client.release();
    await sleep(60);

    expect(streams[0]!.aborted).toBe(true);
    expect(host.debugState()).toEqual([]);

    // Slot ids are reused by the layout: the next panel on this id must start
    // blank, with no inherited turn.
    const next = new TurnHostClient();
    next.attach(attachInfo());
    await sleep(40);
    expect(next.snapshot()?.conversationId).toBeNull();
    expect(next.snapshot()?.isStreaming).toBe(false);

    // A detach racing the released slot must not resurrect anything.
    next.detach(false);
    await sleep(20);
    next.attach(attachInfo());
    await sleep(40);
    expect(next.snapshot()?.isStreaming).toBe(false);
    next.dispose();
  });

  it('reports a disconnected panel as invisible before the grace window ends', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo());
    await sleep(20);
    await client.send(sendInput('slow question'));
    await sleep(60);
    expect(host.debugState()[0]?.snapshot.panelVisible).toBe(true);

    // The panel closed. Whether this is a real close or a StrictMode remount is
    // still undecided for `DISCONNECT_GRACE_MS`, but the user stopped being able
    // to see the turn immediately, and `away` notifications are decided on
    // exactly that. A turn settling inside the window must not be judged watched.
    client.dispose();
    await sleep(10);
    expect(host.debugState()[0]?.snapshot.panelVisible).toBe(false);

    // The turn itself is untouched: `closePanelBehavior: 'continue'` still owns
    // the destructive decision.
    expect(host.debugState()[0]?.snapshot.isStreaming).toBe(true);
    expect(streams[0]!.aborted).toBe(false);
  });

  it('forget blanks every slot showing the deleted conversation', async () => {
    const host = createHost();
    const first = new TurnHostClient();
    first.attach(attachInfo({ panelId: 0 }));
    await sleep(20);
    await first.send(sendInput('shared'));
    await sleep(60);
    const conversationId = first.snapshot()!.conversationId!;

    // A second panel opens the same conversation (the history picker allows it).
    const second = new TurnHostClient();
    second.attach(attachInfo({ panelId: 1, conversationId }));
    await sleep(60);
    expect(second.snapshot()?.conversationId).toBe(conversationId);

    first.forget(conversationId);
    await sleep(60);

    // Both slots are blank; a turn cannot keep writing into a deleted record.
    expect(host.debugState().map((entry) => entry.snapshot.conversationId)).toEqual([null, null]);
    first.dispose();
    second.dispose();
  });

  it('shows the toolbar badge only while a turn runs without a visible panel', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo());
    await sleep(40);

    // Opening the host clears any badge left by a previous session.
    expect(badgeCounts()).toContain(0);

    await client.send(sendInput('working'));
    await sleep(60);
    // The panel is on screen, so nothing is claimed on the toolbar.
    expect(badgeCounts().filter((count) => count > 0)).toEqual([]);

    bridgeCalls.length = 0;
    client.dispose();
    await sleep(400);
    // Closed panel + running turn = exactly one background task.
    expect(badgeCounts()).toEqual([1]);

    streams[0]!.finish('done');
    await sleep(80);
    expect(badgeCounts().at(-1)).toBe(0);
  });

  it('answers stop with the queue the composer has to restore', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo());
    await sleep(20);

    await client.send(sendInput('first'));
    await sleep(60);
    await client.send(sendInput('queued behind it'));
    await sleep(40);
    expect(client.snapshot()?.queued.map((item) => item.text)).toEqual(['queued behind it']);

    const returned = await client.stop();
    expect(returned.map((item) => item.text)).toEqual(['queued behind it']);
    await sleep(60);
    expect(client.snapshot()?.isStreaming).toBe(false);
    client.dispose();
  });
});
