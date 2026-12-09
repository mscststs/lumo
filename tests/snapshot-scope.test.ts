/**
 * Whose rows a snapshot may speak for.
 *
 * The regression this pins down: send in A, `+` (A parks and keeps running), send
 * B in the blank chat, then travel A → B → A. B's just-sent message rendered as the
 * last message of A, because `appended` rows are *appended* rather than matched by
 * id — a snapshot from the wrong slot was indistinguishable from a new row in the
 * conversation on screen.
 *
 * Two things had to be true for it: the client kept a snapshot from the slot it had
 * already left (a bare `seq` comparison across two slots, fixed by `instanceId`), and
 * the panel merged that snapshot's rows regardless of which conversation it named
 * (fixed by this predicate).
 */
import { describe, expect, it } from 'vitest';
import { ownsConversation, pickOwnedSnapshot } from '@/lib/turn-host/snapshot-scope';

const slot = (instanceId: string, conversationId: string | null) => ({ instanceId, conversationId });

describe('ownsConversation', () => {
  it('owns the conversation it names', () => {
    expect(ownsConversation(slot('s1', 'b'), 'b', null)).toBe(true);
  });

  it('owns the blank chat when it names nothing', () => {
    expect(ownsConversation(slot('s1', null), null, null)).toBe(true);
  });

  it('does not own another conversation, which is how a row leaks in', () => {
    // The panel is showing A while the last snapshot is still B's.
    expect(ownsConversation(slot('s2', 'b'), 'a', null)).toBe(false);
    // And a parked slot's reply must not render in the blank chat `+` opened.
    expect(ownsConversation(slot('s2', 'a'), null, null)).toBe(false);
  });

  it('speaks ahead only for the slot its own send went to', () => {
    // The send that created the conversation: the slot knows the id first, the
    // panel's copy follows the record. Hiding these rows would hide the message the
    // user just sent.
    expect(ownsConversation(slot('s1', 'b'), null, 's1')).toBe(true);
    // A different slot (a `+` parked the last conversation) can never pass as that.
    expect(ownsConversation(slot('s2', 'a'), null, 's1')).toBe(false);
  });

  it('has nothing to say without a snapshot', () => {
    expect(ownsConversation(null, 'a', null)).toBe(false);
  });
});

describe('pickOwnedSnapshot', () => {
  it('passes the snapshot through only when it owns the conversation', () => {
    const owned = slot('s1', 'a');
    const foreign = slot('s2', 'b');
    expect(pickOwnedSnapshot(owned, 'a', null)).toBe(owned);
    expect(pickOwnedSnapshot(foreign, 'a', null)).toBeNull();
    expect(pickOwnedSnapshot(null, 'a', null)).toBeNull();
  });
});
