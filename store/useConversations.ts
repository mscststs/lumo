import { useCallback, useEffect, useRef, useState } from 'react';
import { storage } from '@/lib/platform/storage';
import { useStorageWatch } from '@/lib/platform/use-storage-watch';
import { scopeConversationKey, sessionPanelStorage } from '@/lib/platform/panel-storage';
import { scopeKey } from '@/lib/platform/panel-scope';
import { usePanelScope } from '@/lib/hooks/use-panel-scope';
import {
  clearConversations,
  deleteConversation,
  getConversation,
  listConversationMeta,
  saveConversation as persistConversation,
  type ConversationMeta,
} from '@/lib/conversation/store';
import type { Conversation } from '@/types';

interface UseConversationsOptions {
  /**
   * Panel identifier. 0 = rightmost (primary), 1 = second from right, etc.
   * Each panel persists its current conversation independently.
   */
  slot?: number;
  /**
   * Session IDs currently occupied by other panels. If the conversation this
   * panel would restore from storage is already occupied, it falls back to a
   * new chat instead of duplicating. This is checked at initialization time.
   */
  occupiedSessionIds?: string[];
}

/**
 * Owns the conversation list and the currently open conversation.
 *
 * ## Scope isolation
 *
 * The conversation pointer is stored in `chrome.storage.session` under a
 * scope-scoped key (`w${windowId}_currentConversationId_${slot}`, or
 * `w${windowId}.t${tabId}_…` when the panel follows the active tab). This
 * ensures:
 * - Different windows maintain independent conversation selections
 * - Different tabs do too, when the panel is tab-scoped
 * - A new window (or a new tab, in tab mode) starts with a blank chat (no
 *   session key exists yet)
 * - Closing and reopening a side panel in the same session resumes the chat
 *
 * The local storage key is NOT written back for conversations (unlike model
 * selection), because resuming someone else's mid-stream conversation in a new
 * window would be confusing and error-prone.
 *
 * The list is exposed as lightweight `ConversationMeta` summaries rather than
 * full conversations: the history UI only needs titles, timestamps and a
 * preview, and loading every message body to render it is what made the
 * previous single-key layout scale badly. The open conversation is read in full,
 * on demand.
 *
 * IndexedDB is the source of truth. Because it has no cross-context change
 * event, writes bump `conversationsRevision` in `chrome.storage` and every
 * context re-reads the summaries when it changes — so a write from another
 * window's side panel still shows up here immediately.
 */
