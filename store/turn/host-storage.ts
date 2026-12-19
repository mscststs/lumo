/**
 * The conversation records the turn host writes.
 *
 * The host is the only context that can write a conversation *during* a turn —
 * the panel may be closed, and the turn must still be recorded — so its storage
 * rules live here instead of inside the Port server: which writes are
 * authoritative, which are durability-only, and what a settled write owes the
 * rest of the extension.
 *
 * Kept separate from {@link TurnHost} so the rules are readable and testable
 * without a Port, a slot or a window.
 */

import { deleteConversation, getConversation, saveConversation } from '@/lib/conversation/store';
import {
  clearConversationPointers,
  scopeConversationKey,
  sessionPanelStorage,
} from '@/lib/platform/panel-storage';
import type { PanelScope } from '@/lib/platform/panel-scope';
import { storage } from '@/lib/platform/storage';
import type { Conversation } from '@/types';

export class TurnHostStorage {
  /**
   * Write a settled (or folded) conversation; `null` when it no longer exists.
   *
   * `create` mirrors the old panel hook: a turn must not resurrect a conversation
   * the user deleted mid-stream, so insertion is opt-in.
   *
   * IndexedDB has no change event, so the revision counter is how every other
   * context — the panel's own copy, the history list, another window — learns
   * that the record moved.
   */
  async save(
    conversation: Conversation,
    options?: { create?: boolean },
  ): Promise<Conversation | null> {
    const stored = await saveConversation(conversation, {
      insertIfMissing: options?.create ?? false,
    });
    if (!stored) return null;
    await storage.bumpConversationsRevision();
    return stored;
  }

  /**
   * Durability-only checkpoint.
   *
   * No revision bump and no projection: a mid-stream checkpoint is not a state
   * other views should react to, and writing the raw parts keeps the next
   * checkpoint from decoding every image again.
   */
  async saveDraft(conversation: Conversation): Promise<void> {
    await saveConversation(conversation, { insertIfMissing: false, project: false });
  }

  /**
   * Delete a conversation record, its summaries and its blobs.
   *
   * Same obligations as a save: the revision counter makes every context drop
   * the row, and the pointers naming it are cleared so no panel restores a
   * conversation that no longer exists.
   */
  async remove(conversationId: string): Promise<void> {
    await deleteConversation(conversationId);
    await storage.bumpConversationsRevision();
    await this.forgetPointersFor(conversationId);
  }

  load(conversationId: string): Promise<Conversation | null> {
    return getConversation(conversationId);
  }

  /**
   * Drop a scope's pointer because the conversation moved to another scope.
   *
   * Called when a slot is adopted by another scope (see `TurnHost.attach`). The
   * conversation record itself is untouched — only "which chat was open here",
   * which would otherwise point at a slot that no longer owns it.
   *
   * Clearing is the host's only business with this key: writing it is the panel's
   * (see `scopeConversationKey`), so there is one author for "which chat is open
   * here" and no last-writer-wins race between the two contexts.
   */
  async forgetPointer(scope: PanelScope | null, slot: number): Promise<void> {
    if (!scope) return;
    await sessionPanelStorage.remove(scopeConversationKey(scope, slot));
  }

  /**
   * Drop every scope's pointer that names a deleted conversation.
   *
   * A conversation can be open (or parked) in several tabs and windows at once;
   * deleting it in one of them used to leave the others restoring a record that no
   * longer exists, on every mount, forever.
   */
  async forgetPointersFor(conversationId: string): Promise<void> {
    await clearConversationPointers(conversationId);
  }
}
