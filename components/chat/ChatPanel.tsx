import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion } from 'motion/react';
import { v4 as uuidv4 } from 'uuid';
import { ChatHeader } from '@/components/chat/ChatHeader';
import { ChatInput, type ChatInputHandle } from '@/components/chat/ChatInput';
import { ChatMessageList } from '@/components/chat/ChatMessageList';
import { CompactionNotice } from '@/components/chat/CompactionNotice';
import { ConversationFiles } from '@/components/chat/ConversationFiles';
import { ConversationHistory } from '@/components/chat/ConversationHistory';
import { useBackgroundTurns, useHeldConversations } from '@/lib/hooks/use-background-turns';
import { usePanelScope } from '@/lib/hooks/use-panel-scope';
import { useTabAttachAutofill } from '@/lib/hooks/use-tab-attach-autofill';
import { focusTab, focusWindow } from '@/lib/platform/focus-tab';
import {
  heldElsewhere,
  owningTabToFocus,
} from '@/lib/platform/background-turns';
import { useModelSelection } from '@/store/useModelSelection';
import { useChatStream } from '@/store/useChatStream';
import { useComposerDraft } from '@/store/useComposerDraft';
import { LUMO_FILE_REF_MIME } from '@/lib/shared/constants';
import { classifyDroppedContent } from '@/lib/conversation/drop-content';
import { fileRefContent } from '@/lib/conversation/file-drag';
import { importFiles, isDroppedImage } from '@/lib/conversation/file-import';
import { storeAttachedImage } from '@/lib/files/attachment';
import { buildPageContextAttachment } from '@/lib/conversation/page-context';
import { createTextAttachment } from '@/lib/conversation/text-attachment';
import { computeConversationContextUsage } from '@/lib/ai/context-usage';
import type { QuickActionDelivery } from '@/lib/prompt/quick-action-routing';
import { findQuickAction, quickActionPromptPath } from '@/lib/prompt/quick-actions';
import type { BuiltinCommandAction } from '@/lib/prompt/slash-commands';
import type { TextAttachment, QueuedUserInput } from '@/types';
import type { ContextMenuPendingData } from '@/lib/prompt/context-menu';

interface ChatPanelProps {
  /**
   * Storage slot — this panel's identity, and the suffix on its storage keys.
   *
   * Deliberately independent of where the panel sits on screen: it must stay
   * constant for the panel's whole lifetime, because the hooks below key their
   * state off it (see `panel-storage.ts`). Position comes in as the role flags.
   */
  slot: number;
  /** Whether to show the settings button (only on the rightmost panel) */
  showSettings: boolean;
  /** Whether to show the split window button (only on the leftmost panel) */
  showSplitButton: boolean;
  /** Whether to show the close button (every panel but the rightmost) */
  showClose: boolean;
  /** Callback when split button is clicked */
  onSplit?: () => void;
  /** Callback when close button is clicked */
  onClose?: () => void;
  /** Callback to open settings */
  onOpenSettings?: () => void;
  /** Currently occupied session IDs by other panels (to prevent sharing) */
  occupiedSessionIds: string[];
  /** Notify parent when this panel's session changes */
  onSessionChange?: (slot: number, sessionId: string | null) => void;
  /** Whether an external drag is happening (from browser or another panel) */
  isExternalDragActive?: boolean;
  /** Starts a reorder drag. Absent when there is nothing to reorder. */
  onReorderPointerDown?: (event: React.PointerEvent) => void;
  /** Whether this panel is being dragged, for cursor feedback. */
  isDragging?: boolean;
}

export interface ChatPanelHandle {
  /** Add images to this panel's input */
  addImages: (urls: string[]) => void;
  /** Add a text attachment to this panel's input */
  addTextAttachment: (attachment: TextAttachment) => void;
  /** Focus this panel's input */
  focus: () => void;
  /** Get the current conversation ID */
  getCurrentSessionId: () => string | null;
  /**
   * Give up this panel's host slot, before it leaves the screen.
   *
   * Called by the layout on a real close (X). The turn is not stopped: it keeps
   * running in the background and its conversation can be adopted back mid-stream
   * (the same rule `+` follows). Narrowing does not need this call at all — an
   * unmounted panel detaches in `useChatStream`'s teardown and keeps its slot.
   */
  closePanel: () => void;
  /**
   * Routing state for quick actions: whether this panel is executing (so a click
   * must go into the input), and whether the input holds user content (which only
   * decides where a prefill lands).
   */
  getRoutingState: () => { isBusy: boolean; hasUserContent: boolean };
  /**
   * Applies a quick action from the right-click menu.
   *
   * `delivery === 'send'` runs it immediately; `'prefill'` hands it to the
   * composer, which never overwrites a draft: a prompt is parked as an action,
   * context becomes a chip.
   */
  applyQuickAction: (pending: ContextMenuPendingData, delivery: QuickActionDelivery) => void;
}

