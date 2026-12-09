/**
 * Composer draft persistence against a real IndexedDB implementation.
 *
 * The properties pinned here are the ones a user notices when they break:
 * a restored draft keeps text *and* attachments and images, an emptied composer
 * does not come back, and records belonging to windows that no longer exist are
 * collected instead of lingering (or, worse, resurfacing in a window that
 * reused the id).
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { windowScope } from '@/lib/platform/panel-scope';
import {
  COMPOSER_DRAFT_TTL_MS,
  composerDraftKey,
  isComposerDraftEmpty,
  normalizeComposerDraft,
  parseComposerDraftKey,
} from '@/lib/conversation/composer-draft';
import {
  loadComposerDraft,
  pruneComposerDrafts,
  removeComposerDraft,
  saveComposerDraft,
} from '@/lib/conversation/draft-store';
import { CONVERSATIONS_STORE, DRAFTS_STORE, getChatDB, request, withStores } from '@/lib/conversation/chat-db';
import type { TextAttachment } from '@/types';

const ATTACHMENT: TextAttachment = {
  id: 'attachment-1',
  kind: 'text',
  mediaType: 'text/plain',
  content: 'quoted paragraph',
  preview: 'quoted paragraph',
};

const DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** Writes a record straight into the store, bypassing the draft API. */
async function putRaw(record: Record<string, unknown>): Promise<void> {
  await withStores([DRAFTS_STORE], 'readwrite', (tx) => {
    tx.objectStore(DRAFTS_STORE).put(record);
  });
}

async function readAll(): Promise<Record<string, unknown>[]> {
  return withStores([DRAFTS_STORE], 'readonly', (tx) =>
    request(tx.objectStore(DRAFTS_STORE).getAll()),
  );
}

beforeEach(async () => {
  await withStores([DRAFTS_STORE], 'readwrite', (tx) => {
    tx.objectStore(DRAFTS_STORE).clear();
  });
});

describe('composer draft identity', () => {
  it('keys a draft by window and slot, not by position or conversation', () => {
    expect(composerDraftKey(windowScope(7), 0)).toBe('7:0');
    expect(parseComposerDraftKey('7:2')).toEqual({ scope: { windowId: 7, tabId: null }, slot: 2 });
  });

  it('gives a tab-scoped panel its own record, and parses it back', () => {
    // Tab mode must never let one tab's half-written message appear in another.
    const key = composerDraftKey({ windowId: 7, tabId: 34 }, 1);
    expect(key).toBe('7.t34:1');
    expect(parseComposerDraftKey(key)).toEqual({
      scope: { windowId: 7, tabId: 34 },
      slot: 1,
    });
  });

  it('rejects keys it did not write', () => {
    expect(parseComposerDraftKey('7')).toBeNull();
    expect(parseComposerDraftKey('w7:0')).toBeNull();
    expect(parseComposerDraftKey('7:0:1')).toBeNull();
    expect(parseComposerDraftKey('')).toBeNull();
  });

  it('treats whitespace-only text as empty', () => {
    expect(isComposerDraftEmpty({ text: '   \n', images: [], textAttachments: [] })).toBe(true);
    expect(
      isComposerDraftEmpty({ text: '', images: [DATA_URL], textAttachments: [] }),
    ).toBe(false);
  });
});

describe('normalizeComposerDraft', () => {
  it('keeps a usable record and drops an unusable one', () => {
    expect(
      normalizeComposerDraft({ id: '1:0', text: 'hi', images: [], textAttachments: [] })?.text,
    ).toBe('hi');
    expect(normalizeComposerDraft(null)).toBeNull();
    expect(normalizeComposerDraft('nope')).toBeNull();
    expect(normalizeComposerDraft({ text: 'no id' })).toBeNull();
    expect(normalizeComposerDraft({ id: '1:0' })).toBeNull();
  });

  it('drops a broken piece instead of the whole draft', () => {
    const draft = normalizeComposerDraft({
      id: '1:0',
      text: 'keep me',
      images: [DATA_URL, 42, null],
      textAttachments: [ATTACHMENT, { id: 'bad', mediaType: 'audio/mp3' }],
      updatedAt: 123,
    });

    expect(draft?.text).toBe('keep me');
    expect(draft?.images).toEqual([DATA_URL]);
    expect(draft?.textAttachments).toHaveLength(1);
    expect(draft?.updatedAt).toBe(123);
  });

  it('fills a missing preview from the content so a chip is never blank', () => {
    const draft = normalizeComposerDraft({
      id: '1:0',
      text: '',
      images: [],
      textAttachments: [{ id: 'a', mediaType: 'text/plain', content: 'body' }],
    });
    expect(draft?.textAttachments[0]?.preview).toBe('body');
  });
});

