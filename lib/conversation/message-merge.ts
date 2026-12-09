/**
 * The transcript the reader sees, from three sources that overlap.
 *
 * - `persisted`: the stored conversation record.
 * - `streaming`: the assistant turn being generated right now. It is stored
 *   under the same id at every checkpoint, so it must replace its persisted twin
 *   *in place* rather than appear twice.
 * - `appended`: the rows the slot has committed to the transcript: the outgoing
 *   message, what a steering boundary closed, and the message it delivered.
 *   The write is durable but reading it back is asynchronous, so the view applies
 *   the rows it was handed instead of showing the stale checkpoint it still has.
 *   A message that is still *queued* is deliberately absent: it waits in the
 *   composer's strip (the place it will leave from) until the loop delivers it.
 *
 * Keeping this in one pure function is what makes the ordering and the
 * de-duplication testable: the component only maps over the result.
 */

import type { ChatMessage } from '@/types';

/**
 * Whether rows published for one conversation may enter the transcript of another.
 *
 * Only the unambiguous foreign case is refused: both sides name a conversation and
 * they differ. A `null` on either side is "not named yet" — the send that creates a
 * conversation, or the blank chat it creates it in — and dropping those rows is
 * what made a just-sent message disappear for a round trip.
 *
 * This is deliberately *not* the display rule (`lib/turn-host/snapshot-scope.ts`),
 * which is stricter because a panel must not keep rendering a conversation it left.
 * Merge answers "may these rows be combined"; display answers "may these rows be
 * shown at all".
 */
export function rowsBelongToConversation(
  rowsConversationId: string | null,
  shownConversationId: string | null,
): boolean {
  if (rowsConversationId === null || shownConversationId === null) return true;
  return rowsConversationId === shownConversationId;
}

export function mergeTranscript(
  persisted: readonly ChatMessage[],
  streaming: ChatMessage | null,
  appended: readonly ChatMessage[] = [],
  /**
   * The conversation `streaming`/`appended` were published for, and the one the
   * transcript on screen is. Required whenever either source is non-empty: the rows
   * are *appended* rather than matched by id, so a row from another conversation
   * would land at the bottom of this transcript looking like a new message.
   */
  conversation?: { rows: string | null; shown: string | null },
): ChatMessage[] {
  if (conversation && !rowsBelongToConversation(conversation.rows, conversation.shown)) {
    // A caller that gated its inputs correctly never reaches this; saying so once is
    // cheaper than a message appearing under a conversation it does not belong to.
    console.warn(
      `[Lumo] Dropped rows from conversation ${conversation.rows} shown in ${conversation.shown}`,
    );
    return mergeTranscript(persisted, null, [], undefined);
  }
  // Boundary messages first: they replace the checkpoint copy they superseded in
  // place (same id), so the closed segment does not jump to the end of the list.
  const merged = [...persisted];
  for (const message of appended) {
    const index = merged.findIndex((candidate) => candidate.id === message.id);
    if (index < 0) {
      merged.push(message);
      continue;
    }
    // A stored copy is the projection of the same message (screenshots rewritten
    // to Blob references), so it wins — unless it is only the interrupted
    // checkpoint the boundary has just closed.
    const stored = merged[index]!;
    if (stored.interrupted && !message.interrupted) merged[index] = message;
  }

  const liveId = streaming?.id;
  const liveIndex = liveId ? merged.findIndex((message) => message.id === liveId) : -1;

  const withLive = streaming
    ? liveIndex >= 0
      ? merged.map((message, index) => (index === liveIndex ? streaming : message))
      : [...merged, streaming]
    : merged;

  return withLive;
}

/** The last live reply, and the slot conversation it streamed in. */
export interface HeldReply {
  message: ChatMessage;
  conversationId: string | null;
}

/**
 * Keep the reply the reader is watching across the hand-off to storage.
 *
 * A settle (or a Stop) clears the live parts immediately, while the stored copy
 * arrives after an asynchronous re-read. Without holding the last live message
 * the bubble disappears for that round trip and then comes back — a flash the
 * reader reads as "the answer was lost and restored".
 *
 * The hold ends as soon as the stored transcript contains the same id, or when
 * the slot moved to another conversation (`+`, a switch): a reply from one
 * conversation must never leak into the next one's blank state.
 */
export function holdUnpersistedReply(
  persisted: readonly ChatMessage[],
  streaming: ChatMessage | null,
  previous: HeldReply | null,
  conversationId: string | null,
): ChatMessage | null {
  if (streaming) return streaming;
  if (!previous) return null;
  if (previous.conversationId !== conversationId) return null;
  return persisted.some((message) => message.id === previous.message.id)
    ? null
    : previous.message;
}
