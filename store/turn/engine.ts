/**
 * The turn engine the panel talks to.
 *
 * Two implementations, one contract:
 *
 * - {@link TurnHostClient} (`./host-client`) — the production path: a Port to the
 *   offscreen host, which owns the turn and keeps it running while the panel is
 *   closed.
 * - {@link InlineTurnEngine} — the same `TurnSlot` driven directly in this
 *   document. It is what runs in browsers without an offscreen document
 *   (Firefox) and in tests, where keeping the historical "turn lives with the
 *   panel" behaviour is both correct and far easier to assert.
 *
 * Everything above this line is transport-agnostic: the hook renders snapshots
 * and forwards commands, so both engines produce the same UI, the same queue
 * semantics and the same retry/compaction behaviour.
 */

import type { ClosePanelBehavior } from '@/lib/settings/close-panel';
import type { PanelScope } from '@/lib/platform/panel-scope';
import type { SlotSnapshot, TurnModelSelection } from '@/lib/turn-host/protocol';
import { TurnSlot } from './slot';
import type { CompactionNotice, Conversation, ModelConfig, ProviderConfig, QueuedUserInput } from '@/types';

/**
 * Where a panel is, and how it wants its turn treated when it goes away.
 *
 * `scope` identifies the slot in the host's table: a window, or one tab. `null`
 * is only used by the inline engine's callers before the document resolved its
 * window; the hosted client always attaches with a resolved scope.
 */
export interface AttachInfo {
  scope: PanelScope | null;
  slot: number;
  conversationId: string | null;
  closeBehavior: ClosePanelBehavior;
  panelVisible: boolean;
}

export interface SlotSendInput extends TurnModelSelection {
  content: QueuedUserInput;
  busySend: Parameters<TurnSlot['send']>[0]['busySend'];
}

export interface TurnEngine {
  /** The newest snapshot, or `null` before the first attach reply. */
  snapshot(): SlotSnapshot | null;
  subscribe(listener: () => void): () => void;
  onNotice(listener: (notice: CompactionNotice) => void): () => void;
  onConversationSaved(listener: (conversationId: string | null) => void): () => void;
  onConversation(listener: (conversationId: string | null) => void): () => void;
  /** Another panel took this slot's conversation (a race); the view must move on. */
  onConversationTaken?(listener: (conversationId: string) => void): () => void;
  /**
   * Bind this view to its slot.
   *
   * Converges rather than replays: the same identity (scope, slot, conversation,
   * close behaviour) is not re-sent, because only visibility actually changed.
   */
  attach(info: AttachInfo): void;
  /**
   * Bind this view to its slot *unconditionally* — the way back onto the screen.
   *
   * A tab-owned panel document stays alive while its tab is in front of somebody
   * else (`lib/platform/panel-ownership.ts`), so two documents can name the same
   * `(scope, slot)`. Attaching is what gives the slot to the view that did it, and
   * `attach` alone would be folded into a visibility update when only visibility
   * changed — leaving the document the user is looking at mute. This is the one
   * caller that has to say "I am the one on screen now" and be believed.
   */
  reclaim(info: AttachInfo): void;
  detach(interrupt: boolean): void;
  /**
   * The view is gone for good: detach, then drop the connection.
   *
   * Used whenever a mounted panel stops being mounted but its slot is not being
   * given up: the scope moved to another tab, or the layout took the column off
   * screen (the window got narrower). A turn that was running **keeps running** in
   * the host, and the panel re-attaches to the same key when it comes back, so the
   * reply is still there — mid-stream, not restarted.
   *
   * The host has to hear the detach *before* the port disappears, because a bare
   * disconnect is indistinguishable from a closed panel and would apply
   * `closePanelBehavior` to a turn the user only navigated away from. Chrome
   * delivers port messages asynchronously, so the engine decides how to sequence
   * the two.
   *
   * The inline engine cannot honour that promise — its slot lives in this
   * document — so it abandons there (see its implementation).
   */
  detachAndClose(interrupt: boolean): void;
  setVisible(visible: boolean): void;
  select(conversationId: string | null, conversation?: Conversation | null): void;
  send(input: SlotSendInput): Promise<void>;
  stop(): Promise<QueuedUserInput[]>;
  /**
   * Close this column for good: give up the slot id, keep the turn.
   *
   * The slot key has to go — the layout recycles slot ids, and a surviving turn
   * would be inherited by the next panel that lands on this id — but the reply
   * itself is not cancelled. It is parked: the badge and the running dot track it,
   * and opening the conversation again adopts it back mid-stream. That is the same
   * rule `+` follows, and it is deliberately the same machinery.
   *
   * The inline engine has no host to park in: its "slot" dies with the component,
   * so it abandons instead.
   */
  park(): void;
  retry(payload: { provider: ProviderConfig; model: ModelConfig }): void;
  compact(payload: { provider: ProviderConfig; model: ModelConfig }): void;
  enqueue(content: QueuedUserInput): void;
  dequeue(id: string): Promise<QueuedUserInput | null>;
  regenerate(messageId: string, payload: { provider: ProviderConfig; model: ModelConfig }): void;
  /** Remove one message and everything after it; the slot owns the transcript edit. */
  deleteMessage(messageId: string): void;
  forgetAll(): void;
  forget(conversationId: string): void;
  dispose(): void;
}

