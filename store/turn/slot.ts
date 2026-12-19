/**
 * One panel slot's assistant turns.
 *
 * This is the lifecycle that used to live in `useChatStream`: the queue, the
 * busy-send policy, retries, manual compaction, regeneration, and the runner's
 * lifetime. It is deliberately free of React *and* of any transport: the same
 * class backs the offscreen turn host (published as snapshots over a Port) and
 * the in-document fallback (published into React state), which is what keeps the
 * two paths from drifting.
 *
 * Dependencies arrive as {@link SlotPorts}: persistence, conversation loads and
 * the publish/notice/settle signals. Everything the slot decides on its own is
 * policy; everything it reads from the browser goes through those ports.
 *
 * The reducer is the only place streaming state changes. The slot applies the
 * runner's `SlotTransition`s and publishes the resulting state, exactly as the
 * hook did — the difference is *who* holds the state, not how it changes.
 */

import { v4 as uuidv4 } from 'uuid';
import { generateCompactionSummary, type ResumeState } from '@/lib/ai';
import { compactTurn } from '@/lib/ai/turn-compaction';
import { deriveConversationTitle } from '@/lib/conversation/title';
import { buildUserMessage } from '@/lib/conversation/user-message';
import { upsertMessages, type AssistantTurn } from '@/lib/conversation/turn';
import { classifyError, toError } from '@/lib/ai/provider-error';
import type { BusySendBehavior } from '@/lib/settings/busy-send';
import type { SlotSnapshot, TurnModelSelection } from '@/lib/turn-host/protocol';
import {
  initialStreamState,
  streamReducer,
  type SlotTransition,
  type StreamState,
} from '@/store/stream-machine';
import { TurnRunner, type TurnRunnerInput } from '@/store/turn/runner';
import { storage } from '@/lib/platform/storage';
import type { TurnNotificationTarget } from '@/lib/shared/turn-notification-id';
import type {
  ChatMessage,
  ChatMessageVariant,
  CompactionNotice,
  Conversation,
  ModelConfig,
  ProviderConfig,
  QueuedUserInput,
} from '@/types';

export interface SlotPorts {
  /** Publish a complete, already `seq`-stamped snapshot. */
  publish(snapshot: SlotSnapshot): void;
  /** A transient compaction banner for the view to show. */
  notice(notice: CompactionNotice): void;
  /** A conversation record was written; the view should re-read it. */
  conversationSaved(conversationId: string | null): void;
  /** The slot adopted another conversation; the view should follow it. */
  conversation(conversationId: string | null): void;
  save(conversation: Conversation, options?: { create?: boolean }): Promise<void>;
  /** Delete a conversation record; used when its last message is removed. */
  remove(conversationId: string): Promise<void>;
  saveDraft(conversation: Conversation): Promise<void>;
  open(conversation: Conversation): Promise<void>;
  load(conversationId: string): Promise<Conversation | null>;
  /** Whether the panel showing this slot is on screen. */
  isPanelVisible(): boolean;
  /**
   * Where this slot's reply can be found again, for the completion notification.
   *
   * `null` when the runtime cannot name a window/tab (the inline engine): the
   * notification is then created under the bare id, as before.
   */
  notificationTarget?(): TurnNotificationTarget | null;
  /**
   * Default tab for page tools, when the panel is tab-scoped.
   *
   * Read per turn rather than captured at construction: the same slot can be
   * re-bound to another scope, and the next turn must follow the new one.
   */
  targetTabId?(): number | undefined;
}

/** What `send` needs, resolved by the panel before the port hop. */
export interface SlotSendInput extends TurnModelSelection {
  content: QueuedUserInput;
  busySend: BusySendBehavior;
}