describe('draft store', () => {
  it('round-trips text, images and attachments', async () => {
    const id = composerDraftKey(windowScope(7), 1);
    await saveComposerDraft(id, {
      text: 'half a question',
      images: [DATA_URL],
      textAttachments: [ATTACHMENT],
    });

    const loaded = await loadComposerDraft(id);
    expect(loaded?.text).toBe('half a question');
    expect(loaded?.images).toEqual([DATA_URL]);
    expect(loaded?.textAttachments).toEqual([ATTACHMENT]);
    expect(loaded?.updatedAt).toBeGreaterThan(0);
  });

  it('keeps panels and windows apart', async () => {
    await saveComposerDraft(composerDraftKey(windowScope(7), 0), {
      text: 'window 7 slot 0',
      images: [],
      textAttachments: [],
    });
    await saveComposerDraft(composerDraftKey(windowScope(7), 1), {
      text: 'window 7 slot 1',
      images: [],
      textAttachments: [],
    });
    await saveComposerDraft(composerDraftKey(windowScope(8), 0), {
      text: 'window 8 slot 0',
      images: [],
      textAttachments: [],
    });

    expect((await loadComposerDraft(composerDraftKey(windowScope(7), 0)))?.text).toBe('window 7 slot 0');
    expect((await loadComposerDraft(composerDraftKey(windowScope(7), 1)))?.text).toBe('window 7 slot 1');
    expect((await loadComposerDraft(composerDraftKey(windowScope(8), 0)))?.text).toBe('window 8 slot 0');
  });

  it('deletes the record when the composer is emptied', async () => {
    const id = composerDraftKey(windowScope(7), 0);
    await saveComposerDraft(id, { text: 'sent', images: [], textAttachments: [] });
    await saveComposerDraft(id, { text: '   ', images: [], textAttachments: [] });

    expect(await loadComposerDraft(id)).toBeNull();
    expect(await readAll()).toHaveLength(0);
  });

  it('removes a record on request', async () => {
    const id = composerDraftKey(windowScope(7), 0);
    await saveComposerDraft(id, { text: 'draft', images: [], textAttachments: [] });
    await removeComposerDraft(id);
    expect(await loadComposerDraft(id)).toBeNull();
  });

  it('reads a corrupt record as no draft rather than throwing', async () => {
    const id = composerDraftKey(windowScope(7), 0);
    await putRaw({ id, text: 42, images: 'nope', textAttachments: {}, updatedAt: 'soon' });
    expect(await loadComposerDraft(id)).toBeNull();
  });
});

describe('pruneComposerDrafts', () => {
  it('collects expired, window-less and unaddressable records only', async () => {
    const now = Date.now();
    const liveWindow = composerDraftKey(windowScope(7), 0);
    const expired = composerDraftKey(windowScope(7), 1);
    const closedWindow = composerDraftKey(windowScope(9), 0);

    await saveComposerDraft(liveWindow, { text: 'mine', images: [], textAttachments: [] });
    await putRaw({
      id: expired,
      text: 'forgotten',
      images: [],
      textAttachments: [],
      updatedAt: now - COMPOSER_DRAFT_TTL_MS - 1,
    });
    await putRaw({
      id: closedWindow,
      text: 'window is gone',
      images: [],
      textAttachments: [],
      updatedAt: now,
    });
    await putRaw({ id: 'not-a-key', text: 'garbage', images: [], textAttachments: [], updatedAt: now });

    const removed = await pruneComposerDrafts({ liveWindowIds: [7], now });

    expect(removed).toBe(3);
    const remaining = await readAll();
    expect(remaining.map((record) => record.id)).toEqual([liveWindow]);
  });

  it('keeps a draft inside the retention window', async () => {
    const now = Date.now();
    const id = composerDraftKey(windowScope(7), 0);
    await putRaw({
      id,
      text: 'recent',
      images: [],
      textAttachments: [],
      updatedAt: now - 1000,
    });

    expect(await pruneComposerDrafts({ liveWindowIds: [7], now })).toBe(0);
    expect((await loadComposerDraft(id))?.text).toBe('recent');
  });
});

describe('chat database upgrade', () => {
  it('shares the database with chat history, additively', async () => {
    const db = await getChatDB();
    // The draft store was added in version 2; conversations must survive the
    // upgrade path, since both are opened through the same cached connection.
    expect(db.objectStoreNames.contains(DRAFTS_STORE)).toBe(true);
    expect(db.objectStoreNames.contains(CONVERSATIONS_STORE)).toBe(true);
    expect(db.version).toBe(2);
  });
});
