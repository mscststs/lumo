/**
 * The request a turn sent, as the debug view reads it.
 *
 * The record exists because the assembled prompt has no other witness: it is
 * derived per request and never stored, so before this module the debug page
 * could only show the user's snapshot and a prompt regression was invisible.
 *
 * What is pinned here is the storage contract, not the prompt content:
 * session-scoped, one record per conversation, bounded, and incapable of failing
 * a turn.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readTurnRequest,
  recordTurnRequest,
  TURN_REQUEST_KEY,
  type TurnRequest,
} from '@/lib/prompt/last-request';

/** A session area backed by a map, plus the raw map for assertions. */
function installSession(initial?: unknown) {
  const data = new Map<string, unknown>();
  if (initial !== undefined) data.set(TURN_REQUEST_KEY, initial);
  const area = {
    get: async (key: string) => (data.has(key) ? { [key]: data.get(key) } : {}),
    set: async (items: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(items)) data.set(key, value);
    },
  };
  vi.stubGlobal('chrome', { storage: { session: area } });
  return data;
}

function request(overrides: Partial<TurnRequest> & { conversationId: string }): TurnRequest {
  return {
    at: 1_000,
    programmatic: true,
    system: 'You are Lumo.\n\n## Capabilities\n\nbrowser — browser_tabs',
    tools: ['file_read', 'sh'],
    ...overrides,
  };
}

function stored(data: Map<string, unknown>): TurnRequest[] {
  return data.get(TURN_REQUEST_KEY) as TurnRequest[];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('turn request record', () => {
  it('reads back the request the last turn of a conversation sent', async () => {
    installSession();
    const entry = request({ conversationId: 'c1' });

    await recordTurnRequest(entry);

    expect(await readTurnRequest('c1')).toEqual(entry);
  });

  it('keeps one record per conversation, newest first', async () => {
    const data = installSession();

    await recordTurnRequest(request({ conversationId: 'c1', at: 1_000, system: 'first' }));
    await recordTurnRequest(request({ conversationId: 'c1', at: 2_000, system: 'second' }));

    expect(stored(data)).toHaveLength(1);
    expect((await readTurnRequest('c1'))?.system).toBe('second');
  });

  it('keeps the most recent conversations and drops the rest', async () => {
    const data = installSession();

    for (let index = 0; index < 6; index += 1) {
      await recordTurnRequest(request({ conversationId: `c${index}`, at: index * 1_000 }));
    }

    // A window with two panels stays covered; six conversations is history the
    // debug page can no longer show anyway.
    expect(stored(data).map((entry) => entry.conversationId)).toEqual(['c5', 'c4', 'c3', 'c2']);
    expect(await readTurnRequest('c0')).toBeUndefined();
  });

  it('keeps both records when two panels finish at once', async () => {
    const data = installSession();

    // Serialized writes: an interleaved read-modify-write would drop one, and the
    // dropped one is exactly the turn someone is debugging.
    await Promise.all([
      recordTurnRequest(request({ conversationId: 'left', at: 1_000 })),
      recordTurnRequest(request({ conversationId: 'right', at: 1_001 })),
    ]);

    expect(stored(data).map((entry) => entry.conversationId).sort()).toEqual(['left', 'right']);
  });

  it('ignores a malformed record instead of throwing', async () => {
    installSession([{ conversationId: 42 }, null, 'nope', request({ conversationId: 'c1' })]);

    expect(await readTurnRequest('c1')).toBeDefined();
    expect(await readTurnRequest('missing')).toBeUndefined();
  });

  it('bounds the stored prompt', async () => {
    const data = installSession();

    await recordTurnRequest(request({ conversationId: 'c1', system: 'x'.repeat(40_000) }));

    expect(stored(data)[0]!.system.length).toBe(32_000);
  });

  it('does nothing where there is no session storage', async () => {
    vi.stubGlobal('chrome', undefined);

    await expect(recordTurnRequest(request({ conversationId: 'c1' }))).resolves.toBeUndefined();
    await expect(readTurnRequest('c1')).resolves.toBeUndefined();
  });

  it('does nothing for an absent conversation id', async () => {
    installSession();
    await expect(readTurnRequest(undefined)).resolves.toBeUndefined();
  });
});