export class TurnSlot {
  private stream: StreamState = initialStreamState;
  private queued: QueuedUserInput[] = [];
  /** This slot's identity on the wire; a re-keyed slot keeps it, a new one differs. */
  readonly id = uuidv4();
  private seq = 0;
  private conversationId: string | null = null;
  /** Last known record of {@link conversationId}, for sends that need it back. */
  private conversation: Conversation | null = null;
  private runner: TurnRunner | null = null;
  private resume: ResumeState | null = null;
  private turn: AssistantTurn | null = null;
  /** A Stop that landed before a runner existed (during the pre-flight save). */
  private stopRequested = false;
  /** Selection remembered for messages that are delivered later by the drain. */
  private sendContext: TurnModelSelection | null = null;
  private compactAbort: AbortController | null = null;
  private delivering = false;
  private disposed = false;
  private panelVisibleFlag = true;
  /**
   * Rows this slot has appended that the panel's copy may not have read back yet.
   *
   * The write is durable but the read is asynchronous, and the view must not show
   * a stale checkpoint (or miss a just-sent message) while it waits. Everything
   * here is keyed by message id, so applying it twice — or after the record
   * catches up — changes nothing.
   */
  private appended: ChatMessage[] = [];

  /**
   * The last published snapshot.
   *
   * Built once per change instead of once per read: the host's publisher and its
   * attach replay both read it, and during streaming that is per token.
   */
  private cached: SlotSnapshot;

  /**
   * @param startSeq Snapshot sequence to continue from.
   *
   * A slot that replaces another one on the same view (the host parks a running
   * conversation and gives the panel a fresh slot) must not restart the sequence
   * at zero: the client drops any snapshot older than the one it holds, so it
   * would never see the new slot at all.
   */
  constructor(private readonly ports: SlotPorts, startSeq = 0) {
    this.seq = startSeq;
    this.cached = this.buildSnapshot();
  }

  /** The conversation this slot currently shows. */
  get currentConversationId(): string | null {
    return this.conversationId;
  }

  /** Whether the panel showing this slot is on screen. */
  get panelVisible(): boolean {
    return this.panelVisibleFlag;
  }

  get snapshot(): SlotSnapshot {
    return this.cached;
  }

  private buildSnapshot(): SlotSnapshot {
    return {
      instanceId: this.id,
      seq: this.seq,
      conversationId: this.conversationId,
      isStreaming: this.stream.isStreaming,
      isCompacting: this.stream.isCompacting,
      isRetrying: this.stream.isRetrying,
      retryAttempt: this.stream.retryAttempt,
      turn: this.stream.turn,
      parts: this.stream.parts,
      liveUsage: this.stream.liveUsage,
      liveMetrics: this.stream.liveMetrics,
      error: this.stream.error,
      queued: this.queued,
      appended: this.appended,
    };
  }

  /** Publish the current state (and make it the snapshot readers get). */
  publish(): void {
    this.seq += 1;
    this.cached = this.buildSnapshot();
    this.ports.publish(this.cached);
  }

  setPanelVisible(visible: boolean): void {
    if (this.panelVisibleFlag === visible) return;
    this.panelVisibleFlag = visible;
    // Visibility is part of the snapshot; a client that stayed attached needs to
    // see the change so its own `panelVisible`-derived UI stays truthful.
    this.publish();
  }

  /**
   * Adopt the conversation the panel is showing.
   *
   * Selecting the conversation the slot is already on is a no-op — that is what
   * makes re-opening a panel mid-turn attach instead of restart. Anything else
   * abandons the slot's turn (the panel already returned its queue to the
   * composer, see `abandon`).
   */
  select(conversationId: string | null, conversation: Conversation | null = null): void {
    if (conversationId === this.conversationId) {
      if (conversation) this.conversation = conversation;
      return;
    }
    if (this.runner) {
      void this.runner.flush();
      this.runner.abort();
      this.runner = null;
    }
    this.compactAbort?.abort();
    this.compactAbort = null;
    this.resume = null;
    this.turn = null;
    this.conversationId = conversationId;
    this.conversation = conversation;
    this.queued = [];
    this.appended = [];
    this.stream = initialStreamState;
    this.publish();
    if (conversationId) this.ports.conversation(conversationId);
  }

  /** Adopt a record loaded by the view without changing which conversation is open. */
  adoptConversation(conversation: Conversation | null): void {
    if (conversation && conversation.id === this.conversationId) {
      this.conversation = conversation;
    }
  }

