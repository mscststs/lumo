/**
 * Persistence for composer drafts (`drafts` store in `lumo-chat`).
 *
 * The database choice is documented in `lib/chat-db.ts` and the key/identity
 * rules in `lib/composer-draft.ts`. This module only owns the CRUD and the
 * garbage collection of records nothing else would ever revisit.
 *
 * ## Empty means deleted
 *
 * A cleared composer (the message was sent, the user emptied it) removes the
 * record instead of writing an empty one. Otherwise "the last thing I typed"
 * would come back the next time the panel opened, which is precisely the
 * surprise this feature must not produce.
 *
 * ## Why records need collecting at all
 *
 * The key carries a window id, and Chrome reissues window ids as windows are
 * closed and opened. A record therefore cannot be trusted forever: after that
 * window is gone it describes nobody, and after the id is reused it describes
 * the wrong window. So a record survives only while (a) its window still exists
 * and (b) it is younger than `COMPOSER_DRAFT_TTL_MS`.
 */

import {
  COMPOSER_DRAFT_TTL_MS,
  composerDraftContent,
  isComposerDraftEmpty,
  normalizeComposerDraft,
  parseComposerDraftKey,
  type ComposerDraft,
  type ComposerDraftContent,
} from '@/lib/conversation/composer-draft';
import { DRAFTS_STORE, request, withStores } from '@/lib/conversation/chat-db';

/** Reads one panel's draft, or `null` when there is nothing restorable. */
export async function loadComposerDraft(id: string): Promise<ComposerDraft | null> {
  const record = await withStores([DRAFTS_STORE], 'readonly', (tx) =>
    request(tx.objectStore(DRAFTS_STORE).get(id)),
  );
  return normalizeComposerDraft(record);
}

/**
 * Writes one panel's draft through.
 *
 * Resolves once the transaction has committed, not when the request was queued:
 * callers flush this from teardown paths, where believing a write that never
 * landed would be the whole bug.
 */
export async function saveComposerDraft(
  id: string,
  content: ComposerDraftContent,
): Promise<void> {
  if (isComposerDraftEmpty(content)) {
    await removeComposerDraft(id);
    return;
  }

  const record: ComposerDraft = {
    id,
    ...composerDraftContent(content),
    updatedAt: Date.now(),
  };

  await withStores([DRAFTS_STORE], 'readwrite', (tx) => {
    tx.objectStore(DRAFTS_STORE).put(record);
  });
}

/** Forgets one panel's draft. */
export async function removeComposerDraft(id: string): Promise<void> {
  await withStores([DRAFTS_STORE], 'readwrite', (tx) => {
    tx.objectStore(DRAFTS_STORE).delete(id);
  });
}

export interface PruneComposerDraftsOptions {
  /** Windows the browser still reports; drafts of any other window are stale. */
  liveWindowIds: readonly number[];
  /**
   * Tabs the browser still reports.
   *
   * Only consulted for tab-scoped drafts, and only when supplied: a caller that
   * cannot reach `chrome.tabs` must not delete every tab draft it finds.
   */
  liveTabIds?: readonly number[] | undefined;
  /** Injected for tests. */
  now?: number;
  /** Injected for tests; defaults to {@link COMPOSER_DRAFT_TTL_MS}. */
  maxAgeMs?: number;
}

/**
 * Deletes drafts whose window (or tab, in tab mode) is gone or whose age exceeds
 * the TTL.
 *
 * One pass over the store is cheap — there is at most one record per panel per
 * window — and running it from a panel mount keeps the cleanup free of a
 * background timer. `liveWindowIds` is supplied by the caller because it knows
 * whether the `windows` API is reachable; a failed probe passes every open
 * window it can see, and unknown never means "delete everything".
 *
 * @returns How many records were removed, for logging/tests.
 */
export async function pruneComposerDrafts(
  options: PruneComposerDraftsOptions,
): Promise<number> {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? COMPOSER_DRAFT_TTL_MS;
  const live = new Set(options.liveWindowIds);
  const liveTabs = options.liveTabIds ? new Set(options.liveTabIds) : null;

  const records = await withStores([DRAFTS_STORE], 'readonly', (tx) =>
    request(tx.objectStore(DRAFTS_STORE).getAll()),
  );

  const stale: string[] = [];
  for (const raw of records as unknown[]) {
    const id =
      raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string'
        ? (raw as { id: string }).id
        : undefined;
    // A record without a usable id cannot be addressed, so it can never be read
    // or rewritten; dropping it is the only way to stop it occupying the store.
    if (id === undefined) continue;

    const parsed = parseComposerDraftKey(id);
    const updatedAt = (raw as { updatedAt?: unknown }).updatedAt;
    const age = typeof updatedAt === 'number' ? now - updatedAt : Number.POSITIVE_INFINITY;

    if (!parsed || age > maxAgeMs) {
      stale.push(id);
      continue;
    }
    if (!live.has(parsed.scope.windowId)) {
      stale.push(id);
      continue;
    }
    // A tab-scoped draft of a closed tab is unreachable: nothing can show that
    // tab's panel again, because tab ids are never reused within a session.
    if (parsed.scope.tabId !== null && liveTabs && !liveTabs.has(parsed.scope.tabId)) {
      stale.push(id);
    }
  }

  if (stale.length === 0) return 0;

  await withStores([DRAFTS_STORE], 'readwrite', (tx) => {
    const store = tx.objectStore(DRAFTS_STORE);
    for (const id of stale) store.delete(id);
  });
  return stale.length;
}
