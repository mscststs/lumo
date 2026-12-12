import { Fragment, useLayoutEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { motion, AnimatePresence } from 'motion/react';
import {
  Conversation as ConversationContainer,
  ConversationContent,
  ConversationScrollButton,
} from '@/components/ai-elements/conversation';
import { MessageBubble } from '@/components/chat/MessageBubble';
import { CompactionDivider } from '@/components/chat/CompactionDivider';
import { ChatError } from '@/components/chat/ChatError';
import {
  useAnchorChatScroll,
  useAutoChatScroll,
  type ChatScrollApi,
} from '@/components/chat/useChatScroll';
import { useChatScrollMode } from '@/components/chat/useChatScrollMode';
import { MAX_RETRIES } from '@/lib/ai/retry-policy';
import { Button } from '@/components/ui/button';
import { useMessageDisplaySettings } from '@/components/chat/useMessageDisplaySettings';
import type { ChatErrorInfo } from '@/lib/ai/provider-error';
import {
  holdUnpersistedReply,
  mergeTranscript,
  type HeldReply,
} from '@/lib/conversation/message-merge';
import type { StepMetrics } from '@/lib/ai/step-metrics';
import type { ChatMessage, Conversation } from '@/types';

interface ChatMessageListProps {
  currentConversation: Conversation | null;
  isStreaming: boolean;
  /** True while old history is being folded into a checkpoint. */
  isCompacting?: boolean;
  /** The in-flight assistant turn, or `null` when it has nothing to show yet. */
  streamingMessage: ChatMessage | null;
  /**
   * Rows the slot already appended to the transcript (see
   * {@link SlotSnapshot.appended}).
   *
   * They are applied before the live reply so a closed segment replaces the
   * checkpoint the reader is looking at instead of appearing below it.
   */
  appendedMessages?: ChatMessage[];
  /**
   * The conversation the turn host is showing — authoritative while the panel's
   * own copy is still loading, which is why the reply hold keys on it.
   */
  streamConversationId?: string | null;
  /** Live TTFT/TPS of the in-flight generation, if one is being measured. */
  liveMetrics?: StepMetrics | null;
  chatError: ChatErrorInfo | null;
  isRetrying: boolean;
  retryAttempt: number;
  hasModels: boolean;
  /**
   * Opens the models page from the empty state.
   *
   * Without a model nothing can be sent, so the empty state is the one place
   * where a reader is definitely stuck — and a sentence telling them to go to
   * settings is not a way out.
   */
  onOpenModels?: () => void;
  onRetry: () => void;
  onDeleteMessage?: (messageId: string) => void;
  onRegenerateMessage?: (messageId: string) => void;
  onSwitchVariant?: (variantIndex: number) => void;
}

/**
 * The two scroll modes are two different *components*, not a flag inside one.
 *
 * Their scroll controllers own different hooks (`use-stick-to-bottom` vs. the
 * anchored controller), and calling both from one component would mount both
 * controllers at once — the bottom-follower would fight the anchor. Splitting
 * them keeps each mode's hook order intact; switching the mode in
 * Personalization therefore remounts the transcript, which is the right thing
 * to do anyway (the scroll position of one mode is meaningless in the other).
 */
export function ChatMessageList(props: ChatMessageListProps) {
  const mode = useChatScrollMode();
  return mode === 'anchor' ? <AnchorChatMessageList {...props} /> : <AutoChatMessageList {...props} />;
}

function AutoChatMessageList(props: ChatMessageListProps) {
  const scroll = useAutoChatScroll();
  return <ChatMessageListBody {...props} scroll={scroll} />;
}

function AnchorChatMessageList(props: ChatMessageListProps) {
  const scroll = useAnchorChatScroll();
  return <ChatMessageListBody {...props} scroll={scroll} />;
}

interface ChatMessageListBodyProps extends ChatMessageListProps {
  scroll: ChatScrollApi;
}

function ChatMessageListBody({
  currentConversation,
  isStreaming,
  isCompacting = false,
  streamingMessage,
  appendedMessages = [],
  streamConversationId = null,
  liveMetrics = null,
  chatError,
  isRetrying,
  retryAttempt,
  hasModels,
  onOpenModels,
  onRetry,
  onDeleteMessage,
  onRegenerateMessage,
  onSwitchVariant,
  scroll,
}: ChatMessageListBodyProps) {
  const { t } = useTranslation();
  const { scrollRef, contentRef, isAtBottom, scrollToBottom } = scroll;

  const { toolbar, autoCollapseReasoning, showTtft, showThroughput } =
    useMessageDisplaySettings();

  const persisted = currentConversation?.messages ?? [];
  const compaction = currentConversation?.compaction;
  // The seam is a chronological event, not the prompt-projection boundary: it
  // is drawn *after* the message that was newest when compaction ran, matching
  // pi which appends the compaction message at its chronological position. The
  // retained messages (and the summarized ones, kept for reading) stay above it.
  // Falls back to the projection boundary for records written before the anchor
  // existed.
  const compactionAnchorId =
    compaction?.triggeredAtMessageId ?? compaction?.firstKeptMessageId;

  // ─── Follow the newest content when the user sends ──────────────────────
  // When the reader is scrolled up reviewing history and then sends a message,
  // `use-stick-to-bottom` correctly does NOT auto-follow (it respects the
  // scroll position). But the expectation after sending is to see the new
  // message and the incoming reply, so both modes react here:
  //   auto   → scroll to the bottom
  //   anchor → hold the question at the top of the viewport
  const prevMessageCountRef = useRef(persisted.length);

  useLayoutEffect(() => {
    const prevCount = prevMessageCountRef.current;
    prevMessageCountRef.current = persisted.length;

    // A new user message was appended
    if (persisted.length > prevCount) {
      const lastMsg = persisted[persisted.length - 1];
      if (lastMsg?.role === 'user') {
        scroll.onUserMessageSent(lastMsg.id);
      }
    }
  }, [persisted.length, scroll]);

  const prevIsStreamingRef = useRef(isStreaming);

  useLayoutEffect(() => {
    const wasStreaming = prevIsStreamingRef.current;
    prevIsStreamingRef.current = isStreaming;

    // Streaming just started — the reply begins, not every render of it.
    if (isStreaming && !wasStreaming) {
      scroll.onStreamStart();
    }
  }, [isStreaming, scroll]);

  // The reply the reader is watching survives the hand-off to storage: the live
  // parts are cleared synchronously, the stored copy arrives after a re-read, and
  // the gap would otherwise show the answer vanishing and coming back.
  const lastLiveRef = useRef<HeldReply | null>(null);
  if (streamingMessage) {
    lastLiveRef.current = { message: streamingMessage, conversationId: streamConversationId };
  }
  const heldReply = holdUnpersistedReply(
    persisted,
    streamingMessage,
    lastLiveRef.current,
    streamConversationId,
  );
  if (!streamingMessage && !heldReply) lastLiveRef.current = null;

  // One merge for the stored history, the reply being watched, and the rows the
  // slot already appended. `lib/message-merge.ts` refuses rows that name another
  // conversation, so a stale snapshot cannot add a message to this transcript.
  const rendered = mergeTranscript(persisted, heldReply, appendedMessages, {
    rows: streamConversationId,
    shown: currentConversation?.id ?? null,
  });
  // Only a message that is *still* streaming gets the live affordances; a held
  // one is a finished reply that storage has simply not been read back into yet.
  const liveMessage = streamingMessage;

  // ─── Hold the question that is on screen ────────────────────────────────
  // The newest question is the transcript's reading anchor. Deriving it from
  // the rendered list (rather than from "a send happened") is what makes
  // opening a saved conversation in `anchor` mode start at that question
  // instead of at the bottom.
  //
  // Only two things hand the anchor over: a new question (reported by the send
  // effect above) and a transcript being shown for the first time / after a
  // conversation switch. Edits to older history — a delete, a variant swap —
  // must not yank the reader somewhere else.
  const anchorMessageId = useMemo(() => {
    for (let i = rendered.length - 1; i >= 0; i -= 1) {
      const candidate = rendered[i];
      if (candidate?.role === 'user') return candidate.id;
    }
    return null;
  }, [rendered]);

  const shownConversationId = currentConversation?.id ?? '';
  const shownConversationRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (shownConversationRef.current === shownConversationId) return;
    shownConversationRef.current = shownConversationId;
    // `null` when the conversation has no question yet: the anchored mode uses
    // it to release the room a previous question reserved.
    scroll.onTranscriptShown(anchorMessageId);
  }, [shownConversationId, anchorMessageId, scroll]);

  return (
    <ConversationContainer className="flex-1">
      <ConversationContent
        scrollRef={scrollRef}
        contentRef={contentRef}
        // The anchored controller owns the offset; a silent browser correction
        // would look exactly like a reader's gesture to it.
        className={scroll.disableScrollAnchoring ? '[overflow-anchor:none]' : undefined}
        // Reserved room so a question can be pinned to the top of the viewport
        // before its reply has grown tall enough to allow it. Only the anchored
        // mode asks for it; it must stay outside the measured content element.
        spacerRef={scroll.spacerRef ?? undefined}
      >
        {!hasModels && (
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <p className="text-sm text-muted-foreground">{t('sidebar.noModels')}</p>
            {onOpenModels && (
              <Button variant="outline" size="sm" onClick={onOpenModels}>
                {t('options.models.addModel')}
              </Button>
            )}
          </div>
        )}
        {rendered.map((msg, idx) => (
          <Fragment key={msg.id}>
            {/* A layout-only wrapper: `MessageBubble` animates itself in with a
                transform, and a transformed box reports a rect that moves. The
                anchor has to be measured on a box the animation cannot shift. */}
            <div data-message-id={msg.id}>
              <MessageBubble
                message={msg}
                isStreaming={isStreaming && msg.id === liveMessage?.id}
                onDelete={onDeleteMessage}
                onRegenerate={onRegenerateMessage}
                onSwitchVariant={onSwitchVariant}
                isLastAssistant={msg.role === 'assistant' && idx === rendered.length - 1}
                deleteCount={rendered.length - idx}
                toolbar={toolbar}
                autoCollapseReasoning={autoCollapseReasoning}
                showTtft={showTtft}
                showThroughput={showThroughput}
                liveMetrics={isStreaming && msg.id === liveMessage?.id ? liveMetrics : null}
              />
            </div>
            {compaction && compactionAnchorId === msg.id && (
              <CompactionDivider compaction={compaction} />
            )}
          </Fragment>
        ))}
        {(isStreaming || isCompacting) && !liveMessage && !chatError && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="flex items-center gap-2 text-muted-foreground text-sm py-1"
          >
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-muted-foreground/60 animate-pulse" />
            {isCompacting ? t('sidebar.compacting') : t('sidebar.thinking')}
          </motion.div>
        )}
        {/* Error display with retry controls */}
        <AnimatePresence>
          {chatError && (
            <ChatError
              error={chatError}
              isRetrying={isRetrying}
              retryAttempt={retryAttempt}
              maxRetries={MAX_RETRIES}
              onRetry={onRetry}
            />
          )}
        </AnimatePresence>
      </ConversationContent>
      <ConversationScrollButton isAtBottom={isAtBottom} scrollToBottom={scrollToBottom} />
    </ConversationContainer>
  );
}
