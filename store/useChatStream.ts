/**
 * Chat composition root.
 *
 * A turn no longer runs here. It runs in the extension's offscreen turn host
 * (`store/turn/host.ts`), which outlives this panel — closing the side panel
 * detaches a view, not an answer. This hook owns what is genuinely per-panel:
 * which conversation is open, the history list, the composer's draft hand-off,
 * and the commands the view issues.
 *
 * Two engines back it (see `store/turn/engine.ts`): the hosted client, and an
 * inline engine for platforms without an offscreen document and for tests. Both
 * drive the same `TurnSlot`, so the turn semantics are identical either way.
 *
 * The history of this file is worth knowing before editing: it used to hold the
 * whole turn lifecycle — eight `useState`s, a runner, its abort controller, the
 * queue and the retry snapshot. `doc/turn-orchestration.md` describes how that was
 * split out; this is the last step of that split, and it is why the hook is now
 * mostly subscriptions and forwarding.
 */

import { useState, useCallback, useMemo, useEffect, useRef, useSyncExternalStore } from 'react';
import { v4 as uuidv4 } from 'uuid';
import type { AssistantTurn } from '@/lib/conversation/turn';
import type { LiveUsage } from '@/lib/ai/context-usage';
import type { StepMetrics } from '@/lib/ai/step-metrics';
import type { ChatErrorInfo } from '@/lib/ai/provider-error';
import { storage } from '@/lib/platform/storage';
import { useConversations } from '@/store/useConversations';
import {
  DEFAULT_BUSY_SEND,
  normalizeBusySend,
  type BusySendBehavior,
} from '@/lib/settings/busy-send';
import {
  DEFAULT_CLOSE_PANEL_BEHAVIOR,
  normalizeClosePanelBehavior,
  type ClosePanelBehavior,
} from '@/lib/settings/close-panel';
import { selectStreamingMessage } from '@/store/stream-machine';
import { useCompactionNotice } from '@/store/useCompactionNotice';
import { useStorageWatch } from '@/lib/platform/use-storage-watch';
import { usePanelScope } from '@/lib/hooks/use-panel-scope';
import { getPanelScope } from '@/lib/platform/panel-scope-store';
import { sameScope, scopeKey } from '@/lib/platform/panel-scope';
import { pickOwnedSnapshot } from '@/lib/turn-host/snapshot-scope';
import { canHostOffscreenDocument, ensureOffscreenDocument } from '@/lib/turn-host/ensure';
import { canReachTurnHost, TurnHostClient } from '@/store/turn/host-client';
import { InlineTurnEngine, type AttachInfo, type TurnEngine } from '@/store/turn/engine';
import type { ConversationMeta } from '@/lib/conversation/store';
import { getConversation } from '@/lib/conversation/store';
import type {
  ChatMessage,
  CompactionNotice,
  Conversation,
  ModelConfig,
  ProviderConfig,
  QueuedUserInput,
  TextAttachment,
} from '@/types';