  /**
   * Remember the copy persistence just wrote.
   *
   * The stored record is the renderable projection (screenshots become Blob
   * references), so keeping it makes the next `retry`/`regenerate` build on
   * exactly what a reload would see.
   */
  noteSaved(conversation: Conversation): void {
    if (conversation.id === this.conversationId) this.conversation = conversation;
  }

  /**
   * Run one user message: append it, persist it, and start the turn.
   *
   * Mirrors the hook's `handleSend`, including the busy-send policy: while a
   * turn streams, the user's preference decides between slipping the message in
   * at the next step boundary and abandoning the reply to send right away.
   */
  async send(input: SlotSendInput): Promise<void> {
    const { content, provider, model } = input;
    this.sendContext = {
      provider,
      model,
      selectedProviderId: input.selectedProviderId,
      selectedModelId: input.selectedModelId,
    };

    let displaced: QueuedUserInput[] = [];
    let conversation = await this.currentConversation();
    if (this.stream.isStreaming || this.stream.isCompacting) {
      // Only a turn that actually has a runner can be interrupted. Between
      // `turn/start` and the runner's creation (the pre-flight save) there is
      // nothing to abort yet, so the message queues instead of racing a second
      // turn into the same conversation.
      const canInterrupt =
        input.busySend === 'interrupt' &&
        this.stream.isStreaming &&
        this.runner !== null;
      if (!canInterrupt) {
        this.enqueue(content);
        return;
      }
      const interrupted = await this.interrupt();
      displaced = interrupted.displaced;
      conversation = interrupted.conversation ?? conversation;
    }

    await this.sendTurn(content, conversation, input);

    // Messages already waiting keep their place behind this one rather than
    // disappearing with the turn it interrupted.
    if (displaced.length > 0) this.setQueue([...displaced, ...this.queued]);
  }

  /**
   * Stop the running turn and return what never reached the model.
   *
   * A live request is aborted and its terminal callback persists/settles; a turn
   * waiting between retries has nothing to settle. Returns the queue so the
   * composer can put the user's own words back.
   */
  stop(): QueuedUserInput[] {
    this.stopRequested = true;
    // Dispatch before aborting: the abort path may settle the turn synchronously,
    // and `turn/settled` must win over `turn/stopped` regardless of ordering.
    this.apply({ type: 'turn/stopped' });
    this.runner?.stop();
    // A manual fold is part of the turn's work; stopping the turn stops it too.
    this.compactAbort?.abort();
    this.compactAbort = null;
    this.resume = null;
    return this.takeQueue();
  }

  /**
   * Abandon the slot: conversation switch, new chat, deleted conversation.
   *
   * Flushes before aborting so a teardown does not depend on the stream's abort
   * path getting a chance to settle, and returns the queue for the same reason
   * `stop` does.
   *
   * `abandon` tells the view it now shows no conversation; `releaseConversation`
   * is the same teardown *without* that notification, for the one caller that
   * does it in order to select another conversation. Emitting "this slot has no
   * conversation" a tick before "it has this one" makes the panel follow the empty
   * state and then fight its way back. Every destructive caller (deleted, cleared)
   * keeps the notification, because there the view genuinely has to move off the
   * conversation.
   */
  abandon(): QueuedUserInput[] {
    return this.teardown(true);
  }

  /** Tear the slot down silently: another conversation is selected immediately. */
  releaseConversation(): QueuedUserInput[] {
    return this.teardown(false);
  }

  private teardown(notify: boolean): QueuedUserInput[] {
    const abandoned = this.takeQueue();
    const runner = this.runner;
    if (runner) {
      void runner.flush();
      runner.abort();
    }
    this.runner = null;
    this.compactAbort?.abort();
    this.compactAbort = null;
    this.stopRequested = false;
    this.resume = null;
    this.turn = null;
    this.stream = initialStreamState;
    // The committed rows belonged to the conversation being left: a blank chat
    // must not inherit them.
    this.appended = [];
    // The slot now shows no conversation at all.
    //
    // Keeping the id here was a real bug: the panel moved to a blank chat, but
    // the host still believed it was on the old conversation, so the next
    // message would be appended to the conversation the user just left — and the
    // view's snapshot-convergence would pull the panel straight back to it.
    const previous = this.conversationId;
    this.conversationId = null;
    this.conversation = null;
    this.publish();
    if (previous !== null && notify) this.ports.conversation(null);
    return abandoned;
  }