/** Conversation persistence the inline engine writes through. */
interface InlineEnginePorts {
  save(conversation: Conversation, options?: { create?: boolean }): Promise<Conversation | null>;
  remove(conversationId: string): Promise<void>;
  saveDraft(conversation: Conversation): Promise<void>;
  open(conversation: Conversation | null): Promise<void>;
  load(conversationId: string): Promise<Conversation | null>;
}

/**
 * A turn that runs in the panel document, exactly as it always did.
 *
 * Used when the platform has no offscreen document and by the test suite. The
 * slot is identical to the host's, which is the point: the interesting
 * behaviour — busy-send, queue draining, retry/resume, compaction — is covered
 * once, in whichever engine the environment can run.
 */
export class InlineTurnEngine implements TurnEngine {
  private readonly slot: TurnSlot;
  private value: SlotSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly noticeListeners = new Set<(notice: CompactionNotice) => void>();
  private readonly savedListeners = new Set<(conversationId: string | null) => void>();
  private readonly conversationListeners = new Set<(conversationId: string | null) => void>();
  private visible = true;
  /** Abandoned for good: a late `attach` must not resurrect the slot. */
  private abandoned = false;

  constructor(private readonly ports: InlineEnginePorts) {
    this.slot = new TurnSlot({
      publish: (snapshot) => {
        this.value = snapshot;
        for (const listener of [...this.listeners]) listener();
      },
      notice: (notice) => {
        for (const listener of [...this.noticeListeners]) listener(notice);
      },
      conversationSaved: (conversationId) => {
        for (const listener of [...this.savedListeners]) listener(conversationId);
      },
      conversation: (conversationId) => {
        for (const listener of [...this.conversationListeners]) listener(conversationId);
      },
      save: async (conversation, options) => {
        const stored = await this.ports.save(conversation, options);
        if (stored) this.slot.noteSaved(stored);
      },
      remove: (conversationId) => this.ports.remove(conversationId),
      saveDraft: (conversation) => this.ports.saveDraft(conversation),
      open: async (conversation) => {
        this.slot.adoptConversation(conversation);
        await this.ports.open(conversation);
      },
      load: (conversationId) => this.ports.load(conversationId),
      isPanelVisible: () => this.visible,
    });
    this.value = this.slot.snapshot;
  }