export function useConversations(options?: UseConversationsOptions) {
  const slot = options?.slot ?? 0;
  const scope = usePanelScope();
  const occupiedSessionIds = options?.occupiedSessionIds;

  const [conversations, setConversations] = useState<ConversationMeta[]>([]);
  const [current, setCurrent] = useState<Conversation | null>(null);
  /**
   * Whether the initial restore has finished.
   *
   * The turn host must not be attached before this: an attach that arrives while
   * `current` is still `null` would look like "the user switched to a blank
   * chat" and abandon a turn that is in fact the one this panel was showing.
   */
  const [isReady, setIsReady] = useState(false);
  const currentRef = useRef<Conversation | null>(null);
  currentRef.current = current;

  const occupiedRef = useRef(occupiedSessionIds);
  occupiedRef.current = occupiedSessionIds;

  // The scope as a stable dependency string: callbacks must not re-run because a
  // new equal-by-value scope object was published.
  const scopeId = scope ? scopeKey(scope) : null;

  // Track the scope in a ref for callbacks that shouldn't re-run on scope change
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  /**
   * Newest list read wins.
   *
   * Refreshes overlap by design: every save awaits one, and the revision watch
   * fires another. Without a generation, a slower read that started earlier can
   * land last and put the list back a step (order and previews), which reads as the
   * app forgetting a message it just wrote.
   */
  const listEpochRef = useRef(0);
  /**
   * The revision this panel last wrote, so its own change is not re-read.
   *
   * Every writer bumps the counter after it has already refreshed what it shows,
   * and `chrome.storage.onChanged` reaches the writer too — so without this the
   * panel that saved a conversation read the whole summary list a second time
   * for information it already had. A change from another context carries a
   * different value and still refreshes.
   */
  const ownRevisionRef = useRef<number | null>(null);
  const bumpRevision = useCallback(async () => {
    ownRevisionRef.current = await storage.bumpConversationsRevision();
  }, []);
  const refreshList = useCallback(async () => {
    listEpochRef.current += 1;
    const epoch = listEpochRef.current;
    const list = await listConversationMeta();
    if (epoch === listEpochRef.current) setConversations(list);
  }, []);

  // Initialize: load conversation list and restore current conversation
  useEffect(() => {
    // Wait for the scope to be resolved before initializing
    const resolved = scopeRef.current;
    if (!resolved) return;

    let cancelled = false;

    void (async () => {
      try {
        const list = await listConversationMeta();
        if (cancelled) return;
        setConversations(list);

        // Try to restore from session storage (scope-scoped)
        const sessionKey = scopeConversationKey(resolved, slot);
        const sessionResult = await chrome.storage.session.get(sessionKey);
        const currentId = sessionResult[sessionKey] as string | null | undefined;

        // If no session key exists, this is a new window — start blank
        if (cancelled || !currentId) return;

        // Check if this conversation is already occupied by another panel
        if (occupiedRef.current?.includes(currentId) ?? false) {
          setCurrent(null);
          await sessionPanelStorage.set({ [sessionKey]: null });
          return;
        }

        const restored = await getConversation(currentId);
        if (cancelled) return;
        // The pointer can name a conversation another panel deleted: clear it here
        // instead of re-reading a missing record on every mount.
        if (!restored) await sessionPanelStorage.set({ [sessionKey]: null });
        setCurrent(restored);
      } catch (error) {
        console.error('[Lumo] Failed to restore conversations:', error);
      } finally {
        if (!cancelled) setIsReady(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [scopeId, slot]);

  // IndexedDB has no `onChanged`; this counter is the cross-context signal.
  useStorageWatch<number>(
    'conversationsRevision',
    useCallback(
      (next) => {
        if (typeof next === 'number' && next === ownRevisionRef.current) return;
        void refreshList().catch((error) => {
          console.error('[Lumo] Failed to refresh conversation list:', error);
        });
      },
      [refreshList],
    ),
  );

  /**
   * Writes a conversation through and keeps the local list in sync.
   */
  const save = useCallback(
    async (conversation: Conversation, { create = false } = {}): Promise<Conversation | null> => {
    const stored = await persistConversation(conversation, { insertIfMissing: create });
    if (!stored) return null;
    // Adopt the persistence layer's copy: screenshots are offloaded to Blob
    // references on write, so keeping the caller's base64 version in memory
    // both wastes RAM and makes every later checkpoint decode every image
    // again (the offload short-circuits on the stored reference).
    //
    // Only when the open conversation has not moved past the version that was
    // written. A save can resolve after the user started a newer turn, or after
    // another panel opened a newer record; adopting this older copy then would
    // drop the newer messages until their own write lands.
    setCurrent((prev) =>
      prev && prev.id === stored.id && prev.updatedAt <= conversation.updatedAt
        ? stored
        : prev,
    );
    await refreshList();
    await bumpRevision();
    return stored;
  }, [refreshList, bumpRevision]);

  /**
   * Writes a mid-stream snapshot — durability only, no observable side effects.
   */
  const saveDraft = useCallback(async (conversation: Conversation) => {
    await persistConversation(conversation, { insertIfMissing: false, project: false });
  }, []);

  /** Makes `conversation` the open one (pass `null` to start a fresh chat). */
  const open = useCallback(async (conversation: Conversation | null) => {
    setCurrent(conversation);
    const current = scopeRef.current;
    if (current) {
      const sessionKey = scopeConversationKey(current, slot);
      await sessionPanelStorage.set({ [sessionKey]: conversation?.id ?? null });
    }
  }, [slot]);

  /**
   * Opens a conversation by id, loading its messages.
   */
  const openById = useCallback(async (id: string) => {
    const conversation = await getConversation(id);
    if (!conversation) {
      await refreshList();
      return null;
    }
    setCurrent(conversation);
    const current = scopeRef.current;
    if (current) {
      const sessionKey = scopeConversationKey(current, slot);
      await sessionPanelStorage.set({ [sessionKey]: conversation.id });
    }
    return conversation;
  }, [slot, refreshList]);

  /**
   * Deletes a conversation. Returns whether the open one was removed.
   */
  const remove = useCallback(async (id: string) => {
    await deleteConversation(id);
    await refreshList();
    await bumpRevision();

    if (currentRef.current?.id !== id) return false;

    setCurrent(null);
    const currentScope = scopeRef.current;
    if (currentScope) {
      const sessionKey = scopeConversationKey(currentScope, slot);
      await sessionPanelStorage.set({ [sessionKey]: null });
    }
    return true;
  }, [slot, refreshList, bumpRevision]);

  const clearAll = useCallback(async () => {
    await clearConversations();
    const current = scopeRef.current;
    if (current) {
      const sessionKey = scopeConversationKey(current, slot);
      await sessionPanelStorage.set({ [sessionKey]: null });
    }
    setConversations([]);
    setCurrent(null);
    await bumpRevision();
  }, [slot, bumpRevision]);

  /**
   * Re-read the open conversation after another context wrote it.
   *
   * The turn host saves settled turns itself (it must: it can outlive the panel),
   * so this is how the view picks up the final message. The `updatedAt` guard
   * keeps a slower read from replacing a newer local edit.
   */
  const refreshCurrent = useCallback(async () => {
    const id = currentRef.current?.id;
    if (!id) return null;
    const stored = await getConversation(id);
    if (!stored) return null;
    setCurrent((prev) =>
      prev && prev.id === stored.id && (prev.updatedAt ?? 0) <= (stored.updatedAt ?? 0)
        ? stored
        : prev,
    );
    return stored;
  }, []);

  return {
    conversations,
    current,
    isReady,
    save,
    saveDraft,
    open,
    openById,
    refreshCurrent,
    remove,
    clearAll,
  };
}