interface UseChatStreamReturn {
  conversations: ConversationMeta[];
  currentConversation: Conversation | null;
  isHistoryOpen: boolean;
  setIsHistoryOpen: (open: boolean) => void;
  isStreaming: boolean;
  isCompacting: boolean;
  compactionNotice: CompactionNotice | null;
  streamingMessage: ChatMessage | null;
  chatError: ChatErrorInfo | null;
  isRetrying: boolean;
  retryAttempt: number;
  liveUsage: LiveUsage | null;
  liveMetrics: StepMetrics | null;
  queuedInputs: QueuedUserInput[];
  /**
   * Transcript messages that steering boundaries added during the running turn.
   *
   * Durability for them is already written; this is what lets the view show them
   * without waiting for a read-back, which is what used to make the reply jump
   * from its checkpoint to its closed form while the user's message was missing.
   */
  appendedMessages: ChatMessage[];
  /**
   * The conversation the turn host (or the inline slot) is showing.
   *
   * Synchronous and authoritative: it flips to `null` the moment the slot goes
   * blank, which is what keeps "hold the reply I was watching" from carrying a
   * reply into a new chat while the panel's own copy is still loading.
   */
  streamConversationId: string | null;
  handleSend: (input: string, images: string[], textAttachments: TextAttachment[], getProvider: () => ProviderConfig | undefined, getModel: () => ModelConfig | undefined, selectedProviderId: string, selectedModelId: string) => Promise<void>;
  handleRetry: (getProvider: () => ProviderConfig | undefined, getModel: () => ModelConfig | undefined) => void;
  handleCompact: (getProvider: () => ProviderConfig | undefined, getModel: () => ModelConfig | undefined) => void;
  /**
   * Stops the turn and returns whatever was still queued.
   *
   * Async because the turn lives in another context now; the queue is the user's
   * own words, so the caller puts it back into the composer.
   */
  handleStop: () => Promise<QueuedUserInput[]>;
  /**
   * Open a blank chat.
   *
   * Nothing is returned: a reply that is still running keeps running in the
   * background (`doc/panel-scope.md`), so no queued message is ever withdrawn from
   * it — they stay in that conversation's queue, where its own turn drains them.
   */
  handleNewChat: () => Promise<void>;
  handleSelectConversation: (id: string) => Promise<void>;
  handleDequeue: (id: string) => Promise<QueuedUserInput | null>;
  handleDeleteConversation: (id: string) => Promise<void>;
  handleDeleteMessage: (messageId: string) => Promise<void>;
  handleRegenerateMessage: (messageId: string, getProvider: () => ProviderConfig | undefined, getModel: () => ModelConfig | undefined) => void;
  handleSwitchVariant: (variantIndex: number) => Promise<void>;
  handleClearAllConversations: () => Promise<void>;
  /** Stop the turn and drop the slot; used when the panel is closed for good. */
  /**
   * Stop this panel's turn and release its host slot.
   *
   * Resolves with the messages that were queued behind that turn: they never
   * reached the model, so the caller puts them back into the composer instead of
   * letting them disappear with the slot.
   */
  handleClosePanel: () => Promise<QueuedUserInput[]>;
}

interface UseChatStreamOptions {
  /** Panel identifier for independent conversation state. Default 0. */
  slot?: number;
  /** Session IDs occupied by other panels (for conflict detection on restore) */
  occupiedSessionIds?: string[];
}