  snapshot(): SlotSnapshot | null {
    return this.value;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onNotice(listener: (notice: CompactionNotice) => void): () => void {
    this.noticeListeners.add(listener);
    return () => {
      this.noticeListeners.delete(listener);
    };
  }

  onConversationSaved(listener: (conversationId: string | null) => void): () => void {
    this.savedListeners.add(listener);
    return () => {
      this.savedListeners.delete(listener);
    };
  }

  onConversation(listener: (conversationId: string | null) => void): () => void {
    this.conversationListeners.add(listener);
    return () => {
      this.conversationListeners.delete(listener);
    };
  }

  attach(info: AttachInfo): void {
    if (this.abandoned) return;
    this.visible = info.panelVisible;
    this.slot.setPanelVisible(info.panelVisible);
    // `select` abandons the outgoing conversation itself, silently. There is no
    // host here to park a running reply in, so leaving a conversation still stops
    // it — the one thing the hosted engine does differently.
    if (info.conversationId !== this.slot.currentConversationId) {
      this.slot.select(info.conversationId, null);
    }
  }

  /**
   * The same thing as {@link attach} here: this slot lives in this document, so
   * there is no second view to take it away from.
   */
  reclaim(info: AttachInfo): void {
    this.attach(info);
  }

  detach(interrupt: boolean): void {
    this.visible = false;
    this.slot.setPanelVisible(false);
    if (interrupt) this.slot.stop();
  }

  detachAndClose(_interrupt: boolean): void {
    // The inline slot lives in this document, so a view that is gone for good has
    // nobody to hand the turn to. Keeping it would leak a slot that later writes
    // the same conversation record as the panel that comes back — two writers — so
    // it is abandoned here. This is the one place the two engines differ; it is a
    // platform capability, not a policy (see `doc/panel-scope.md`).
    this.park();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.slot.setPanelVisible(visible);
  }

  select(conversationId: string | null, conversation: Conversation | null = null): void {
    // Silent: the `select` right below is the notification the view should follow,
    // and an intermediate "no conversation" makes it drop back to a blank chat.
    if (conversationId !== this.slot.currentConversationId) {
      this.slot.releaseConversation();
    }
    this.slot.select(conversationId, conversation);
  }

  async send(input: SlotSendInput): Promise<void> {
    await this.slot.send(input);
  }

  async stop(): Promise<QueuedUserInput[]> {
    return this.slot.stop();
  }

  park(): void {
    // Nothing outlives this document, and a slot left running behind an unmounted
    // panel would checkpoint the same conversation as the next panel on its id.
    // Queued messages go with the turn: there is no host slot to keep them in and
    // no mounted panel to hand them back to.
    this.abandoned = true;
    const dropped = this.slot.abandon();
    if (dropped.length > 0) {
      console.info(
        '[Lumo] Discarded queued messages: this platform cannot park a turn.',
        dropped.length,
      );
    }
  }

  retry(payload: { provider: ProviderConfig; model: ModelConfig }): void {
    this.slot.retry(payload);
  }

  compact(payload: { provider: ProviderConfig; model: ModelConfig }): void {
    this.slot.compact(payload);
  }

  enqueue(content: QueuedUserInput): void {
    this.slot.enqueue(content);
  }

  async dequeue(id: string): Promise<QueuedUserInput | null> {
    return this.slot.dequeue(id);
  }

  regenerate(
    messageId: string,
    payload: { provider: ProviderConfig; model: ModelConfig },
  ): void {
    this.slot.regenerate(messageId, payload);
  }

  deleteMessage(messageId: string): void {
    this.slot.deleteMessage(messageId);
  }

  forget(conversationId: string): void {
    this.slot.forget(conversationId);
  }

  forgetAll(): void {
    // A single inline slot owns the only turn in this document.
    this.slot.abandon();
    this.slot.select(null);
  }

  dispose(): void {
    this.slot.dispose();
    this.listeners.clear();
    this.noticeListeners.clear();
    this.savedListeners.clear();
    this.conversationListeners.clear();
  }
}