  /** Drop the slot's turn if it belongs to a conversation that no longer exists. */
  forget(conversationId: string): void {
    if (this.conversationId !== conversationId) return;
    this.abandon();
    this.conversationId = null;
    this.conversation = null;
    this.publish();
    this.ports.conversation(null);
  }

  /** Re-run the current turn, resuming from the last completed step when possible. */
  retry(payload: { provider: ProviderConfig; model: ModelConfig }): void {
    if (this.stream.isStreaming || this.stream.isCompacting) return;
    void this.retryFrom(payload);
  }

  private async retryFrom(payload: { provider: ProviderConfig; model: ModelConfig }): Promise<void> {
    // Re-read for the same reason `regenerate` does: the panel may have edited
    // the conversation after the failure. A changed prompt invalidates the
    // stored resume snapshot, which the runner detects by fingerprint.
    const conversation = (await this.currentConversation()) ?? this.conversation;
    if (!conversation) return;
    if (this.stream.isStreaming || this.stream.isCompacting) return;
    this.conversation = conversation;
    const resume = this.resume;
    this.apply({ type: 'turn/resume', resume: Boolean(resume) });
    this.stopRequested = false;
    // Resuming keeps the already-streamed steps on screen; the runner re-seeds
    // them and appends the remaining steps. Only a full restart clears the
    // transcript, and only then is a new identity warranted.
    if (!resume) this.turn = null;

    void this.startTurn({
      conversation,
      provider: payload.provider,
      model: payload.model,
      resume,
      compact: false,
      canCreate: false,
      turn: resume ? this.turn : null,
    }).catch((error) => {
      this.apply({
        type: 'turn/crashed',
        error: classifyError(toError(error)),
        clearParts: false,
      });
    });
  }

  /**
   * Manually fold older history into a checkpoint (`/compact`).
   *
   * Unlike the automatic path this ignores the live threshold — the user
   * explicitly asked — but it still keeps `keepRecentTokens` verbatim.
   */
  compact(payload: { provider: ProviderConfig; model: ModelConfig }): void {
    if (this.stream.isStreaming || this.stream.isCompacting) return;
    void this.compactFrom(payload);
  }