export function useChatStream(options?: UseChatStreamOptions): UseChatStreamReturn {
  const slot = options?.slot ?? 0;
  const scope = usePanelScope();
  const scopeId = scope ? scopeKey(scope) : null;
  const {
    conversations,
    current: currentConversation,
    isReady,
    save: saveConversation,
    saveDraft: saveConversationDraft,
    open: openConversation,
    openById: openConversationById,
    refreshCurrent,
    remove: removeConversation,
    clearAll: clearAllConversations,
  } = useConversations({
    slot,
    occupiedSessionIds: options?.occupiedSessionIds,
  });

  const [isHistoryOpen, setIsHistoryOpen] = useState(false);

  const {
    notice: compactionNotice,
    show: showCompactionNotice,
  } = useCompactionNotice();

  /**
   * Settings the engine needs at attach time.
   *
   * Read per change rather than captured once: the options page owns these, and
   * the next panel close must honour a change made there.
   */
  const [closePanelBehavior, setClosePanelBehavior] = useState<ClosePanelBehavior>(
    DEFAULT_CLOSE_PANEL_BEHAVIOR,
  );
  const busySendRef = useRef<BusySendBehavior>(DEFAULT_BUSY_SEND);

  useEffect(() => {
    let cancelled = false;
    void storage
      .getUISettings()
      .then((settings) => {
        if (cancelled) return;
        busySendRef.current = normalizeBusySend(settings.busySend);
        setClosePanelBehavior(normalizeClosePanelBehavior(settings.closePanelBehavior));
      })
      .catch(() => {
        // An unreadable settings blob leaves the shipped defaults in place.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useStorageWatch<{ busySend?: BusySendBehavior; closePanelBehavior?: ClosePanelBehavior }>(
    'uiSettings',
    useCallback((next) => {
      if (!next) return;
      busySendRef.current = normalizeBusySend(next.busySend);
      setClosePanelBehavior(normalizeClosePanelBehavior(next.closePanelBehavior));
    }, []),
  );

  /**
   * The turn engine, created once.
   *
   * Hosted whenever the platform can host an offscreen document. The inline
   * engine is not a degraded mode — it is the same slot driven locally — but it
   * cannot outlive the panel, which is the one thing the host exists for.
   */
  const engineRef = useRef<TurnEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = canReachTurnHost() && canHostOffscreenDocument()
      ? new TurnHostClient()
      : new InlineTurnEngine({
          save: saveConversation,
          saveDraft: saveConversationDraft,
          open: openConversation,
          load: (conversationId) => getConversation(conversationId),
        });
  }
  const engine = engineRef.current;
  const hosted = engine instanceof TurnHostClient;

  /** Transient compaction banners, wherever the fold happened. */
  useEffect(() => engine.onNotice(showCompactionNotice), [engine, showCompactionNotice]);

  /**
   * A conversation record was written by the engine; adopt the stored copy.
   *
   * Fires for the outgoing message (so it appears immediately), a steering
   * boundary, a compaction, and the settled turn.
   */
  useEffect(
    () =>
      engine.onConversationSaved((conversationId) => {
        // Only the conversation this panel is showing matters; another slot's
        // write must not replace the view.
        if (conversationId && conversationId !== currentConversation?.id) return;
        void refreshCurrent();
      }),
    [engine, refreshCurrent, currentConversation?.id],
  );

  /**
   * Another panel took this conversation away (a race; see `host.takeOverHeld`).
   *
   * Its slot has moved, so this panel is a view of nothing: it moves to a blank
   * chat, which is the same destination `forget` sends a deleted conversation to.
   */
  useEffect(() => {
    if (!engine.onConversationTaken) return;
    return engine.onConversationTaken((conversationId) => {
      console.info('[Lumo] Another panel opened this conversation; this panel moved to a new chat.');
      if (conversationId === currentConversation?.id) void openConversation(null);
    });
  }, [engine, currentConversation?.id, openConversation]);

  /** The engine created (or switched to) a conversation. */
  useEffect(
    () =>
      engine.onConversation((conversationId) => {
        if (conversationId) {
          if (conversationId !== currentConversation?.id) {
            void openConversationById(conversationId);
          }
          return;
        }
        if (currentConversation) void openConversation(null);
      }),
    [engine, currentConversation, openConversation, openConversationById],
  );


  /**
   * Attach the view to its slot.
   *
   * Deferred until the conversation restore finished — see `useConversations`'
   * `isReady`: attaching with a still-null conversation would read as "switched
   * to a new chat" and abandon the turn this panel was showing.
   */
  const ensuredHostRef = useRef(false);
  useEffect(() => {
    void (async () => {
      try {
        if (hosted && !ensuredHostRef.current) {
          await ensureOffscreenDocument();
          ensuredHostRef.current = true;
        }
      } catch (error) {
        console.error('[Lumo] Failed to start the turn host:', error);
        return;
      }
      if (!isReady || !scope) return;
      const info: AttachInfo = {
        scope,
        slot,
        conversationId: currentConversation?.id ?? null,
        closeBehavior: closePanelBehavior,
        // A mounted panel is one the user can see: nothing renders a panel the
        // layout has taken off screen, so visibility is the document's alone.
        panelVisible: document.visibilityState === 'visible',
      };
      engine.attach(info);
    })();
  }, [
    engine,
    hosted,
    isReady,
    scopeId,
    slot,
    currentConversation?.id,
    closePanelBehavior,
  ]);

  /**
   * Tell the host what the user can actually see.
   *
   * Notifications (`'away'`) and the toolbar badge both depend on it. Only a
   * hidden *document* counts: a panel the layout has taken off screen is
   * unmounted and its turn already stopped, so there is no such thing as a
   * panel that is running but not visible.
   */
  useEffect(() => {
    const onVisibility = () => {
      engine.setVisible(document.visibilityState === 'visible');
    };
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [engine]);

  /**
   * Leaving the panel is a view event, not a turn event — *if* the whole panel is
   * leaving.
   *
   * Three different things unmount this hook, and they must not be confused:
   *
   * - the document going away (side panel closed). `closePanelBehavior` decides
   *   whether the turn keeps running, and the hosted engine is what makes
   *   "continue" possible at all;
   * - **the scope changing** (tab mode: the user switched tabs). The panel is
   *   still on screen, it is just about another tab now, so the turn belongs to a
   *   background slot and must keep running: detach only, never release. This is
   *   why the comparison is against the *module-level* scope rather than a React
   *   value — that one is written synchronously by the tab event, before this
   *   commit, so it cannot lag the unmount it is deciding for;
   * - the layout taking this panel off screen (the window got narrower, or the
   *   column was closed). Nothing can show the turn and nothing can stop it from
   *   the UI, so it is released here: stopped, the partial reply persisted as
   *   `interrupted`, and the slot dropped so a later panel on the same id cannot
   *   inherit it. This is the only place a turn is stopped that the user did not
   *   ask for, and it exists because a panel that is not on screen must not run.
   *
   * The unmount path deliberately avoids `dispose()`: React StrictMode mounts,
   * unmounts and mounts again, and a disposed client would leave the remounted
   * panel unable to reach the host at all. The port closes with the document.
   */
  const behaviorRef = useRef<ClosePanelBehavior>(closePanelBehavior);
  behaviorRef.current = closePanelBehavior;
  /**
   * The scope whose slot this engine is attached to, updated on every render.
   *
   * Read by the cleanup below to tell "this panel is leaving" from "this panel is
   * now about another tab".
   */
  const attachedScopeRef = useRef(scope);
  attachedScopeRef.current = scope;
  useEffect(() => {
    let unloading = false;
    const detachOnUnload = () => {
      // `pagehide` and `beforeunload` both fire; the first one carries the policy
      // and the second must not repeat it with different meaning.
      if (unloading) return;
      unloading = true;
      engine.detach(behaviorRef.current === 'stop');
    };
    window.addEventListener('pagehide', detachOnUnload);
    window.addEventListener('beforeunload', detachOnUnload);
    return () => {
      window.removeEventListener('pagehide', detachOnUnload);
      window.removeEventListener('beforeunload', detachOnUnload);
      if (unloading) return;
      // The scope moved: this panel unmounted because another tab took the
      // stage, not because its column closed. Keep the turn running and only
      // drop the view — `detach` in the host clears the port binding, so the
      // subsequent disconnect cannot be mistaken for a closed panel.
      if (!sameScope(attachedScopeRef.current, getPanelScope())) {
        engine.detachAndClose(false);
        return;
      }
      if (engine.snapshot()?.isStreaming) {
        // Diagnostic, matching the queue-drop log the host keeps: this path is
        // "the column was closed or the layout narrowed", the only place a turn is
        // stopped without the user asking. Seeing it in a log is what makes
        // "my reply vanished" explainable instead of mysterious.
        console.info('[Lumo] A running turn was stopped because its panel was released.');
      }
      void engine.release().catch((error) => {
        console.error('[Lumo] Failed to release the panel turn:', error);
      });
    };
  }, [engine]);

  const snapshot = useSyncExternalStore(
    useCallback((listener) => engine.subscribe(listener), [engine]),
    useCallback(() => engine.snapshot(), [engine]),
  );

  /**
   * The slot this panel's last send went to, until the view catches up.
   *
   * A send into a blank chat is the one moment where the slot knows the new
   * conversation before the panel does (see `ownsConversation`). Any change of the
   * conversation on screen ends it: the window it exists for is that send.
   */
  const sentInstanceIdRef = useRef<string | null>(null);
  useEffect(() => {
    sentInstanceIdRef.current = null;
  }, [currentConversation?.id]);

  /**
   * The snapshot, but only if it speaks for the conversation on screen.
   *
   * Every conversation-scoped field below (the live reply, the rows the slot
   * appended, the queue, the error, the retry state) comes from here, because the
   * panel and the slot disagree about which conversation is open exactly when it
   * matters. Without the gate, a message sent in the conversation the user just left
   * renders as the last message of the one they opened.
   */
  const ownedSnapshot = pickOwnedSnapshot(
    snapshot,
    currentConversation?.id ?? null,
    sentInstanceIdRef.current,
  );



  const isStreaming = ownedSnapshot?.isStreaming ?? false;
  const isCompacting = ownedSnapshot?.isCompacting ?? false;
  const isRetrying = ownedSnapshot?.isRetrying ?? false;
  const retryAttempt = ownedSnapshot?.retryAttempt ?? 0;
  const streamingTurn: AssistantTurn | null = ownedSnapshot?.turn ?? null;
  const streamingParts = ownedSnapshot?.parts ?? [];
  const liveUsage = ownedSnapshot?.liveUsage ?? null;
  const liveMetrics = ownedSnapshot?.liveMetrics ?? null;
  const chatError = ownedSnapshot?.error ?? null;
  const queuedInputs = ownedSnapshot?.queued ?? [];
  const appendedMessages = ownedSnapshot?.appended ?? [];
  const streamConversationId = ownedSnapshot?.conversationId ?? null;

  const streamingMessage = useMemo(
    () => selectStreamingMessage(streamingTurn, streamingParts),
    [streamingTurn, streamingParts],
  );

  const handleSend = useCallback(
    async (
      input: string,
      images: string[],
      textAttachments: TextAttachment[],
      getProvider: () => ProviderConfig | undefined,
      getModel: () => ModelConfig | undefined,
      selectedProviderId: string,
      selectedModelId: string,
    ) => {
      const text = input.trim();
      if (!text && images.length === 0 && textAttachments.length === 0) return;

      const content: QueuedUserInput = {
        id: uuidv4(),
        text,
        images,
        textAttachments,
        timestamp: Date.now(),
      };

      sentInstanceIdRef.current = engine.snapshot()?.instanceId ?? null;
      const provider = getProvider();
      const model = getModel();
      if (!provider || !model) {
        // Mid-turn the message is still worth queueing: the model selection may
        // land before the loop reaches its next step boundary.
        if (ownedSnapshot?.isStreaming || ownedSnapshot?.isCompacting) engine.enqueue(content);
        return;
      }

      await engine.send({
        content,
        provider,
        model,
        selectedProviderId,
        selectedModelId,
        busySend: busySendRef.current,
      });
    },
    [engine, ownedSnapshot?.isStreaming, ownedSnapshot?.isCompacting],
  );

  const handleRetry = useCallback(
    (getProvider: () => ProviderConfig | undefined, getModel: () => ModelConfig | undefined) => {
      if (isStreaming || isCompacting) return;
      const provider = getProvider();
      const model = getModel();
      if (!provider || !model) return;
      engine.retry({ provider, model });
    },
    [engine, isStreaming, isCompacting],
  );

  const handleCompact = useCallback(
    (getProvider: () => ProviderConfig | undefined, getModel: () => ModelConfig | undefined) => {
      if (isStreaming || isCompacting) return;
      const provider = getProvider();
      const model = getModel();
      if (!provider || !model) return;
      engine.compact({ provider, model });
    },
    [engine, isStreaming, isCompacting],
  );

  const handleStop = useCallback(async (): Promise<QueuedUserInput[]> => {
    return engine.stop().catch(() => [] as QueuedUserInput[]);
  }, [engine]);

  /**
   * Take this panel's turn down, keeping the conversation.
   *
   * Split view calls this both before removing a column and when the width takes
   * a panel off screen: the turn must stop and the slot must leave the host,
   * because the layout reuses slot ids and nothing is allowed to run unseen.
   * What was queued behind it comes back to the caller.
   */
  const handleClosePanel = useCallback(async (): Promise<QueuedUserInput[]> => {
    return engine.release().catch((error) => {
      console.error('[Lumo] Failed to release the panel turn:', error);
      return [] as QueuedUserInput[];
    });
  }, [engine]);

  const handleDequeue = useCallback(
    async (id: string): Promise<QueuedUserInput | null> => engine.dequeue(id),
    [engine],
  );

  /**
   * Leaving a conversation does not stop it.
   *
   * The host parks a reply that is still streaming and keeps running it (the
   * badge, the completion notification and the history list's running dot all
   * still track it), so nothing is returned to the composer: messages queued
   * behind that turn were written for *that* conversation and stay in its queue,
   * where the running turn still delivers them.
   *
   * The `abandon` command is therefore not sent here. It would abort the turn,
   * and its whole purpose is "throw this slot away" — which is what deleting or
   * closing still means, not what switching chats means.
   */
  const handleNewChat = useCallback(async (): Promise<void> => {
    await openConversation(null);
  }, [openConversation]);

  const handleSelectConversation = useCallback(
    async (id: string): Promise<void> => {
      setIsHistoryOpen(false);
      if (id === currentConversation?.id) return;
      await openConversationById(id);
    },
    [currentConversation?.id, openConversationById],
  );

  const handleDeleteConversation = useCallback(
    async (id: string) => {
      if (!(await removeConversation(id))) return;
      engine.forget(id);
    },
    [engine, removeConversation],
  );

  const handleClearAllConversations = useCallback(async () => {
    // Every panel, not just this one: the conversations are gone everywhere.
    engine.forgetAll();
    await clearAllConversations();
  }, [engine, clearAllConversations]);

  const handleDeleteMessage = useCallback(
    async (messageId: string) => {
      if (!currentConversation || isStreaming) return;
      const idx = currentConversation.messages.findIndex((m) => m.id === messageId);
      if (idx < 0) return;
      // Remove this message and everything after it.
      const updatedMessages = currentConversation.messages.slice(0, idx);
      // If all messages are deleted, remove the conversation entirely.
      if (updatedMessages.length === 0) {
        await removeConversation(currentConversation.id);
        engine.forget(currentConversation.id);
        return;
      }
      const updated: Conversation = {
        ...currentConversation,
        messages: updatedMessages,
        updatedAt: Date.now(),
      };
      await openConversation(updated);
      await saveConversation(updated);
    },
    [currentConversation, isStreaming, saveConversation, openConversation, removeConversation, engine],
  );

  const handleRegenerateMessage = useCallback(
    (messageId: string, getProvider: () => ProviderConfig | undefined, getModel: () => ModelConfig | undefined) => {
      if (!currentConversation || isStreaming) return;
      const provider = getProvider();
      const model = getModel();
      if (!provider || !model) return;
      // The trim, the variant archive and the new turn all belong to the turn
      // lifecycle now: the engine re-reads the conversation it is about to cut.
      engine.regenerate(messageId, { provider, model });
    },
    [currentConversation, isStreaming, engine],
  );

  const handleSwitchVariant = useCallback(
    async (variantIndex: number) => {
      if (!currentConversation || isStreaming) return;
      const messages = currentConversation.messages;
      if (messages.length === 0) return;

      const lastIdx = messages.length - 1;
      const lastMsg = messages[lastIdx]!;
      if (lastMsg.role !== 'assistant') return;

      const variants = lastMsg.variants ?? [];
      const totalSlots = variants.length + 1;
      if (variantIndex < 0 || variantIndex >= totalSlots) return;

      // If already showing this slot, no-op.
      const currentActive = lastMsg.activeVariantIndex ?? variants.length;
      if (variantIndex === currentActive) return;

      const isLatestSlot = variantIndex === variants.length;
      const updatedMsg: ChatMessage = {
        ...lastMsg,
        activeVariantIndex: isLatestSlot ? undefined : variantIndex,
      };

      const updatedMessages = [...messages.slice(0, lastIdx), updatedMsg];
      const updated: Conversation = {
        ...currentConversation,
        messages: updatedMessages,
        updatedAt: Date.now(),
      };

      await openConversation(updated);
      await saveConversation(updated);
    },
    [currentConversation, isStreaming, saveConversation, openConversation],
  );

  return {
    conversations,
    currentConversation,
    isHistoryOpen,
    setIsHistoryOpen,
    isStreaming,
    isCompacting,
    compactionNotice,
    streamingMessage,
    chatError,
    isRetrying,
    retryAttempt,
    liveUsage,
    liveMetrics,
    queuedInputs,
    appendedMessages,
    streamConversationId,
    handleSend,
    handleRetry,
    handleCompact,
    handleStop,
    handleDequeue,
    handleNewChat,
    handleSelectConversation,
    handleDeleteConversation,
    handleDeleteMessage,
    handleRegenerateMessage,
    handleSwitchVariant,
    handleClearAllConversations,
    handleClosePanel,
  };
}
