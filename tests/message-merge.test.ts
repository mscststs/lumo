/**
 * Transcript merging: the live reply replaces its persisted twin, and a steered
 * message shows immediately and disappears once it is stored.
 */
import { describe, expect, it } from 'vitest';
import {
  holdUnpersistedReply,
  mergeTranscript,
  rowsBelongToConversation,
} from '@/lib/conversation/message-merge';
import type { ChatMessage } from '@/types';

const user = (id: string, text: string): ChatMessage => ({
  id,
  role: 'user',
  timestamp: 1,
  parts: [{ type: 'text', text }],
});

const assistant = (id: string, text: string): ChatMessage => ({
  id,
  role: 'assistant',
  timestamp: 2,
  parts: [{ type: 'text', text }],
});

describe('mergeTranscript', () => {
  it('returns stored history unchanged when nothing is in flight', () => {
    const stored = [user('u1', 'hi'), assistant('a1', 'hello')];
    expect(mergeTranscript(stored, null)).toEqual(stored);
  });

  it('replaces a persisted checkpoint of the streaming turn in place', () => {
    const stored = [user('u1', 'hi'), assistant('a1', 'partial')];
    const live = assistant('a1', 'partial and more');
    const merged = mergeTranscript(stored, live);
    expect(merged).toHaveLength(2);
    expect(merged[1]).toEqual(live);
  });

  it('appends a streaming turn that is not stored yet', () => {
    const stored = [user('u1', 'hi')];
    const merged = mergeTranscript(stored, assistant('a1', 'reply'));
    expect(merged.map((message) => message.id)).toEqual(['u1', 'a1']);
  });


  it('drops a steered message once the host has stored it under the same id', () => {
    // The step boundary delivered it: the stored record now holds it.
    const stored = [user('u1', 'hi'), assistant('a1', 'closed'), user('u2', '插话')];
    const live = assistant('a2', 'continuing');
    const merged = mergeTranscript(stored, live, [user('u2', '插话')]);
    expect(merged.map((message) => message.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
  });

  it('never renders a queued message ahead of the stored rows', () => {
    // A queued message is not part of this merge at all: it waits in the
    // composer's strip until the loop delivers it, and the boundary hands it over
    // as a `steered` row exactly where it will be stored.
    const stored = [user('u1', 'hi')];
    const live = assistant('a1', 'streaming…');
    const merged = mergeTranscript(stored, live);
    expect(merged.map((message) => message.id)).toEqual(['u1', 'a1']);
  });
});

describe('mergeTranscript with a steering boundary', () => {
  it('replaces the interrupted checkpoint in place instead of appending it', () => {
    // What the reader is looking at: a mid-stream checkpoint of the segment the
    // boundary just closed.
    const checkpoint: ChatMessage = { ...assistant('a1', 'partial'), interrupted: true };
    const stored = [user('u1', 'hi'), checkpoint];
    const closed = assistant('a1', 'complete');
    const steered = [closed, user('u2', '插话')];

    const merged = mergeTranscript(stored, null, steered);
    expect(merged.map((message) => message.id)).toEqual(['u1', 'a1', 'u2']);
    expect(merged[1]).toBe(closed);
  });

  it('keeps the stored (projected) copy once the record has caught up', () => {
    const projected = assistant('a1', 'complete');
    const stored = [user('u1', 'hi'), projected, user('u2', '插话')];
    const merged = mergeTranscript(stored, null, [
      assistant('a1', 'complete-raw'),
      user('u2', '插话'),
    ]);
    expect(merged[1]).toBe(projected);
    expect(merged).toHaveLength(3);
  });

  it('shows the boundary message once, above the continuation', () => {
    const steered = [assistant('a1', 'closed'), user('u2', '插话')];
    const merged = mergeTranscript(
      [user('u1', 'hi'), assistant('a1', 'closed')],
      assistant('a2', 'continuing'),
      steered,
    );
    expect(merged.map((message) => message.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
  });
});

describe('holdUnpersistedReply', () => {
  const live = assistant('a1', 'answer');
  const held = { message: live, conversationId: 'c1' };

  it('passes a live reply straight through', () => {
    expect(holdUnpersistedReply([], live, null, 'c1')).toBe(live);
  });

  it('keeps the reply while storage has not been read back yet', () => {
    // Settle cleared the live parts; the stored copy is still being read.
    expect(holdUnpersistedReply([user('u1', 'hi')], null, held, 'c1')).toBe(live);
  });

  it('drops the held copy once the record holds the same id', () => {
    expect(
      holdUnpersistedReply([user('u1', 'hi'), assistant('a1', 'answer')], null, held, 'c1'),
    ).toBeNull();
  });

  it('never carries a reply into another conversation', () => {
    // "+" and conversation switches blank the transcript; a held reply from the
    // old conversation would reappear on top of the empty state.
    expect(holdUnpersistedReply([], null, held, null)).toBeNull();
    expect(holdUnpersistedReply([], null, held, 'c2')).toBeNull();
  });

  it('holds nothing when there was no live reply', () => {
    expect(holdUnpersistedReply([], null, null, 'c1')).toBeNull();
  });
});

describe('conversation ownership at the merge boundary', () => {
  it('refuses to append rows that name another conversation', () => {
    // The reported bug: a stale snapshot's row rendered as the last message of the
    // conversation on screen. A row for B in A's transcript is not a new message.
    const stored = [user('u1', 'A-text'), assistant('a1', 'A-reply')];
    const foreignRow = user('u2', 'B-text');

    expect(rowsBelongToConversation('b', 'a')).toBe(false);
    const merged = mergeTranscript(stored, null, [foreignRow], { rows: 'b', shown: 'a' });
    expect(merged).toEqual(stored);
  });

  it('keeps rows that are not named yet, or shown in a blank chat', () => {
    // The send that creates a conversation publishes its row before the panel has
    // the record; hiding it would make the message vanish for a round trip.
    const row = user('u2', 'just sent');
    expect(mergeTranscript([], null, [row], { rows: null, shown: 'a' })).toEqual([row]);
    expect(mergeTranscript([], null, [row], { rows: 'b', shown: null })).toEqual([row]);
  });

  it('merges normally when both sides agree', () => {
    const stored = [user('u1', 'hi')];
    const row = user('u2', 'second');
    expect(mergeTranscript(stored, null, [row], { rows: 'a', shown: 'a' })).toEqual([...stored, row]);
    // Callers that omit the context keep the old behaviour (tests, internal reuse).
    expect(mergeTranscript(stored, null, [row])).toEqual([...stored, row]);
  });
});
