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
import type { ChatMessagePart } from '@/types';
import { providerWithModel } from './helpers/fixtures';

const { provider, model } = providerWithModel();

interface PendingStream {
  finish: (text?: string) => void;
  update: (parts: ChatMessagePart[]) => void;
  aborted: boolean;
}

let streams: PendingStream[] = [];

vi.mock('@/lib/ai', () => ({
  isOcrAvailable: async () => false,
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

import { badgeCounts, bridgeCalls, installHostChrome, storageData } from './helpers/turn-host-harness';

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
const { tabScope, windowScope } = await import('@/lib/platform/panel-scope');
type PanelScope = import('@/lib/platform/panel-scope').PanelScope;
const { getConversation } = await import('@/lib/conversation/store');


/**
 * The three handshakes every test in this file performs, named once.
 *
 * The waits are real timers on purpose: the host coalesces snapshots on a 32ms
 * `SNAPSHOT_INTERVAL_MS`, so a shorter wait would assert against a frame that had
 * not been published yet. Naming them keeps the magic numbers in one place and
 * makes the intent of each wait readable at the call site.
 */
const flush = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One port round-trip: `attach` → the first snapshot arrives. */
async function attach(client: InstanceType<typeof TurnHostClient>) {
  client.attach(attachInfo());
  await flush(20);
}

/** Send a turn and wait one coalescing window so the publish has happened. */
async function send(client: InstanceType<typeof TurnHostClient>, text: string) {
  await client.send(sendInput(text));
  await flush(60);
}

const attachInfo = (overrides: Partial<{
  scope: PanelScope | null;
  slot: number;
  conversationId: string | null;
  closeBehavior: 'continue' | 'stop';
  panelVisible: boolean;
}> = {}) => ({
  scope: windowScope(1) as PanelScope | null,
  slot: 0,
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

beforeEach(async () => {
  streams = [];
  storageData.clear();
  bridgeCalls.length = 0;
  await installHostChrome();
});

describe('turn host over the port protocol', () => {
  it('publishes the stream to the attached panel and persists the settled turn', async () => {
    createHost();
    const client = new TurnHostClient();
    await attach(client);

    expect(client.snapshot()).not.toBeNull();
    expect(client.snapshot()?.conversationId).toBeNull();

    const saved: Array<string | null> = [];
    client.onConversationSaved((conversationId) => saved.push(conversationId));

    await send(client, 'hello');

    expect(streams).toHaveLength(1);
    expect(client.snapshot()?.isStreaming).toBe(true);
    const conversationId = client.snapshot()?.conversationId;
    expect(conversationId).toBeTruthy();

    streams[0]!.update([{ type: 'text', text: 'par', state: 'streaming' }] as ChatMessagePart[]);
    await flush(60);
    expect(client.snapshot()?.parts).toHaveLength(1);

    streams[0]!.finish('done');
    await flush(80);

    expect(client.snapshot()?.isStreaming).toBe(false);
    expect(saved).toContain(conversationId);
    client.dispose();
  });

  it('deletes a message through the slot and removes the emptied conversation', async () => {
    createHost();
    const client = new TurnHostClient();
    await attach(client);
    await send(client, 'hello');
    streams[0]!.finish('answer');
    await flush(80);

    const conversationId = client.snapshot()!.conversationId!;
    const stored = await getConversation(conversationId);
    const userId = stored!.messages.find((message) => message.role === 'user')!.id;

    client.deleteMessage(userId);
    await flush(80);

    expect(client.snapshot()?.conversationId).toBeNull();
    expect(client.snapshot()?.appended).toHaveLength(0);
    expect(await getConversation(conversationId)).toBeNull();
    client.dispose();
  });

  it('runs a send that arrives before the slot is attached', async () => {
    // The cold-open race a right-click action hits: the panel document mounts and
    // the action is delivered before the handshake (`ensureOffscreenDocument` +
    // `attach` → first snapshot) has completed. A command posted then used to be
    // dropped on the floor — the composer cleared, no turn started, nothing logged.
    createHost();
    const client = new TurnHostClient();

    await client.send(sendInput('summarize this page'));
    await flush(20);
    expect(streams).toHaveLength(0);

    await attach(client);
    await flush(60);

    // The held action ran as soon as the slot existed.
    expect(streams).toHaveLength(1);
    expect(client.snapshot()?.isStreaming).toBe(true);
    client.dispose();
  });

  it('announces the outgoing message while the turn is still streaming', async () => {
    // The reported bug: after switching conversations, the sent message stayed
    // invisible until the turn settled, because only the end of a turn told the
    // panel to re-read the conversation.
    createHost();
    const client = new TurnHostClient();
    await attach(client);

    const saved: Array<string | null> = [];
    client.onConversationSaved((conversationId) => saved.push(conversationId));

    await client.send(sendInput('visible immediately'));
    await flush(80);

    const conversationId = client.snapshot()!.conversationId!;
    expect(client.snapshot()?.isStreaming).toBe(true);
    // The write was announced before the model finished...
    expect(saved).toContain(conversationId);
    // ...and the stored record the panel would re-read already holds the message.
    const stored = await getConversation(conversationId);
    expect(stored?.messages.at(-1)).toMatchObject({ role: 'user' });

    streams[0]!.finish('done');
    await flush(60);
    client.dispose();
  });

  it('keeps the turn running after the panel disconnects, and replays it on reattach', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    await attach(client);

    await send(client, 'long task');
    const conversationId = client.snapshot()!.conversationId!;
    streams[0]!.update([{ type: 'text', text: 'still working', state: 'streaming' }] as ChatMessagePart[]);
    await flush(60);

    // The panel goes away (document closed). Policy: keep running.
    client.dispose();
    await flush(400);

    expect(streams[0]!.aborted).toBe(false);
    const live = host.snapshotFor('w1:p0');
    expect(live?.isStreaming).toBe(true);
    expect(live?.conversationId).toBe(conversationId);

    // Reopening the panel attaches to the *same* conversation and sees the live
    // turn, without restarting it.
    const reopened = new TurnHostClient();
    reopened.attach(attachInfo({ conversationId }));
    await flush(60);

    expect(reopened.snapshot()?.isStreaming).toBe(true);
    expect(reopened.snapshot()?.conversationId).toBe(conversationId);
    expect(reopened.snapshot()?.parts[0]).toMatchObject({ text: 'still working' });
    expect(streams).toHaveLength(1);

    streams[0]!.finish('finished while away');
    await flush(80);
    expect(reopened.snapshot()?.isStreaming).toBe(false);
    reopened.dispose();
  });

  it('stops the turn when the panel closes and the user chose interrupt', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo({ closeBehavior: 'stop' }));
    await flush(20);

    await send(client, 'long task');
    streams[0]!.update([{ type: 'text', text: 'partial', state: 'streaming' }] as ChatMessagePart[]);
    await flush(40);

    client.dispose();
    await flush(400);

    expect(streams[0]!.aborted).toBe(true);
    expect(host.snapshotFor('w1:p0')?.isStreaming).toBe(false);
  });

  it('does not abandon a live turn when the same conversation reattaches', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    await attach(client);
    await send(client, 'question');
    const conversationId = client.snapshot()!.conversationId!;

    // A StrictMode-style remount: detach and attach again in quick succession.
    client.detach(false);
    client.attach(attachInfo({ conversationId }));
    await flush(80);

    expect(streams[0]!.aborted).toBe(false);
    expect(host.snapshotFor('w1:p0')?.isStreaming).toBe(true);
    client.dispose();
  });

  it('hands the slot back to the view that comes on screen, instead of leaving it mute', async () => {
    createHost();
    const onScreen = new TurnHostClient();
    onScreen.attach(attachInfo({ panelVisible: true }));
    await flush(20);
    await onScreen.send(sendInput('first'));
    await flush(60);
    const conversationId = onScreen.snapshot()!.conversationId!;

    // The document that stayed loaded while another tab was in front attaches
    // last, and the host publishes to the most recent attach. This is the state a
    // tab-owned panel can reach (`lib/platform/panel-ownership.ts`).
    const hidden = new TurnHostClient();
    hidden.attach(attachInfo({ conversationId, panelVisible: false }));
    await flush(40);
    streams[0]!.update([
      { type: 'text', text: 'while hidden', state: 'streaming' },
    ] as ChatMessagePart[]);
    await flush(60);
    expect(hidden.snapshot()?.parts[0]).toMatchObject({ text: 'while hidden' });

    // Coming back on screen re-attaches unconditionally, which is what makes the
    // view the user is looking at the one the slot publishes to again.
    onScreen.reclaim(attachInfo({ conversationId, panelVisible: true }));
    await flush(60);
    streams[0]!.update([
      { type: 'text', text: 'while on screen', state: 'streaming' },
    ] as ChatMessagePart[]);
    await flush(60);

    expect(onScreen.snapshot()?.parts[0]).toMatchObject({ text: 'while on screen' });
    // The hidden document stopped hearing about the turn the moment it lost it.
    expect(hidden.snapshot()?.parts[0]).toMatchObject({ text: 'while hidden' });

    streams[0]!.finish('done');
    await flush(60);
    onScreen.dispose();
    hidden.dispose();
  });

  it('gives each tab its own slot and keeps a tab turn alive when its panel detaches', async () => {
    const host = createHost();
    const tabA = new TurnHostClient();
    // The user chose "interrupt when the panel closes" — switching tabs must not
    // be mistaken for closing the panel.
    tabA.attach(attachInfo({ scope: tabScope(1, 11), closeBehavior: 'stop' }));
    await flush(20);
    await tabA.send(sendInput('tab A task'));
    await flush(60);
    const conversationId = tabA.snapshot()!.conversationId!;
    streams[0]!.update([
      { type: 'text', text: 'still going', state: 'streaming' },
    ] as ChatMessagePart[]);
    await flush(40);

    // Tab switch: the panel unmounts with an explicit detach, never a release.
    tabA.detachAndClose(false);
    await flush(400);

    expect(streams[0]!.aborted).toBe(false);
    expect(host.snapshotFor('w1.t11:p0')?.isStreaming).toBe(true);

    // Tab B gets a slot of its own, on a blank conversation.
    const tabB = new TurnHostClient();
    tabB.attach(attachInfo({ scope: tabScope(1, 22) }));
    await flush(60);
    expect(tabB.snapshot()?.conversationId).toBeNull();
    expect(host.snapshotFor('w1.t22:p0')?.isStreaming).toBe(false);

    // Coming back to tab A replays the live turn instead of restarting it.
    const back = new TurnHostClient();
    back.attach(attachInfo({ scope: tabScope(1, 11), conversationId }));
    await flush(80);
    expect(back.snapshot()?.isStreaming).toBe(true);
    expect(back.snapshot()?.parts[0]).toMatchObject({ text: 'still going' });
    expect(streams).toHaveLength(1);

    streams[0]!.finish('done while away');
    await flush(80);
    expect(back.snapshot()?.isStreaming).toBe(false);

    tabB.dispose();
    back.dispose();
  });

  it('adopts a background turn when its conversation is opened in another tab', async () => {
    const host = createHost();
    const closed = new TurnHostClient();
    closed.attach(attachInfo({ scope: tabScope(1, 11) }));
    await flush(20);
    await closed.send(sendInput('orphaned task'));
    await flush(60);
    const conversationId = closed.snapshot()!.conversationId!;

    // The tab is closed. Nothing detaches explicitly, so the turn is simply left
    // running in the host.
    closed.detachAndClose(false);
    await flush(360);
    expect(streams[0]!.aborted).toBe(false);

    // The user finds it in another tab's history and opens it. The turn moves
    // with the conversation instead of being duplicated or restarted — even
    // though that tab's panel is already attached to a blank chat of its own.
    const taker = new TurnHostClient();
    taker.attach(attachInfo({ scope: tabScope(1, 22) }));
    await flush(60);
    expect(taker.snapshot()?.conversationId).toBeNull();

    taker.attach(attachInfo({ scope: tabScope(1, 22), conversationId }));
    await flush(100);

    expect(taker.snapshot()?.isStreaming).toBe(true);
    expect(taker.snapshot()?.conversationId).toBe(conversationId);
    expect(streams).toHaveLength(1);
    // One owner: the slot was re-keyed, not copied.
    expect(host.snapshotFor('w1.t11:p0')).toBeNull();
    expect(host.snapshotFor('w1.t22:p0')?.conversationId).toBe(conversationId);

    streams[0]!.finish('finished in the new tab');
    await flush(80);
    expect(taker.snapshot()?.isStreaming).toBe(false);
    taker.dispose();
  });

  it('keeps a running reply when the panel switches to another conversation', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo({ scope: tabScope(1, 11) }));
    await flush(20);
    await send(client, 'long task');
    const conversationId = client.snapshot()!.conversationId!;
    streams[0]!.update([
      { type: 'text', text: 'streaming', state: 'streaming' },
    ] as ChatMessagePart[]);
    await flush(40);

    const { getBackgroundTurns } = await import('@/lib/platform/background-turns');

    // The user opens another chat from the history: same panel, same slot.
    client.attach(attachInfo({ scope: tabScope(1, 11), conversationId: null }));
    await flush(100);

    // The view moved on...
    expect(client.snapshot()?.conversationId).toBeNull();
    expect(client.snapshot()?.isStreaming).toBe(false);
    expect(host.snapshotFor('w1.t11:p0')?.isStreaming).toBe(false);
    // ...and the reply did not: it is parked, not aborted.
    expect(streams[0]!.aborted).toBe(false);
    const parked = getBackgroundTurns().filter((turn) => turn.conversationId === conversationId);
    expect(parked).toHaveLength(1);
    // `parked` is what tells a reader that going to that tab would show the wrong
    // conversation: its panel has moved on to another chat.
    expect(parked[0]).toMatchObject({ visible: false, parked: true, slot: 0 });

    // Coming back adopts the parked slot: the same stream, not a restart.
    client.attach(attachInfo({ scope: tabScope(1, 11), conversationId }));
    await flush(120);
    expect(client.snapshot()?.isStreaming).toBe(true);
    expect(client.snapshot()?.parts[0]).toMatchObject({ text: 'streaming' });
    expect(streams).toHaveLength(1);
    expect(getBackgroundTurns().filter((turn) => turn.conversationId === conversationId)).toHaveLength(1);

    streams[0]!.finish('done');
    await flush(140);
    expect(client.snapshot()?.isStreaming).toBe(false);
    expect(getBackgroundTurns().filter((turn) => turn.conversationId === conversationId)).toHaveLength(0);
    client.dispose();
  });

  it('adopts a parked conversation from another tab without blanking the tab it left', async () => {
    createHost();
    const tabA = new TurnHostClient();
    tabA.attach(attachInfo({ scope: tabScope(1, 11) }));
    await flush(20);
    await tabA.send(sendInput('long task'));
    await flush(60);
    const conversationId = tabA.snapshot()!.conversationId!;

    // Tab 11's panel moves to another chat; the pointer follows the panel (that
    // write is the panel's job in production, simulated here).
    storageData.set('session', {
      ...(storageData.get('session') ?? {}),
      'w1.t11_currentConversationId': 'another-chat',
    });
    tabA.attach(attachInfo({ scope: tabScope(1, 11), conversationId: null }));
    await flush(100);
    expect(streams[0]!.aborted).toBe(false);

    // Another tab picks the running conversation out of its history: it is
    // adopted there, mid-stream.
    const tabB = new TurnHostClient();
    tabB.attach(attachInfo({ scope: tabScope(1, 22), conversationId }));
    await flush(120);
    expect(tabB.snapshot()?.isStreaming).toBe(true);
    expect(tabB.snapshot()?.conversationId).toBe(conversationId);
    expect(streams).toHaveLength(1);

    // The tab it was parked in keeps pointing at the chat its panel is showing:
    // the adopted slot no longer owns that pointer, so adopting must not clear it.
    expect((storageData.get('session') ?? {})['w1.t11_currentConversationId']).toBe('another-chat');

    streams[0]!.finish('done');
    await flush(100);
    tabB.dispose();
  });

  it('follows the conversation across + and back, instead of stranding the view on the old slot', async () => {
    // The reported bug: send in A, `+` (A parks and keeps running), send B, then
    // travel A -> B -> A. The client kept rendering the slot it had left, so B's
    // just-sent row appeared at the bottom of A.
    createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo({ scope: tabScope(1, 11) }));
    await flush(20);

    await client.send(sendInput('A-text'));
    await flush(70);
    const conversationA = client.snapshot()!.conversationId!;

    // `+`: A is parked and keeps streaming; the panel gets a blank slot.
    client.attach(attachInfo({ scope: tabScope(1, 11), conversationId: null }));
    await flush(70);
    expect(client.snapshot()?.conversationId).toBeNull();

    await client.send(sendInput('B-text'));
    await flush(70);
    const conversationB = client.snapshot()!.conversationId!;
    expect(conversationB).not.toBe(conversationA);
    const texts = () =>
      (client.snapshot()?.appended ?? []).map(
        (m) => (m.parts?.[0] ?? {}) as { text?: string },
      );

    // Back to A: two slots are in play now, and A's own sequence is behind B's.
    // Comparing bare sequence numbers dropped this snapshot on the floor.
    client.attach(attachInfo({ scope: tabScope(1, 11), conversationId: conversationA }));
    await flush(90);
    expect(client.snapshot()?.conversationId).toBe(conversationA);
    expect(texts().map((p) => p.text)).not.toContain('B-text');

    // Back to B, then A again once both replies have settled.
    client.attach(attachInfo({ scope: tabScope(1, 11), conversationId: conversationB }));
    await flush(90);
    expect(client.snapshot()?.conversationId).toBe(conversationB);

    streams[0]!.finish('A-reply');
    streams[1]!.finish('B-reply');
    await flush(120);
    client.attach(attachInfo({ scope: tabScope(1, 11), conversationId: conversationA }));
    await flush(120);
    expect(client.snapshot()?.conversationId).toBe(conversationA);
    expect(client.snapshot()?.isStreaming).toBe(false);

    // And the records never crossed: A holds A's messages, B holds B's.
    const storedA = await getConversation(conversationA);
    const storedB = await getConversation(conversationB);
    const firstText = (row: { parts: unknown[] } | undefined) =>
      (row?.parts[0] as { text?: string } | undefined)?.text;
    expect(storedA?.messages.map((m) => firstText(m as { parts: unknown[] }))).toEqual([
      'A-text',
      'A-reply',
    ]);
    expect(storedB?.messages.map((m) => firstText(m as { parts: unknown[] }))).toEqual([
      'B-text',
      'B-reply',
    ]);
    client.dispose();
  });

  it('detaches before it disconnects, so the ordering cannot read as a closed panel', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    // "Interrupt when the panel closes" — the policy a mis-ordered disconnect
    // would apply to a turn the user only navigated away from.
    client.attach(attachInfo({ closeBehavior: 'stop' }));
    await flush(20);
    await send(client, 'long task');

    client.detachAndClose(false);

    // The 300 ms fallback never gets a chance: the detach is answered, and the
    // disconnect happens after that. A few event-loop turns is all it takes.
    await flush(40);
    expect(host.debugState()[0]?.attached).toBe(false);
    expect(streams[0]!.aborted).toBe(false);

    await flush(400);
    expect(streams[0]!.aborted).toBe(false);
    expect(host.snapshotFor('w1:p0')?.isStreaming).toBe(true);

    streams[0]!.finish('done');
    await flush(80);
  });

  it('keeps the badge count and the published running list in step', async () => {
    // The toolbar count and the history list's dots are two views of one
    // collection; this is the assertion that they cannot drift.
    createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo({ scope: tabScope(1, 11) }));
    await flush(20);
    await client.send(sendInput('visible work'));
    await flush(70);

    const { getBackgroundTurns } = await import('@/lib/platform/background-turns');
    // Watched: `background` mode keeps it off the badge, but the list still reports
    // it (the panel may want to mark it elsewhere).
    expect(badgeCounts().at(-1)).toBe(0);
    expect(getBackgroundTurns()).toHaveLength(1);

    // Parked after switching chats: it becomes background work, so the badge
    // counts it and the list marks it parked.
    await client.select(null);
    await flush(80);
    expect(badgeCounts().at(-1)).toBe(1);
    expect(getBackgroundTurns()).toMatchObject([{ parked: true, visible: false }]);

    // Settling clears both.
    streams[0]!.finish('done');
    await flush(140);
    expect(badgeCounts().at(-1)).toBe(0);
    expect(getBackgroundTurns()).toHaveLength(0);
    client.dispose();
  });

  it('distinguishes a parked slot from an orphaned one', async () => {
    // Parked: reachable — adoption can take it back (a `+` on a running chat).
    // Orphaned: a *working* slot displaced by an adoption, which nothing can reach.
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo({ scope: tabScope(1, 11) }));
    await flush(20);
    await client.send(sendInput('A-text'));
    await flush(70);
    const conversationA = client.snapshot()!.conversationId!;

    // `+`: A parks, the panel gets a blank slot, B starts there.
    client.attach(attachInfo({ scope: tabScope(1, 11), conversationId: null }));
    await flush(70);
    await client.send(sendInput('B-text'));
    await flush(70);
    expect(host.debugBackground()).toMatchObject({ parked: 1, orphaned: 0, running: 2 });

    // Back to A: the parked slot is adopted, and the still-working B slot is
    // retired out of the way — that one is orphaned.
    client.attach(attachInfo({ scope: tabScope(1, 11), conversationId: conversationA }));
    await flush(100);
    expect(host.debugBackground()).toMatchObject({ parked: 1, orphaned: 1, running: 2 });

    streams[0]!.finish('A-reply');
    streams[1]!.finish('B-reply');
    await flush(120);
    client.dispose();
  });

  it('publishes background turns so another panel can find them', async () => {
    const host = createHost();
    const tabA = new TurnHostClient();
    tabA.attach(attachInfo({ scope: tabScope(1, 11) }));
    await flush(20);
    await tabA.send(sendInput('background work'));
    await flush(60);
    const conversationId = tabA.snapshot()!.conversationId!;
    tabA.detachAndClose(false);
    await flush(360);

    const { getBackgroundTurns } = await import('@/lib/platform/background-turns');
    const tabB = new TurnHostClient();
    tabB.attach(attachInfo({ scope: tabScope(1, 22) }));
    await flush(80);

    const running = getBackgroundTurns();
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({
      conversationId,
      // The panel was closed, not merely hidden: the tab exists and still points
      // at the conversation, but nothing would render it there any more.
      attached: false,
      visible: false,
      parked: false,
      scope: { windowId: 1, tabId: 11 },
      slot: 0,
    });
    expect(host.snapshotFor('w1.t11:p0')?.isStreaming).toBe(true);

    streams[0]!.finish('done');
    await flush(120);
    expect(getBackgroundTurns()).toHaveLength(0);
    tabB.dispose();
  });

  it('reports a hidden panel as attached until it goes away', async () => {
    // The distinction only `attached` carries: the panel of tab 11 was never on
    // screen (Chrome shows one surface per window), so closing it moves neither
    // `visible` nor `parked`. What changed is that activating tab 11 no longer
    // restores the reply — the fact the history list's jump policy reads, and the
    // one thing a detached-but-unparked slot used to look identical to a hidden
    // one about.
    createHost();
    const tabA = new TurnHostClient();
    tabA.attach(attachInfo({ scope: tabScope(1, 11), panelVisible: false }));
    await flush(20);
    await tabA.send(sendInput('hidden work'));
    await flush(60);
    const conversationId = tabA.snapshot()!.conversationId!;

    const tabB = new TurnHostClient();
    tabB.attach(attachInfo({ scope: tabScope(1, 22), panelVisible: false }));
    await flush(80);

    const { getBackgroundTurns } = await import('@/lib/platform/background-turns');
    expect(getBackgroundTurns()).toMatchObject([
      { conversationId, attached: true, visible: false, parked: false },
    ]);

    tabA.dispose();
    await flush(80);
    expect(getBackgroundTurns()).toMatchObject([
      { conversationId, attached: false, visible: false, parked: false },
    ]);

    streams[0]!.finish('done');
    await flush(120);
    expect(getBackgroundTurns()).toHaveLength(0);
    tabB.dispose();
  });

  it('handles two panels independently', async () => {
    const host = createHost();
    const first = new TurnHostClient();
    const second = new TurnHostClient();
    first.attach(attachInfo({ slot: 0 }));
    second.attach(attachInfo({ slot: 1 }));
    await flush(20);

    await first.send(sendInput('panel zero'));
    await second.send(sendInput('panel one'));
    await flush(80);

    expect(streams).toHaveLength(2);
    expect(first.snapshot()!.conversationId).not.toBe(second.snapshot()!.conversationId);
    expect(host.snapshotFor('w1:p0')?.isStreaming).toBe(true);
    expect(host.snapshotFor('w1:p1')?.isStreaming).toBe(true);

    streams[0]!.finish('zero done');
    await flush(80);
    expect(first.snapshot()?.isStreaming).toBe(false);
    expect(second.snapshot()?.isStreaming).toBe(true);

    first.dispose();
    second.dispose();
  });

  it('switching to a new chat clears the slot conversation so the next send starts fresh', async () => {
    // The `+` regression: the panel went blank but the host kept the old id, so
    // the next message continued the conversation the user had left and the view
    // was pulled straight back to it. (The wire command is `select`, not a
    // dedicated "abandon": leaving a conversation is a switch, and it parks a
    // running reply instead of stopping one.)
    const host = createHost();
    const client = new TurnHostClient();
    await attach(client);

    await send(client, 'hello');
    const conversationId = client.snapshot()!.conversationId!;
    expect(conversationId).toBeTruthy();

    await client.select(null);
    await flush(40);

    expect(client.snapshot()?.conversationId).toBeNull();
    // The host agrees with the view: a new chat is a new chat.
    expect(host.snapshotFor('w1:p0')?.conversationId).toBeNull();
    expect(client.snapshot()?.isStreaming).toBe(false);
    // The reply that was running is parked, not lost — the view simply moved on.
    // Parked is not orphaned: adoption can still reach it.
    expect(host.debugBackground()).toMatchObject({ parked: 1, running: 1, orphaned: 0 });
    client.dispose();
  });

  it('keeps the turn running when a column is closed, and frees the slot id', async () => {
    // Closing a column is `+` in another shape: the *id* goes back to the layout,
    // the reply does not stop. The two must not be confused, which is exactly why
    // the command is `park` and no longer `release`.
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo());
    // The column that stays on screen: it has to learn about the closed one, which
    // is what the running list and the badge are published to.
    const sibling = new TurnHostClient();
    sibling.attach(attachInfo({ slot: 1 }));
    await flush(30);

    await send(client, 'work');
    const conversationId = client.snapshot()!.conversationId!;
    streams[0]!.update([{ type: 'text', text: 'half', state: 'streaming' }] as ChatMessagePart[]);
    await flush(40);

    client.park();
    await flush(80);

    // The answer survives, and the slot is reported as parked background work.
    expect(streams[0]!.aborted).toBe(false);
    expect(host.snapshotFor('w1:p0')).toBeNull();
    expect(host.debugBackground()).toMatchObject({ parked: 1, orphaned: 0, running: 1 });
    const { getBackgroundTurns } = await import('@/lib/platform/background-turns');
    expect(getBackgroundTurns()).toMatchObject([
      { conversationId, visible: false, parked: true },
    ]);
    expect(badgeCounts().at(-1)).toBe(1);

    // Slot ids are reused by the layout: the next panel on this id must start
    // blank, with no inherited turn — and must not disturb the parked one.
    const next = new TurnHostClient();
    next.attach(attachInfo());
    await flush(60);
    expect(next.snapshot()?.conversationId).toBeNull();
    expect(next.snapshot()?.isStreaming).toBe(false);
    expect(host.debugBackground()).toMatchObject({ parked: 1, running: 1 });

    // The turn still finishes and persists, with nobody watching it.
    streams[0]!.finish('parked reply');
    await flush(160);
    expect(getBackgroundTurns()).toHaveLength(0);
    const stored = await getConversation(conversationId);
    expect(stored?.messages.at(-1)?.interrupted).toBeUndefined();
    next.dispose();
    sibling.dispose();
  });

  it('adopts a parked column back mid-stream when its conversation is reopened', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    await attach(client);

    await send(client, 'work');
    const conversationId = client.snapshot()!.conversationId!;
    streams[0]!.update([{ type: 'text', text: 'half', state: 'streaming' }] as ChatMessagePart[]);
    await flush(40);

    client.park();
    await flush(80);
    expect(streams[0]!.aborted).toBe(false);

    // The user opens the same conversation again (history, or a new column routed
    // to it). The parked slot is re-keyed onto this view instead of a second turn
    // starting over one record.
    const reopened = new TurnHostClient();
    reopened.attach(attachInfo({ conversationId }));
    await flush(80);

    expect(reopened.snapshot()?.conversationId).toBe(conversationId);
    expect(reopened.snapshot()?.isStreaming).toBe(true);
    expect(host.debugBackground()).toMatchObject({ parked: 0, running: 1 });
    expect(host.snapshotFor('w1:p0')?.isStreaming).toBe(true);
    reopened.dispose();
  });

  it('resumes the same slot when a narrowed panel comes back', async () => {
    // A panel that does not fit is unmounted, which is a *detached view*: the slot
    // waits at its key and the reply keeps streaming, so widening the panel lands
    // in the middle of it instead of on an `interrupted` truncation.
    const host = createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo({ slot: 1 }));
    await flush(20);

    await send(client, 'work');
    const conversationId = client.snapshot()!.conversationId!;
    streams[0]!.update([{ type: 'text', text: 'half', state: 'streaming' }] as ChatMessagePart[]);
    await flush(40);

    client.detachAndClose(false);
    await flush(360);

    expect(streams[0]!.aborted).toBe(false);
    expect(host.snapshotFor('w1:p1')?.isStreaming).toBe(true);
    // Detached, not parked: the slot still owns this window's pointer, which is
    // what tells the panel to restore *it* when the width returns.
    expect(host.debugBackground()).toMatchObject({ parked: 0, running: 1 });

    const back = new TurnHostClient();
    back.attach(attachInfo({ slot: 1, conversationId }));
    await flush(80);

    expect(back.snapshot()?.conversationId).toBe(conversationId);
    expect(back.snapshot()?.isStreaming).toBe(true);

    streams[0]!.finish('the rest of it');
    await flush(160);
    const stored = await getConversation(conversationId);
    expect(stored?.messages.at(-1)?.interrupted).toBeUndefined();
    expect(back.snapshot()?.isStreaming).toBe(false);
    back.dispose();
  });

  it('reports a disconnected panel as invisible before the grace window ends', async () => {
    const host = createHost();
    const client = new TurnHostClient();
    await attach(client);
    await send(client, 'slow question');
    expect(host.debugState()[0]?.attached).toBe(true);

    // The panel closed. Whether this is a real close or a StrictMode remount is
    // still undecided for `DISCONNECT_GRACE_MS`, but the user stopped being able
    // to see the turn immediately, and `away` notifications are decided on
    // exactly that. A turn settling inside the window must not be judged watched.
    client.dispose();
    await flush(10);
    // The snapshot stopped carrying a copy of this fact: the host owns it and
    // reports it on `host-state` (`visible`), which the badge and the completion
    // notification both read.
    expect(host.debugState()[0]?.attached).toBe(false);
    expect(badgeCounts().at(-1)).toBe(1);

    // The turn itself is untouched: `closePanelBehavior: 'continue'` still owns
    // the destructive decision.
    expect(host.debugState()[0]?.snapshot.isStreaming).toBe(true);
    expect(streams[0]!.aborted).toBe(false);
  });

  it('hands a held conversation to the panel that opens it, never duplicating it', async () => {
    // A conversation has one writer: `saveConversation` replaces the whole record,
    // so two slots on it erase each other's messages. The race — both panels opening
    // it before either saw the other — is resolved by a takeover.
    const host = createHost();
    const first = new TurnHostClient();
    first.attach(attachInfo({ slot: 0 }));
    await flush(20);
    await first.send(sendInput('shared'));
    await flush(60);
    const conversationId = first.snapshot()!.conversationId!;

    const taken: string[] = [];
    first.onConversationTaken?.((id) => taken.push(id));

    const second = new TurnHostClient();
    second.attach(attachInfo({ slot: 1, conversationId }));
    await flush(80);

    // One slot holds it — the taker's — and the loser was told to move on. The
    // loser has no binding at all until it re-attaches, which is what makes a second
    // writer impossible rather than merely unlikely.
    expect(second.snapshot()?.conversationId).toBe(conversationId);
    const holders = host.debugState().filter((e) => e.attached);
    expect(holders).toHaveLength(1);
    expect(holders[0]?.key).toBe('w1:p1');
    expect(holders[0]?.snapshot.conversationId).toBe(conversationId);
    expect(taken).toEqual([conversationId]);

    // `forget` from the panel that still holds it blanks that slot.
    second.forget(conversationId);
    await flush(80);
    expect(host.snapshotFor('w1:p1')?.conversationId).toBeNull();
    first.dispose();
    second.dispose();
  });

  it('shows the toolbar badge only while a turn runs without a visible panel', async () => {
    createHost();
    const client = new TurnHostClient();
    client.attach(attachInfo());
    await flush(40);

    // Opening the host clears any badge left by a previous session.
    expect(badgeCounts()).toContain(0);

    await send(client, 'working');
    // The panel is on screen, so nothing is claimed on the toolbar.
    expect(badgeCounts().filter((count) => count > 0)).toEqual([]);

    bridgeCalls.length = 0;
    client.dispose();
    await flush(400);
    // Closed panel + running turn = exactly one background task.
    expect(badgeCounts()).toEqual([1]);

    streams[0]!.finish('done');
    await flush(80);
    expect(badgeCounts().at(-1)).toBe(0);
  });

  it('answers stop with the queue the composer has to restore', async () => {
    createHost();
    const client = new TurnHostClient();
    await attach(client);

    await send(client, 'first');
    await client.send(sendInput('queued behind it'));
    // One coalescing window (32 ms) plus slack: under parallel test load a 40 ms
    // wait leaves too little margin and reads as a product flake.
    await flush(90);
    expect(client.snapshot()?.queued.map((item) => item.text)).toEqual(['queued behind it']);

    const returned = await client.stop();
    expect(returned.map((item) => item.text)).toEqual(['queued behind it']);
    await flush(60);
    expect(client.snapshot()?.isStreaming).toBe(false);
    client.dispose();
  });
});
