/**
 * The composer's draft — what the input box holds *before* a message is sent.
 *
 * ## Why this exists as its own value
 *
 * Closing the side panel unloads its document, so every React state in the panel
 * dies with it. Conversation, model choice and split layout each survive because
 * they are pointers written to storage; the text the user was still writing was
 * not, so it silently vanished on every close/reopen. The same loss applied to
 * teardown paths that are *not* a deliberate "throw this panel away": a split
 * panel collapsing because the window got narrow, or the composer unmounting
 * when `maxSplitPanels` was lowered.
 *
 * A draft is therefore treated as user data, like a conversation: it is written
 * through and restored when the panel comes back.
 *
 * ## What the key is, and what it deliberately is not
 *
 * `${scope}:${slot}` — the same identity pair `lib/platform/panel-storage.ts`
 * uses for every other per-panel pointer. The scope is a window
 * (`${windowId}`) or, when the panel follows the active tab, a tab
 * (`${windowId}.t${tabId}`):
 *
 * - **Not the screen position.** Panels can be reordered; a draft keyed by
 *   position would swap between panels on a drag, and a draft keyed by position
 *   *and* migrated on reorder would need the migration to be atomic with a
 *   stream that must not be interrupted. Slots already solve this.
 * - **Not the conversation id.** The composer has never been conversation-scoped:
 *   switching chats keeps whatever is in the box (queued messages are even put
 *   back into it). Making persistence conversation-scoped would quietly change
 *   that rule, and a draft written before the panel was closed would be orphaned
 *   the moment the panel reopened on a blank chat.
 *
 * Keeping the window in the key is what stops two browser windows from
 * overwriting each other's draft, exactly as `scopeConversationKey` does; the tab
 * component does the same for two tabs of one window.
 *
 * This module stays free of IndexedDB, React and i18next so it can be imported
 * by the store layer, the components and tests alike.
 */

import { draftScopeKey, type PanelScope } from '@/lib/platform/panel-scope';
import type { TextAttachment } from '@/types';

/** The composer state worth restoring. `caret` is not: a fresh caret is correct. */
export interface ComposerDraftContent {
  text: string;
  /** Data URLs, the same shape the composer collects. */
  images: string[];
  textAttachments: TextAttachment[];
}

/** A {@link ComposerDraftContent} as persisted, with its storage key and age. */
export interface ComposerDraft extends ComposerDraftContent {
  /** `${scope}:${slot}`, the IndexedDB primary key. */
  id: string;
  updatedAt: number;
}

/**
 * How long an untouched draft is kept.
 *
 * Drafts outlive the browser session (a closed browser is not a decision to
 * throw away half-written work), so nothing else would ever collect the records
 * of windows that no longer exist. Seven days is long enough to come back the
 * next morning and short enough that a forgotten draft does not reappear weeks
 * later in an unrelated window that happened to reuse the window id.
 */
export const COMPOSER_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Storage key for one panel's draft. */
export function composerDraftKey(scope: PanelScope, slot: number): string {
  return `${draftScopeKey(scope)}:${slot}`;
}

/**
 * Parses a key back into its parts.
 *
 * Used by the pruner, which must tell which window (and, in tab mode, which tab)
 * a surviving record belonged to. A malformed key returns `null` and is treated
 * as garbage rather than guessed at. The window-only shape written by earlier
 * builds parses as a window scope, so no existing record is orphaned.
 */
export function parseComposerDraftKey(
  id: string,
): { scope: PanelScope; slot: number } | null {
  const match = /^(\d+)(?:\.t(\d+))?:(\d+)$/.exec(id);
  if (!match) return null;
  const windowId = Number(match[1]);
  const tabId = match[2] === undefined ? null : Number(match[2]);
  const slot = Number(match[3]);
  if (!Number.isSafeInteger(windowId) || !Number.isSafeInteger(slot)) return null;
  if (tabId !== null && !Number.isSafeInteger(tabId)) return null;
  return { scope: { windowId, tabId }, slot };
}

/** Whether the composer holds anything the user would lose. */
export function isComposerDraftEmpty(content: ComposerDraftContent): boolean {
  return (
    content.text.trim().length === 0 &&
    content.images.length === 0 &&
    content.textAttachments.length === 0
  );
}

/**
 * Coerces a stored (or hand-edited, or downgraded) record into a draft.
 *
 * Defensive for the same reason `normalizeOrder` is: a record this build did not
 * write must not reach the composer as `undefined.length` or as a chip whose
 * `content` is not a string. Anything unusable is dropped piecewise — one broken
 * image must not discard the text the user typed.
 */
export function normalizeComposerDraft(raw: unknown): ComposerDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Partial<ComposerDraft> & { id?: unknown };
  if (typeof record.id !== 'string') return null;

  const text = typeof record.text === 'string' ? record.text : '';
  const images = Array.isArray(record.images)
    ? record.images.filter((image): image is string => typeof image === 'string')
    : [];
  const textAttachments = Array.isArray(record.textAttachments)
    ? record.textAttachments
        .map(normalizeAttachment)
        .filter((attachment): attachment is TextAttachment => attachment !== null)
    : [];
  const updatedAt =
    typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : 0;

  const draft: ComposerDraft = {
    id: record.id,
    text,
    images,
    textAttachments,
    updatedAt,
  };
  return isComposerDraftEmpty(draft) ? null : draft;
}

/** Validates one attachment; `null` when it could not be rendered. */
function normalizeAttachment(raw: unknown): TextAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const attachment = raw as Partial<TextAttachment>;
  if (typeof attachment.id !== 'string') return null;
  if (attachment.mediaType !== 'text/plain' && attachment.mediaType !== 'text/html') {
    return null;
  }
  if (typeof attachment.content !== 'string') return null;

  const normalized: TextAttachment = {
    id: attachment.id,
    mediaType: attachment.mediaType,
    content: attachment.content,
    // The chip renders `preview`; a record missing it (an older shape) falls
    // back to the content rather than showing an empty label.
    preview: typeof attachment.preview === 'string' ? attachment.preview : attachment.content,
  };
  if (attachment.kind !== undefined) normalized.kind = attachment.kind;
  if (typeof attachment.modelText === 'string') normalized.modelText = attachment.modelText;
  if (typeof attachment.label === 'string') normalized.label = attachment.label;
  return normalized;
}

/** The persistable part of a draft, dropping `id`/`updatedAt`. */
export function composerDraftContent(draft: ComposerDraftContent): ComposerDraftContent {
  return {
    text: draft.text,
    images: draft.images,
    textAttachments: draft.textAttachments,
  };
}