  private async compactFrom(payload: { provider: ProviderConfig; model: ModelConfig }): Promise<void> {
    if (this.stream.isStreaming || this.stream.isCompacting) return;
    const conv = (await this.currentConversation()) ?? this.conversation;
    if (!conv) return;
    this.conversation = conv;

    this.apply({ type: 'compacting', value: true });
    const controller = new AbortController();
    this.compactAbort = controller;

    void (async () => {
      try {
        const { compaction: compactionSettings } = await storage.getUISettings();
        const compacted = await compactTurn({
          conversation: conv,
          model: payload.model,
          settings: compactionSettings,
          summarize: (args) =>
            generateCompactionSummary({ provider: payload.provider, model: payload.model, ...args }),
          signal: controller.signal,
          force: true,
        });
        if (!compacted) {
          // Nothing failed — the conversation simply has not crossed the
          // retained-token budget yet. Explain that instead of vanishing.
          this.ports.notice({
            kind: 'nothing-to-compact',
            keepRecentTokens: compactionSettings.keepRecentTokens,
          });
          return;
        }

        // The user may have switched conversations while the summary ran.
        if (controller.signal.aborted) return;

        this.conversation = compacted.conversation;
        // Open first, save last: the save adopts the renderable record
        // (screenshots replaced by Blob references), so memory matches a reload.
        await this.ports.open(compacted.conversation);
        await this.ports.save(compacted.conversation);
        this.ports.notice({
          kind: 'compacted',
          tokensBefore: compacted.tokensBefore,
          tokensAfter: compacted.tokensAfter,
        });
        this.ports.conversationSaved(this.conversationId);
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error('[Lumo] Failed to compact conversation context:', error);
        }
      } finally {
        // Only clear the spinner if this is still the compaction that owns it.
        if (this.compactAbort === controller) {
          this.compactAbort = null;
          this.apply({ type: 'compacting', value: false });
        }
      }
    })();
  }

  /**
   * Regenerate from a specific assistant message: remove it (and everything
   * after it), archive it as a variant, and re-send the request.
   */
  regenerate(
    messageId: string,
    payload: { provider: ProviderConfig; model: ModelConfig },
  ): void {
    if (this.stream.isStreaming || this.stream.isCompacting) return;
    // Re-read: the panel may have deleted a message or switched a variant since
    // this slot last looked, and both write straight to IndexedDB.
    void this.regenerateFrom(messageId, payload);
  }

  private async regenerateFrom(
    messageId: string,
    payload: { provider: ProviderConfig; model: ModelConfig },
  ): Promise<void> {
    const conversation = (await this.currentConversation()) ?? this.conversation;
    if (!conversation || this.stream.isStreaming || this.stream.isCompacting) return;
    const idx = conversation.messages.findIndex((message) => message.id === messageId);
    if (idx < 0) return;

    const message = conversation.messages[idx]!;
    // Only the last assistant message can be regenerated.
    if (message.role !== 'assistant') return;
    if (idx !== conversation.messages.length - 1) return;

    const existingVariants: ChatMessageVariant[] = message.variants ?? [];
    const currentVariant: ChatMessageVariant = {
      id: message.id,
      parts: message.parts ?? [],
      timestamp: message.timestamp,
      ...(message.interrupted ? { interrupted: true } : {}),
      ...(message.stopReason ? { stopReason: message.stopReason } : {}),
      ...(message.usage ? { usage: message.usage } : {}),
    };
    const allVariants = [...existingVariants, currentVariant];

    const updatedMessages = conversation.messages.slice(0, idx);
    if (updatedMessages.length === 0) return;

    const trimmed: Conversation = {
      ...conversation,
      messages: updatedMessages,
      updatedAt: Date.now(),
    };

    this.apply({ type: 'turn/start' });
    this.stopRequested = false;
    this.resume = null;
    this.turn = null;
    this.conversation = trimmed;

    // Show the trimmed conversation immediately.
    void this.ports.open(trimmed).catch(() => {});

    void this.ports
      .save(trimmed)
      .then(() =>
        this.startTurn({
          conversation: trimmed,
          provider: payload.provider,
          model: payload.model,
          resume: null,
          compact: true,
          canCreate: false,
          variants: allVariants,
        }),
      )
      .catch((error) => {
        this.apply({
          type: 'turn/crashed',
          error: classifyError(toError(error)),
          clearParts: true,
        });
      });
  }

  /**
   * Delete a message and everything after it.
   *
   * Re-reads the record first: the panel may have edited it (a variant swap)
   * since this slot last looked. The matching `appended` rows are dropped before
   * the snapshot is published — they are merged into the transcript by id-miss,
   * so a deleted row left in `appended` would be re-appended by the view and the
   * delete would look like a no-op for whoever sent it.
   */
  deleteMessage(messageId: string): void {
    if (this.stream.isStreaming || this.stream.isCompacting) return;
    void this.deleteMessageFrom(messageId);
  }

  private async deleteMessageFrom(messageId: string): Promise<void> {
    if (this.stream.isStreaming || this.stream.isCompacting) return;
    const conversation = (await this.currentConversation()) ?? this.conversation;
    if (!conversation || conversation.id !== this.conversationId) return;
    const idx = conversation.messages.findIndex((message) => message.id === messageId);
    if (idx < 0) return;

    const updatedMessages = conversation.messages.slice(0, idx);
    if (updatedMessages.length === 0) {
      await this.ports.remove(conversation.id);
      this.forget(conversation.id);
      return;
    }

    const kept = new Set(updatedMessages.map((message) => message.id));
    this.appended = this.appended.filter((message) => kept.has(message.id));
    const updated: Conversation = {
      ...conversation,
      messages: updatedMessages,
      updatedAt: Date.now(),
    };
    this.conversation = updated;
    this.publish();
    try {
      await this.ports.open(updated);
      await this.ports.save(updated);
    } catch (error) {
      console.error('[Lumo] Failed to delete the message:', error);
    }
  }

  enqueue(content: QueuedUserInput): void {
    this.setQueue([...this.queued, content]);
  }

  dequeue(id: string): QueuedUserInput | null {
    const item = this.queued.find((entry) => entry.id === id) ?? null;
    if (item) this.setQueue(this.queued.filter((entry) => entry.id !== id));
    return item;
  }

  /** Hard drop for teardown: abort everything, publish nothing. */
  dispose(): void {
    this.disposed = true;
    this.runner?.abort();
    this.runner = null;
    this.compactAbort?.abort();
    this.compactAbort = null;
  }

  // -------------------------------------------------------------------------
  // Turn execution
  // -------------------------------------------------------------------------

  private async sendTurn(
    content: QueuedUserInput,
    base: Conversation | null,
    input: SlotSendInput,
  ): Promise<void> {
    const userMessage = buildUserMessage(content);

    let conversation =
      base ??
      ({
        id: uuidv4(),
        title: deriveConversationTitle(content.text),
        messages: [],
        modelId: input.selectedModelId,
        providerId: input.selectedProviderId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      } satisfies Conversation);

    conversation = {
      ...conversation,
      messages: [...conversation.messages, userMessage],
      updatedAt: Date.now(),
    };

    // The outgoing message rides with the transition: one publish puts the row in
    // the transcript, clears the previous turn's appended rows, and takes this
    // message out of the queue (the drain path), so nothing appears in neither
    // place — or in both — for a frame.
    this.apply({ type: 'turn/start', appended: [userMessage], delivered: content.id });
    this.stopRequested = false;
    // A new turn invalidates any snapshot left by the previous one.
    this.resume = null;
    this.turn = null;
    this.conversation = conversation;

    const withUserMessage = conversation;

    // The pointer write is best-effort and applies its state update
    // synchronously, so the user message renders regardless of whether the
    // write lands.
    void this.ports.open(withUserMessage).catch(() => {});

    // The user turn is persisted before the request because the runner saves
    // with `insertIfMissing: false` — it must not resurrect a conversation the
    // user deleted mid-stream, which also means it cannot create this one.
    //
    // Crucially this is not allowed to gate the request: a storage failure must
    // not mean the stream is never reached while `isStreaming` stays true.
    let persistedUserTurn = true;
    try {
      await this.ports.save(withUserMessage, { create: true });
    } catch (error) {
      persistedUserTurn = false;
      // Reported, but the turn still goes to the model: losing history is far
      // less disruptive than losing the ability to talk to the assistant.
      this.apply({ type: 'error', error: classifyError(toError(error)) });
    }

    // Announce the conversation only once it is readable from storage. The view
    // follows the announcement by loading it, and a panel that opened before the
    // turn began would otherwise be pointed at a record that does not exist yet.
    this.adoptConversationId(withUserMessage.id);

    try {
      await this.startTurn({
        conversation: withUserMessage,
        provider: input.provider,
        model: input.model,
        resume: null,
        compact: true,
        canCreate: !persistedUserTurn,
      });
    } catch (error) {
      this.apply({
        type: 'turn/crashed',
        error: classifyError(toError(error)),
        clearParts: true,
      });
    }
  }

  /** Run one assistant turn. The runner replaces any previous one. */
  private async startTurn(input: TurnRunnerInput): Promise<void> {
    // A stop during the pre-flight save must not resurrect the turn.
    if (this.stopRequested || this.disposed) return;
    this.runner?.abort();
    const tabId = this.ports.targetTabId?.();
    const runner = new TurnRunner(tabId !== undefined ? { ...input, tabId } : input, {
      dispatch: (action) => this.apply(action),
      save: (conversation, options) => this.ports.save(conversation, options),
      saveDraft: (conversation) => this.ports.saveDraft(conversation),
      open: (conversation) => this.ports.open(conversation),
      showCompactionNotice: (notice) => this.ports.notice(notice),
      setResume: (resume) => {
        this.resume = resume;
      },
      setTurn: (turn) => {
        this.turn = turn;
      },
      // Peek, do not take: the entry must stay in the composer's strip until the
      // boundary that consumes it is published, otherwise it disappears from both
      // places for the length of an IndexedDB write.
      pullQueuedInputs: () => [...this.queued],
      isPanelVisible: () => this.ports.isPanelVisible(),
    });
    this.runner = runner;
    await runner.run();
  }

  /**
   * Abandon the running turn and wait until it has been written down.
   *
   * "Written down" is the whole point: the aborted reply is persisted
   * asynchronously, and appending its replacement before that write lands would
   * both order the new message before the reply it interrupted and let the
   * in-flight save drop it.
   */
  private async interrupt(): Promise<{
    displaced: QueuedUserInput[];
    conversation: Conversation | null;
  }> {
    // Drain before going idle: the drain must not deliver an older queued
    // message into the gap between the abort and the replacement.
    const displaced = this.takeQueue();
    const runner = this.runner;

    // Leave the streaming phase now. The partial reply stays on screen until
    // the saved message replaces it, so nothing flickers away in between.
    this.apply({ type: 'turn/stopped' });
    // Keep a concurrent start from slipping in before the replacement is ready.
    this.stopRequested = true;
    runner?.stop();
    await runner?.whenSettled();
    this.stopRequested = false;
    this.resume = null;

    return { displaced, conversation: runner?.conversation ?? this.conversation };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Reduce one transition and publish it.
   *
   * Two pieces of slot state travel with the streaming state, because the view
   * cannot derive them: the rows this slot appended and may still owe the panel
   * (a sent message, a closed segment, a delivered one), and the queue entry the
   * transition consumed. Both move inside the *same* publish as the reducer's
   * change, which is what makes the composer's strip and the transcript swap in
   * one frame.
   */
  private apply(action: SlotTransition): void {
    // A new turn starts from the record the send path just wrote, so the previous
    // turn's rows are in it; this turn's own outgoing message is appended instead.
    if (action.type === 'turn/start') {
      this.appended = action.appended ? [...action.appended] : [];
    } else if (action.type === 'turn/steer' && action.tail?.length) {
      this.appended = upsertMessages(this.appended, action.tail);
    }
    if (
      (action.type === 'turn/start' || action.type === 'turn/steer') &&
      action.delivered
    ) {
      this.queued = this.queued.filter((entry) => entry.id !== action.delivered);
    }

    this.stream = streamReducer(this.stream, action);
    this.publish();

    // Whatever ended the streaming phase may have left a queue behind: the loop
    // only takes it at its own step boundaries, so a turn that ended before one
    // would otherwise strand the user's messages.
    if (!this.stream.isStreaming && !this.stream.isCompacting) {
      queueMicrotask(() => this.deliverQueued());
    }
  }

  /** Deliver the head of the queue as its own turn when the slot went idle. */
  private deliverQueued(): void {
    if (this.disposed || this.delivering) return;
    if (this.stream.isStreaming || this.stream.isCompacting) return;
    if (this.queued.length === 0) return;
    const context = this.sendContext;
    if (!context) return;
    const [next] = this.queued;
    if (!next) return;

    // `sendTurn` trims the queue together with the transcript row it publishes, so
    // the hand-off is one frame rather than two.
    this.delivering = true;
    void this.sendTurn(next, this.conversation, { ...context, content: next, busySend: 'steer' })
      .catch((error) => {
        this.apply({
          type: 'turn/crashed',
          error: classifyError(toError(error)),
          clearParts: true,
        });
      })
      .finally(() => {
        this.delivering = false;
        this.deliverQueued();
      });
  }

  private setQueue(next: QueuedUserInput[]): void {
    this.queued = next;
    this.publish();
  }

  private takeQueue(): QueuedUserInput[] {
    const items = this.queued;
    if (items.length > 0) this.setQueue([]);
    return items;
  }

  private adoptConversationId(id: string | null): void {
    if (this.conversationId === id) return;
    this.conversationId = id;
    this.publish();
    this.ports.conversation(id);
  }

  /** The slot's conversation, re-read from storage so a long-lived slot cannot drift. */
  private async currentConversation(): Promise<Conversation | null> {
    if (!this.conversationId) return null;
    const loaded = await this.ports.load(this.conversationId).catch(() => null);
    if (loaded) {
      this.conversation = loaded;
      return loaded;
    }
    return this.conversation?.id === this.conversationId ? this.conversation : null;
  }
}
