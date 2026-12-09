/**
 * Whose rows a snapshot may speak for.
 *
 * A `SlotSnapshot` is about exactly one conversation — the slot's — and it carries
 * rows that are not in the stored record yet (`appended`, the live reply, the
 * queue). The panel, meanwhile, can be showing a different conversation for a
 * moment: opening one is a storage write plus a Port round trip, so the render that
 * follows "open conversation A" still runs against the last snapshot, which belongs
 * to B.
 *
 * Merging by id alone does not save it: `appended` rows are *appended*, not
 * matched, so B's just-sent message rendered as the last message of A. Two things
 * had to be true for that, and both are fixed: the client kept a snapshot from a
 * slot it had already left (a bare `seq` comparison across two slots — see
 * `instanceId`), and the panel merged that snapshot's rows regardless of which
 * conversation it named (this gate).
 *
 * The exceptions below are not laxness, they are two states where the slot is
 * legitimately ahead of the panel's copy:
 *
 * - **no conversation named yet**: a send publishes its outgoing row before the
 *   pre-flight save finishes, and the conversation is announced only once it is
 *   readable. Rows from a slot that has not named a conversation can only be the
 *   send in progress.
 * - **the panel has not adopted the announced id yet**: the same send, one
 *   IndexedDB read later. `sentInstanceId` keeps a `+` (which hands the blank view to a
 *   *different* slot) from passing as that send.
 */

/** The part of a snapshot this rule needs. */
interface SnapshotOwnership {
  /** Identity of the `TurnSlot` instance that produced the snapshot. */
  instanceId: string;
  /** The conversation that instance shows. `null` before it is announced. */
  conversationId: string | null;
}

/**
 * Whether the snapshot's conversation-scoped rows belong to the conversation on
 * screen.
 *
 * `sentInstanceId` is the `TurnSlot` instance the panel's most recent send went to,
 * for as long as that send has not been absorbed by the view. A `+` hands the blank
 * view to a *different* instance, which is what keeps it from passing as that send.
 */
export function ownsConversation(
  snapshot: SnapshotOwnership | null | undefined,
  shownConversationId: string | null,
  sentInstanceId: string | null,
): boolean {
  if (!snapshot) return false;
  // Pre-flight: nothing named, so nothing foreign to mix in.
  if (snapshot.conversationId === null) return true;
  if (snapshot.conversationId === shownConversationId) return true;
  // Another conversation is on screen: strict, however briefly.
  if (shownConversationId !== null) return false;
  // Blank view, named conversation: only the conversation this slot just created
  // for the panel's own send belongs here.
  return sentInstanceId !== null && snapshot.instanceId === sentInstanceId;
}

/** {@link ownsConversation} as a filter, so callers cannot forget the gate. */
export function pickOwnedSnapshot<T extends SnapshotOwnership>(
  snapshot: T | null,
  shownConversationId: string | null,
  sentInstanceId: string | null,
): T | null {
  return ownsConversation(snapshot, shownConversationId, sentInstanceId) ? snapshot : null;
}