/**
 * A fully independent chat panel with its own conversation state,
 * model selection, history, and input. Used as a child of SplitView.
 */
export const ChatPanel = forwardRef<ChatPanelHandle, ChatPanelProps>(function ChatPanel({
  slot,
  showSettings,
  showSplitButton,
  showClose,
  onSplit,
  onClose,
  onOpenSettings,
  occupiedSessionIds,
  onSessionChange,
  isExternalDragActive,
  onReorderPointerDown,
  isDragging,
}: ChatPanelProps, ref) {
  const { t } = useTranslation();
  const chatInputRef = useRef<ChatInputHandle>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isInternalDrag, setIsInternalDrag] = useState(false);
  /**
   * Which blank chat this panel is showing, for
   * `useTabAttachAutofill`: `+` and `/new` start a new one, so each gets its own
   * seed even when the previous blank chat never sent anything.
   */
  const [newChatEpoch, setNewChatEpoch] = useState(0);

  /**
   * The blank chat a right-click action has already been sent into.
   *
   * A blank chat stops being blank when its turn writes its conversation, but that
   * write is asynchronous — and so is the `chrome.tabs` read behind the page chip.
   * Either can land after the action has sent and emptied the composer, which left
   * a page chip in the input of the chat that had just been summarised. Keying on
   * the epoch makes the two mutually exclusive by state rather than by timing.
   */
  const [consumedEpoch, setConsumedEpoch] = useState<number | null>(null);
  const consumedEpochRef = useRef<number | null>(null);
  const dragCounterRef = useRef(0);

  const {
    currentModelValue,
    allModels,
    providers,
    isLoaded: isModelLoaded,
    getSelectedProvider,
    getSelectedModel,
    canAcceptImages,
    handleModelChange,
    loadData,
    selectedProviderId,
    selectedModelId,
  } = useModelSelection({ slot });

  const {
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
    isConversationReady,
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
  } = useChatStream({ slot, occupiedSessionIds });

  /**
   * The composer's draft, restored from storage and written back as it changes.
   *
   * Read here rather than inside `ChatInput` because the panel has to know
   * whether the draft is back *before* it renders the composer (a restored draft
   * must be initial state, never an update racing a quick action or the user),
   * and because quick-action routing needs the answer even while the composer
   * is not mounted yet.
   */
  const {
    isReady: isDraftReady,
    draft: restoredDraft,
    hasDraft: composerHasDraft,
    save: saveDraft,
    flush: flushDraft,
    append: appendToDraft,
  } = useComposerDraft({ slot: slot });

  /**
   * Messages still waiting behind the turn, mirrored into a ref.
   *
   * Teardown has no access to the current render, and a queue that was handed
   * back by the turn that is ending must not be lost because the panel went away
   * first.
   */
  const queuedInputsRef = useRef(queuedInputs);
  queuedInputsRef.current = queuedInputs;

  /**
   * A panel leaving the screen with messages still queued puts them in the draft.
   *
   * Both ways a panel disappears land here: closed with X, or taken off screen
   * because the window got too narrow. The queue never reached the model, so its
   * text belongs to the user; the slot's draft is where it will still be when the
   * same slot is opened again.
   */
  useEffect(() => {
    return () => {
      const pending = queuedInputsRef.current;
      if (pending.length === 0) return;
      appendToDraft(
        pending.map((item) => ({
          text: item.text,
          images: item.images,
          textAttachments: item.textAttachments,
        })),
      );
    };
  }, [appendToDraft]);

  /**
   * The draft the composer will mount with.
   *
   * Memoised so the prop stays identity-stable: `ChatInput` reads it once, as
   * initial state, and a new object on every render would suggest otherwise to
   * whoever reads this next.
   */
  const initialDraft = useMemo(
    () =>
      restoredDraft
        ? {
            text: restoredDraft.text,
            images: restoredDraft.images,
            textAttachments: restoredDraft.textAttachments,
          }
        : undefined,
    [restoredDraft],
  );

  /**
   * Context-window occupancy for the composer's ring.
   *
   * Derived from the visible conversation plus the in-flight reply, so the
   * number tracks what the model would actually be sent. `streamingMessage`
   * stands in for the assistant turn until it is persisted into the
   * conversation, which keeps the estimate from briefly collapsing mid-stream.
   */
  const contextUsage = useMemo(() => {
    if (!currentConversation) return null;
    // A panel that attached mid-turn loads the conversation including the last
    // checkpoint of the very message that is still streaming. Counting both
    // would double the in-flight reply in the estimate, so the pending copy
    // stands in for its persisted twin.
    const messages =
      isStreaming && streamingMessage
        ? currentConversation.messages.filter((message) => message.id !== streamingMessage.id)
        : currentConversation.messages;
    return computeConversationContextUsage({
      conversation: { ...currentConversation, messages },
      model: getSelectedModel(),
      ...(isStreaming && streamingMessage ? { pendingParts: streamingMessage.parts } : {}),
      ...(liveUsage ? { liveUsage } : {}),
    });
  }, [currentConversation, isStreaming, streamingMessage, liveUsage, getSelectedModel]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Notify parent when session changes
  useEffect(() => {
    onSessionChange?.(slot, currentConversation?.id ?? null);
  }, [slot, currentConversation?.id, onSessionChange]);

  // ─── Track internal drag origin ──────────────────────────────────────────
  useEffect(() => {
    const handleDragStart = () => { setIsInternalDrag(true); };
    const handleDragEnd = () => { setIsInternalDrag(false); };
    document.addEventListener('dragstart', handleDragStart);
    document.addEventListener('dragend', handleDragEnd);
    return () => {
      document.removeEventListener('dragstart', handleDragStart);
      document.removeEventListener('dragend', handleDragEnd);
    };
  }, []);

  const handleOpenSettings = () => {
    if (onOpenSettings) {
      onOpenSettings();
    } else {
      chrome.runtime.openOptionsPage();
    }
  };

  /**
   * Puts queued messages back into the draft.
   *
   * A queued entry is the user's own text: whenever the turn it was waiting for
   * is abandoned — stopped, switched away from, withdrawn from the strip, or
   * replaced by a failure the user has to act on — it returns to the composer
   * instead of disappearing. Attachments come back with it, in order.
   */
  const restoreQueued = useCallback((items: QueuedUserInput[]) => {
    if (items.length === 0) return;
    for (const item of items) {
      if (item.images.length > 0) chatInputRef.current?.addImages(item.images);
      for (const attachment of item.textAttachments) {
        chatInputRef.current?.addTextAttachment(attachment);
      }
      if (item.text) chatInputRef.current?.prefill(item.text);
    }
  }, []);

  const onStop = useCallback(() => {
    // The turn lives in the background host now, so the queue it hands back
    // arrives asynchronously.
    void handleStop().then((items) => restoreQueued(items));
  }, [handleStop, restoreQueued]);

  const onDequeue = useCallback(
    (id: string) => {
      void handleDequeue(id).then((withdrawn) => {
        if (!withdrawn) return;
        restoreQueued([withdrawn]);
        chatInputRef.current?.focus();
      });
    },
    [handleDequeue, restoreQueued],
  );

  const onNewChat = () => {
    // Nothing comes back to the composer: leaving a conversation does not stop it,
    // so messages queued behind it still belong to that turn (`+` is a switch, not
    // a cancel). Only Stop, a withdrawn entry and a released panel hand text back.
    void handleNewChat();
    // A fresh blank chat, so a tab-scoped panel attaches its page again even if
    // the user removed the chip from the previous one.
    setNewChatEpoch((epoch) => epoch + 1);
    requestAnimationFrame(() => {
      chatInputRef.current?.focus();
    });
  };

  /**
   * Hands a payload to the turn.
   *
   * Returns `false` when nothing can accept it, so the caller keeps what it holds
   * (composer text, a parked action) instead of dropping the user's input.
   */
  const onSend = useCallback(
    (input: string, images: string[], textAttachments: TextAttachment[]): boolean => {
      if (!Boolean(getSelectedProvider() && getSelectedModel()) && !isStreaming && !isCompacting) {
        return false;
      }
      void handleSend(input, images, textAttachments, getSelectedProvider, getSelectedModel, selectedProviderId, selectedModelId);
      return true;
    },
    [
      handleSend,
      getSelectedProvider,
      getSelectedModel,
      selectedProviderId,
      selectedModelId,
      isStreaming,
      isCompacting,
    ],
  );

  /**
   * Built-in slash commands recognised by the composer.
   *
   * The input box only *names* the action — the targets (conversation, side
   * panel document) live here. `/new` reuses the header's new-chat path so the
   * two stay identical; `/exit` closes the side panel document itself.
   */
  const onCommand = useCallback(
    (action: BuiltinCommandAction) => {
      if (action === 'new-chat') {
        onNewChat();
        return;
      }
      if (action === 'close-panel') {
        // Side panel documents may call `window.close()` (Chrome 116+). There
        // is no `chrome.sidePanel.close`; falling through silently would leave
        // the user staring at a panel that ignored `/exit`.
        //
        // Start the draft write before the document starts dying: `pagehide`
        // also flushes, but only synchronous work is guaranteed by then, while
        // a transaction already opened here has the best chance of committing.
        flushDraft();
        try {
          window.close();
        } catch (error) {
          console.error('[Lumo] Failed to close the side panel:', error);
        }
        return;
      }
      if (action === 'compact') {
        handleCompact(getSelectedProvider, getSelectedModel);
      }
    },
    // onNewChat is recreated every render (it closes over handleNewChat); the
    // body only needs a stable call site, which this provides.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [handleNewChat, handleCompact, getSelectedProvider, getSelectedModel, flushDraft],
  );

  /** Resolve a dragged or right-clicked image source (data URL or remote URL) into a data URL. */
  const resolveImageSrc = useCallback(async (src: string): Promise<string | null> => {
    if (src.startsWith('data:')) {
      return src.startsWith('data:image/') ? src : null;
    }
    try {
      const blob = await fetch(src).then((res) => res.blob());
      if (!blob.type.startsWith('image/')) return null;
      return await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (ev) => resolve(ev.target?.result as string);
        reader.onerror = () => reject(new Error(`Failed to read image blob from ${src}`));
        reader.readAsDataURL(blob);
      });
    } catch {
      return null;
    }
  }, []);

  // ─── Quick actions from the right-click menu ──────────────────────────────

  /**
   * Builds the attachments a quick action contributes, in the order the model
   * should read them: page identity first (so it knows what it is looking at),
   * then the selected text.
   *
   * The image is resolved separately because it needs an async fetch and only
   * applies to vision models.
   */
  const buildQuickActionAttachments = useCallback(
    (pending: ContextMenuPendingData): TextAttachment[] => {
      const attachments: TextAttachment[] = [
        buildPageContextAttachment(
          uuidv4(),
          pending.pageContext,
          t('sidebar.pageContextAttachment'),
        ),
      ];

      if (pending.text) {
        attachments.push(createTextAttachment(pending.text, 'text/plain'));
      }

      return attachments;
    },
    [t],
  );

  /**
   * Writes one image's bytes into the shared library and returns the reference.
   *
   * The one write path for every image that enters a message — pasted, dropped,
   * picked, or attached by a right-click action — so the composer, the
   * transcript and the prompt all hold the same thing: a path.
   *
   * The file is written under this panel's conversation when there is one, so it
   * belongs to the chat that attached it; with no chat open the write is still
   * worth doing, it just carries no tag. A write that fails returns `null` and
   * costs the user one attachment, which is the same outcome as the paste never
   * happening — not a reason to fail a turn.
   */
  const persistImage = useCallback(
    async (dataUrl: string): Promise<string | null> => {
      try {
        const stored = await storeAttachedImage(dataUrl, {
          conversationId: currentConversation?.id,
        });
        return stored?.ref ?? null;
      } catch (error) {
        console.error('[lumo] failed to store an attached image:', error);
        return null;
      }
    },
    [currentConversation?.id],
  );

  /**
   * Resolves the action's image into a stored attachment, or falls back to a
   * text attachment holding the URL when the fetch is blocked by CORS or the
   * model cannot see images.
   */
  const resolveQuickActionImage = useCallback(
    async (
      imageUrl: string,
    ): Promise<{ images: string[]; textAttachments: TextAttachment[] }> => {
      if (canAcceptImages()) {
        const dataUrl = await resolveImageSrc(imageUrl);
        const ref = dataUrl ? await persistImage(dataUrl) : null;
        if (ref) return { images: [ref], textAttachments: [] };
      }
      // Degrade to the URL as text rather than dropping the payload: the model
      // may still be able to reason about it, and the user sees what happened.
      return {
        images: [],
        textAttachments: [createTextAttachment(imageUrl, 'text/plain')],
      };
    },
    [canAcceptImages, persistImage, resolveImageSrc],
  );

  /**
   * Delivers a right-click action to this panel.
   *
   * Exactly two outcomes, decided by routing (`delivery`) and by whether a turn
   * can be started at all:
   *
   * - **Send.** The prompt, the page identity and the selected text go to the turn
   *   as one message, then the composer is emptied — text, images, every chip,
   *   and the stored draft. A click outranks the blank chat and the draft
   *   (`新对话 < 草稿 < 右键拉起`), and leaving anything behind would attach it to
   *   the user's next message as though it were still pending; the seeded page
   *   chip in particular would be a second copy of the identity just sent.
   * - **Prefill.** The panel is executing (or the action carries no question, or
   *   nothing can accept a turn yet): everything is written into the composer
   *   instead, where the user can see it and send it when the panel is free.
   *
   * `prefill` is *never* a silent drop and never a merge behind the user's back:
   * if the send is refused because no model is selected, the click falls back to
   * the composer so it still has a visible result.
   *
   * The prompt is localised here rather than in the worker (a service worker
   * cannot load a translation bundle, see `lib/platform/worker-copy.ts`), so the
   * text follows the language the user is reading now.
   */
  const runQuickAction = useCallback(
    (pending: ContextMenuPendingData, delivery: QuickActionDelivery) => {
      void (async () => {
        const action = findQuickAction(pending.actionId);
        const promptPath = action ? quickActionPromptPath(action) : undefined;

        const attachments = buildQuickActionAttachments(pending);
        let images: string[] = [];

        if (pending.type === 'image' && pending.imageUrl) {
          const resolved = await resolveQuickActionImage(pending.imageUrl);
          images = resolved.images;
          attachments.push(...resolved.textAttachments);
        }

        /** Everything this click carries, written into the composer. */
        const prefill = (prompt?: string) => {
          if (images.length > 0) chatInputRef.current?.addImages(images);
          for (const attachment of attachments) {
            chatInputRef.current?.addTextAttachment(attachment);
          }
          if (prompt) chatInputRef.current?.prefill(prompt);
          chatInputRef.current?.focus();
        };

        // No prompt: "Ask about this page" is context, not an instruction. The
        // only thing it can do is hand over the identity.
        if (!promptPath) {
          prefill();
          return;
        }

        const prompt = t(promptPath);

        // The panel may have started a turn between the routing decision and this
        // delivery (it is asynchronous: an image has to be fetched). The rule is
        // about the panel's state *now*, so it is re-checked here rather than
        // trusted from the caller.
        if (delivery !== 'send' || isStreaming || isCompacting) {
          prefill(prompt);
          return;
        }

        // Nothing can accept a turn (no model selected). The click must still
        // have a visible result, so it lands in the composer — the panel's own
        // empty state explains what is missing (`sidebar.noModels`).
        if (!onSend(prompt, images, attachments)) {
          prefill(prompt);
          return;
        }

        // Sent: the composer goes with it, and this blank chat has now been
        // consumed — no page chip belongs in the input of a chat the action just
        // filled (`+` starts a new epoch and earns one again).
        consumedEpochRef.current = newChatEpoch;
        setConsumedEpoch(newChatEpoch);
        chatInputRef.current?.clearComposer();
      })();
    },
    [
      buildQuickActionAttachments,
      resolveQuickActionImage,
      onSend,
      isStreaming,
      isCompacting,
      newChatEpoch,
      t,
    ],
  );

  /**
   * A quick action that arrived before the panel could apply it.
   *
   * On a cold open the side panel mounts and dispatches the action while its
   * providers are still being read from `chrome.storage`. Acting immediately
   * would hit `handleSend`'s `if (!provider || !model) return` guard and drop the
   * action silently — exactly the bug where picking a menu item with the panel
   * closed only opened the panel. It would also misread `isVisionModel()` as
   * false and downgrade images to plain URLs.
   *
   * Also holds the action until the composer has read its stored draft, because a
   * context-only delivery writes chips into it.
   */
  const deferredActionRef = useRef<
    { pending: ContextMenuPendingData; delivery: QuickActionDelivery } | null
  >(null);

  const applyQuickAction = useCallback(
    (pending: ContextMenuPendingData, delivery: QuickActionDelivery) => {
      // The composer is the target of the delivery, so it has to exist before the
      // action can land. `isDraftReady` is what mounts it.
      if (!isModelLoaded || !isDraftReady) {
        // Last one wins: a newer action supersedes a stale one.
        deferredActionRef.current = { pending, delivery };
        return;
      }
      runQuickAction(pending, delivery);
    },
    [isModelLoaded, isDraftReady, runQuickAction],
  );

  useEffect(() => {
    if (!isModelLoaded || !isDraftReady) return;
    const deferred = deferredActionRef.current;
    if (!deferred) return;
    deferredActionRef.current = null;
    runQuickAction(deferred.pending, deferred.delivery);
  }, [isModelLoaded, isDraftReady, runQuickAction]);

  useImperativeHandle(ref, () => ({
    addImages: (urls: string[]) => chatInputRef.current?.addImages(urls),
    addTextAttachment: (attachment: TextAttachment) =>
      chatInputRef.current?.addTextAttachment(attachment),
    focus: () => chatInputRef.current?.focus(),
    getCurrentSessionId: () => currentConversation?.id ?? null,
    // Closing a column is not just an unmount: the slot id has to leave the host,
    // because the layout reuses ids — but the turn keeps running (parked) and is
    // adopted back when the conversation is opened.
    closePanel: () => {
      handleClosePanel();
    },
    getRoutingState: () => ({
      // Compacting is executing too: starting another turn on top of a summary
      // rebuild is the same mistake as typing into a streaming panel.
      isBusy: isStreaming || isCompacting,
      // Before the composer mounts there is no live state to ask, so the
      // persisted draft answers instead of a blanket `false` — otherwise a
      // prefill would treat a panel that is about to restore a draft as empty.
      hasUserContent: chatInputRef.current?.hasUserContent() ?? composerHasDraft(),
    }),
    applyQuickAction,
  }), [
    currentConversation?.id,
    isStreaming,
    isCompacting,
    applyQuickAction,
    composerHasDraft,
    handleClosePanel,
  ]);

  const onRetry = () => {
    handleRetry(getSelectedProvider, getSelectedModel);
  };

  const onRegenerate = useCallback(
    (messageId: string) => {
      handleRegenerateMessage(messageId, getSelectedProvider, getSelectedModel);
    },
    [handleRegenerateMessage, getSelectedProvider, getSelectedModel],
  );

  /**
   * Filter conversations that are occupied by other panels
   */
  const filteredConversations = conversations.filter(
    (c) => !occupiedSessionIds.includes(c.id) || c.id === currentConversation?.id,
  );

  /** Turns running anywhere in the extension, including orphaned ones. */
  const backgroundTurns = useBackgroundTurns();
  /** Conversations another panel holds — opening one here would be a second writer. */
  const heldConversations = useHeldConversations();
  const scope = usePanelScope();

  /**
   * Deleting the open conversation (or clearing them all) leaves the panel on a
   * blank chat, which is a new chat for the same purpose as `+`: it earns a
   * seed, so the page is attached there too.
   */
  const previousConversationIdRef = useRef<string | null>(null);
  useEffect(() => {
    const id = currentConversation?.id ?? null;
    if (previousConversationIdRef.current !== null && id === null) {
      setNewChatEpoch((epoch) => epoch + 1);
    }
    previousConversationIdRef.current = id;
  }, [currentConversation?.id]);

  /**
   * A tab-scoped panel starts a blank chat with its own page attached.
   *
   * `isConversationReady` is part of the test because the restore starts from
   * `null`: without it a panel that is about to reopen a conversation would look
   * blank and the chip would land in someone else's chat.
   */
  useTabAttachAutofill({
    scope,
    isNewChat: isConversationReady && currentConversation === null,
    composerReady: isDraftReady,
    newChatEpoch,
    // Seeding is the lowest-priority writer of the composer: a restored draft
    // outranks it, and so does a right-click action that has already sent into this
    // blank chat (see `shouldAutoAttachTab`).
    composerHasDraft: restoredDraft !== null,
    blankChatConsumed: consumedEpoch === newChatEpoch,
    attach: (attachment) => {
      // A read that was already in flight when the action sent would otherwise add
      // the chip to a chat that is no longer blank.
      if (consumedEpochRef.current === newChatEpoch) return;
      chatInputRef.current?.addAutoContextAttachment(attachment);
    },
  });

  const runningIds = useMemo(
    () => new Set(backgroundTurns.map((turn) => turn.conversationId)),
    [backgroundTurns],
  );

  /**
   * Wrap handleSelectConversation to prevent selecting occupied sessions, and to
   * send the user to a background turn's own tab *when that tab would show it*.
   *
   * The test is `owningTabToFocus`, not "does the tab exist". A conversation
   * the user parked by switching chats in that very panel still has a live tab,
   * but that tab is now showing the conversation they moved to — going there
   * lands on the wrong chat. Nor is "is the turn detached" enough: in tab-owned
   * mode (`tab + isolated`) closing a tab's panel destroys it and clears that
   * tab's entry, so the reply has nothing to come back to there and travelling
   * would strand the user on a tab with no panel. Only a turn with a panel view
   * still bound to it — not in front, parked nowhere — is worth travelling to;
   * otherwise the turn is adopted into this panel, which the host does by
   * re-binding the slot (`adoptable`) so the reply keeps arriving mid-stream.
   *
   * Picking a row is a commit, so the overlay retracts here rather than inside
   * `handleSelectConversation`: that only covers the outcome where the
   * conversation lands in this panel. A redirect leaves this document — and in
   * window scope this panel — exactly as it was, so closing it only there meant
   * the history was still open when the user came back.
   */
  const handleSelectConversationFiltered = useCallback(
    async (id: string) => {
      if (occupiedSessionIds.includes(id) && id !== currentConversation?.id) {
        return; // Cannot select a session occupied by another panel
      }
      // Before the navigation, not after it: the row is chosen, so the list has
      // done its job. Closing first also means the slide-out is not held back by
      // a `chrome.tabs` round trip, and a failed focus falls through to adopting
      // the conversation here — which closes the overlay anyway.
      setIsHistoryOpen(false);
      const background = backgroundTurns.find((turn) => turn.conversationId === id);
      const tabToFocus = owningTabToFocus(background, scope?.tabId ?? null);
      if (tabToFocus !== null && (await focusTab(tabToFocus))) {
        return;
      }
      // Open somewhere else (and not running): go there instead of becoming a
      // second writer of the same record.
      const holder = heldElsewhere(heldConversations, id, {
        scope,
        slot,
      });
      if (holder) {
        const reached =
          holder.scope.tabId != null
            ? await focusTab(holder.scope.tabId)
            : await focusWindow(holder.scope.windowId);
        if (reached) return;
      }
      await handleSelectConversation(id);
    },
    [
      occupiedSessionIds,
      currentConversation?.id,
      backgroundTurns,
      heldConversations,
      slot,
      scope,
      setIsHistoryOpen,
      handleSelectConversation,
    ],
  );

  // ─── File reference (from ConversationFiles panel, or an options-page drag) ─

  const addFileReference = useCallback((fileName: string) => {
    const attachment: TextAttachment = {
      id: uuidv4(),
      kind: 'file-ref',
      mediaType: 'text/plain',
      content: fileRefContent(fileName),
      preview: fileName,
      label: t('sidebar.files.file'),
    };
    chatInputRef.current?.addTextAttachment(attachment);
    chatInputRef.current?.focus();
  }, [t]);

  // ─── Drag-and-drop (per panel) ────────────────────────────────────────────

  const handlePanelDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (isInternalDrag) return;
    dragCounterRef.current += 1;
    if (dragCounterRef.current === 1) {
      setIsDragOver(true);
    }
  }, [isInternalDrag]);

  const handlePanelDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (isInternalDrag) return;
    dragCounterRef.current -= 1;
    if (dragCounterRef.current === 0) {
      setIsDragOver(false);
    }
  }, [isInternalDrag]);

  const handlePanelDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
  }, []);

  const addTextAttachmentFromDrop = (content: string, mediaType: 'text/plain' | 'text/html') => {
    chatInputRef.current?.addTextAttachment(createTextAttachment(content, mediaType));
  };

  const addImagesFromFiles = (files: File[]) => {
    void Promise.all(
      files.map(
        (file) =>
          new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onload = (ev) => resolve(ev.target?.result as string);
            reader.readAsDataURL(file);
          }),
      ),
    ).then((urls) => {
      chatInputRef.current?.addImages(urls);
    });
  };

  /**
   * Every file that arrives from outside the browser: the desktop, a file
   * manager, or the composer's attach button.
   *
   * One path for all of them, because the answer must not depend on how the file
   * got here. Each file lands in the same storage the agent's own `file_write`
   * uses, tagged with this panel's conversation so it joins the conversation
   * file list. With no chat open the tag is simply absent — the file is still
   * stored, it just reads as "Manual / Unknown", which is the honest answer and
   * better than fabricating a conversation for it.
   *
   * An image is the one kind of file that is also *about* a message, so it is
   * written by `persistImage` as the composer takes it rather than imported here;
   * the message then carries its path. Whether the model can *see* it is decided
   * at send time (`lib/ai/prompt-images.ts`), where a model without vision gets a
   * text placeholder instead of the bytes — and the path either way.
   *
   * Images get no reference chip: the thumbnail already stands for them in the
   * composer, and two rows for one file would be a duplicate to remove twice.
   */
  const addFiles = useCallback((files: File[]) => {
    const images = files.filter(isDroppedImage);
    const others = files.filter((file) => !isDroppedImage(file));

    if (images.length > 0) {
      addImagesFromFiles(images);
    }

    // Images are not imported here: the composer writes each one into the library
    // itself (`persistImage`), so one attachment is one file and the message can
    // point at it. Importing here as well is what used to store every dropped
    // image twice.
    if (others.length === 0) return;
    void importFiles(others, { conversationId: currentConversation?.id }).then((names) => {
      for (const name of names) addFileReference(name);
    });
  }, [currentConversation?.id, addFileReference]);

  const handlePanelDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setIsDragOver(false);

    if (isInternalDrag) return;

    const dataTransfer = e.dataTransfer;

    /**
     * A file row dragged out of the options page (`options.html#files`) lands
     * here rather than in `ChatInput`: the drag started in another document, so
     * this panel never saw a `dragstart` and `isInternalDrag` is false. The
     * custom MIME type survives the cross-document drag, so honour it before
     * the text/HTML classification below turns `[filename: name]` into plain text.
     */
    const droppedFileName = dataTransfer.getData(LUMO_FILE_REF_MIME);
    if (droppedFileName) {
      addFileReference(droppedFileName);
      return;
    }

    /**
     * Files from the OS. Returned from unconditionally: such a drop carries no
     * `text/html` and no `text/plain`, so falling through to the classification
     * below could only produce an empty or nonsensical attachment.
     */
    if (dataTransfer.files.length > 0) {
      addFiles(Array.from(dataTransfer.files));
      return;
    }

    // Classify the dropped HTML/text into pure text, pure images, or mixed content.
    const htmlData = dataTransfer.getData('text/html');
    const textData = dataTransfer.getData('text/plain');
    const classified = classifyDroppedContent(htmlData, textData);

    switch (classified.type) {
      case 'text':
        if (classified.text?.trim()) {
          addTextAttachmentFromDrop(classified.text, 'text/plain');
        }
        return;

      case 'html':
        // Mixed text + images (or preserved HTML): keep as an HTML attachment.
        if (classified.html?.trim()) {
          addTextAttachmentFromDrop(classified.html, 'text/html');
        }
        return;

      case 'image': {
        // Pure image selection: extract all image sources.
        if (!classified.images?.length) {
          // Nothing resolvable: keep the HTML so the content is not lost.
          if (classified.html?.trim()) {
            addTextAttachmentFromDrop(classified.html, 'text/html');
          }
          return;
        }
        void Promise.all(classified.images.map(resolveImageSrc))
          .then((urls) => urls.filter((url): url is string => url !== null))
          .then((urls) => {
            if (urls.length > 0) {
              chatInputRef.current?.addImages(urls);
            } else if (classified.html?.trim()) {
              addTextAttachmentFromDrop(classified.html, 'text/html');
            }
          });
        return;
      }
    }
  }, [isInternalDrag, resolveImageSrc, addFileReference, addFiles]);

  // ─── Internal drops (transcript chip → input) ─────────────────────────────

  const addInternalTextDrop = useCallback((text: string) => {
    addTextAttachmentFromDrop(text, 'text/plain');
    chatInputRef.current?.focus();
  }, []);

  /**
   * Re-attaches a text attachment dragged from a transcript card into the input.
   * The full attachment round-trips through the drag payload, so `kind`/`label`
   * (e.g. a `page-context` chip) are preserved rather than degrading to text.
   * A fresh id avoids collisions with the card left behind in the transcript.
   */
  const addInternalAttachmentDrop = useCallback((attachment: TextAttachment) => {
    chatInputRef.current?.addTextAttachment({ ...attachment, id: uuidv4() });
    chatInputRef.current?.focus();
  }, []);

  return (
    <div
      className="relative flex flex-col h-full w-full bg-background overflow-hidden"
      onDragEnter={handlePanelDragEnter}
      onDragLeave={handlePanelDragLeave}
      onDragOver={handlePanelDragOver}
      onDrop={handlePanelDrop}
    >
      {/* Drag overlay */}
      <AnimatePresence>
        {(isDragOver || isExternalDragActive) && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: isDragOver ? 1 : 0.5 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 z-40 flex items-center justify-center bg-background/60 backdrop-blur-sm border-2 border-dashed border-chat-user/50 rounded-lg pointer-events-none"
          >
            <div className="text-sm text-chat-user font-medium">
              {t('sidebar.dropHere')}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {isHistoryOpen && (
          <ConversationHistory
            conversations={filteredConversations}
            currentId={currentConversation?.id ?? null}
            runningIds={runningIds}
            onSelect={handleSelectConversationFiltered}
            onDelete={handleDeleteConversation}
            onClearAll={handleClearAllConversations}
            onClose={() => setIsHistoryOpen(false)}
          />
        )}
      </AnimatePresence>

      <ChatHeader
        currentModelValue={currentModelValue}
        allModels={allModels}
        providers={providers}
        onModelChange={handleModelChange}
        onNewChat={onNewChat}
        onOpenHistory={() => setIsHistoryOpen(true)}
        onOpenSettings={showSettings ? handleOpenSettings : undefined}
        onClose={showClose ? onClose : undefined}
        showSplitButton={showSplitButton}
        onSplit={onSplit}
        onReorderPointerDown={onReorderPointerDown}
        isDragging={isDragging}
      />

      <ChatMessageList
        currentConversation={currentConversation}
        isStreaming={isStreaming}
        isCompacting={isCompacting}
        streamingMessage={streamingMessage}
        appendedMessages={appendedMessages}
        streamConversationId={streamConversationId}
        liveMetrics={liveMetrics}
        chatError={chatError}
        isRetrying={isRetrying}
        retryAttempt={retryAttempt}
        hasModels={allModels.length > 0}
        onOpenModels={handleOpenSettings}
        onRetry={onRetry}
        onDeleteMessage={handleDeleteMessage}
        onRegenerateMessage={onRegenerate}
        onSwitchVariant={handleSwitchVariant}
      />

      <ConversationFiles
        conversationId={currentConversation?.id ?? null}
        onReference={addFileReference}
      />

      <CompactionNotice notice={compactionNotice} />

      {/*
        The composer mounts only once the stored draft has been read, so the
        restored text is its *initial* state rather than an update racing the
        user or a quick action. Until then the slot is empty, which is invisible:
        the panel is still animating in from width 0 and the read is a single
        IndexedDB get. Quick actions wait for the same signal
        (`applyQuickAction`), so nothing can land in a composer that is not
        there yet.
      */}
      {isDraftReady && (
        <ChatInput
          ref={chatInputRef}
          initialDraft={initialDraft}
          onDraftChange={saveDraft}
          isStreaming={isStreaming || isCompacting}
          contextUsage={contextUsage}
          onSend={onSend}
          onStop={onStop}
          queuedInputs={queuedInputs}
          onDequeue={onDequeue}
          onCommand={onCommand}
          isInternalDrag={isInternalDrag}
          onInternalFileDrop={addFileReference}
          onInternalTextDrop={addInternalTextDrop}
          onInternalAttachmentDrop={addInternalAttachmentDrop}
          onFilesPicked={addFiles}
          persistImage={persistImage}
        />
      )}
    </div>
  );
});
