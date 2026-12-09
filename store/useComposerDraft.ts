/**
 * Restores and persists one panel's composer draft.
 *
 * The value's shape, key and retention rules live in `lib/composer-draft.ts`
 * and `lib/draft-store.ts`; this module is the React half: read once, write
 * debounced, and never lose the last keystroke to a teardown.
 *
 * ## Load before mount, not after
 *
 * The hook deliberately exposes `isReady` and the loaded draft *separately*
 * rather than hydrating a live composer with an effect. The panel mounts the
 * input only once `isReady` is true, so the restored text is the component's
 * initial state. Filling an already-mounted composer instead would race two
 * things that both write into it on a cold open:
 *
 * - a quick action from the right-click menu, which prefills the composer as
 *   soon as its panel looks idle and its model selection has loaded, and
 * - the user, who can start typing before any read resolves.
 *
 * Whichever arrives second would win, and in both orders the loser is the user's
 * text. Making the read a precondition has no such ordering.
 *
 * ## Writes
 *
 * Debounced, coalesced and strictly ordered. IndexedDB gives no ordering
 * guarantee across separate transactions, so a naive `void save()` per keystroke
 * could commit an older draft after a newer one and resurrect text the user
 * deleted. Here there is at most one write in flight; anything that arrives
 * meanwhile only sets a dirty flag, and the drain loop always writes the newest
 * content before it stops.
 *
 * Flushes happen at the three moments a document can still do asynchronous
 * work, matching `useChatStream`'s teardown handling:
 *
 * - `visibilitychange` → hidden: the reliable one. Closing a side panel hides
 *   the document first.
 * - unmount: teardown that never hides the document — a split panel closed with
 *   X, or collapsed because the window got narrow.
 * - `pagehide`: the tail case (the document can also be closed outright, e.g.
 *   `/exit`, which asks for an explicit flush just before calling
 *   `window.close()`), best effort because only synchronous work is guaranteed
 *   by then.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePanelScope } from '@/lib/hooks/use-panel-scope';
import {
  composerDraftKey,
  isComposerDraftEmpty,
  type ComposerDraft,
  type ComposerDraftContent,
} from '@/lib/conversation/composer-draft';
import {
  loadComposerDraft,
  pruneComposerDrafts,
  removeComposerDraft,
  saveComposerDraft,
} from '@/lib/conversation/draft-store';

/**
 * How long typing has to pause before the draft is written.
 *
 * Short enough that the gap a teardown can fall into is small, long enough that
 * a fast typist produces one write instead of one per keystroke. Every flush
 * point above closes the remaining gap outright.
 */
export const SAVE_DEBOUNCE_MS = 300;

interface UseComposerDraftOptions {
  /** Storage slot — the panel's identity, not its screen position. */
  slot: number;
}

interface UseComposerDraftReturn {
  /** Whether the stored draft has been read; the composer mounts after this. */
  isReady: boolean;
  /** The restored draft, for the composer's initial state. */
  draft: ComposerDraft | null;
  /**
   * Whether the composer currently holds unsent content.
   *
   * A function rather than a value so quick-action routing can read it without
   * re-rendering on every keystroke.
   */
  hasDraft: () => boolean;
  /** Writes the composer's current content through (debounced). */
  save: (content: ComposerDraftContent) => void;
  /**
   * Commits the pending draft immediately.
   *
   * For callers that know the document is about to go away (`/exit` closing the
   * side panel): starting the write before the teardown gives the transaction
   * the best chance to commit, which `pagehide` alone cannot promise.
   */
  flush: () => void;
  /**
   * Adds messages that never reached the model to the stored draft.
   *
   * Used from teardown paths: a panel leaving the screen with messages still
   * queued behind its turn has nowhere else to put them — the composer is already
   * unmounting — and dropping the user's text because the window got narrower
   * would be a silent loss. Requires the stored draft to have been read, so the
   * merged result cannot overwrite it with a partial value.
   */
  append: (items: readonly ComposerDraftContent[]) => void;
}

/**
 * Garbage collection of drafts belonging to windows that no longer exist.
 *
 * Started at most once per document: every mounted panel would otherwise list
 * the same handful of records and run the same deletes. Failures are logged and
 * then forgotten — a draft that survives an extra session costs a few KB, while
 * retrying on every mount would keep failing for the same reason.
 */
let pruneRequest: Promise<void> | null = null;

function pruneStaleDraftsOnce(): Promise<void> {
  pruneRequest ??= (async () => {
    const windowsApi = typeof chrome === 'undefined' ? undefined : chrome.windows;
    if (!windowsApi?.getAll) return;

    const windows = await windowsApi.getAll();
    const liveWindowIds = windows
      .map((win) => win.id)
      .filter((id): id is number => typeof id === 'number');
    // An empty result is a failed probe, not a browser with no windows: treating
    // it as "nothing is live" would delete every draft on the machine.
    if (liveWindowIds.length === 0) return;

    // Tab-scoped drafts die with their tab. `undefined` (not `[]`) when the tabs
    // API is unreachable, so an unavailable probe never reads as "no tabs live".
    let liveTabIds: number[] | undefined;
    try {
      const tabs = await chrome.tabs.query({});
      const ids = tabs.map((tab) => tab.id).filter((id): id is number => typeof id === 'number');
      liveTabIds = ids.length > 0 ? ids : undefined;
    } catch {
      liveTabIds = undefined;
    }

    await pruneComposerDrafts({ liveWindowIds, liveTabIds });
  })().catch((error: unknown) => {
    console.error('[Lumo] Failed to prune composer drafts:', error);
  });
  return pruneRequest;
}

export function useComposerDraft(options: UseComposerDraftOptions): UseComposerDraftReturn {
  const { slot } = options;
  const scope = usePanelScope();

  const [draft, setDraft] = useState<ComposerDraft | null>(null);
  const [isReady, setIsReady] = useState(false);

  /** `null` until the scope resolves; the read and every write gate on it. */
  const key = scope == null ? null : composerDraftKey(scope, slot);
  const keyRef = useRef<string | null>(key);
  keyRef.current = key;

  /**
   * The newest content the composer reported, or `null` when it is empty.
   * A ref rather than state: every keystroke updates it, and re-rendering the
   * panel tree for a value no render reads would be pure waste.
   */
  const latestRef = useRef<ComposerDraftContent | null>(null);
  /**
   * The exact object last committed (or read). Compared by identity, because
   * every `save` hands over a fresh object: equal references mean "no change",
   * without serialising megabytes of base64 to find that out.
   */
  const writtenRef = useRef<ComposerDraftContent | null | undefined>(undefined);
  /** Set while a write is in flight; coalesces bursts and keeps them ordered. */
  const dirtyRef = useRef(false);
  const drainingRef = useRef(false);
  /** Writes are meaningless before the read: they would store the empty start. */
  const readyRef = useRef(false);
  /** The key the in-memory content belongs to; a mismatch means "do not write". */
  const loadedKeyRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * Writes whatever is newest, one transaction at a time.
   *
   * The key and the content are read **together** and the write is skipped when the
   * key changed underneath them: `latestRef` holds the text of the scope the
   * composer was showing, and `keyRef` may already be the next one. Writing that
   * pair would put one tab's half-written message into another tab's draft.
   */
  const drain = useCallback(async () => {
    if (drainingRef.current) return;
    drainingRef.current = true;
    try {
      while (dirtyRef.current) {
        dirtyRef.current = false;
        const target = keyRef.current;
        const content = latestRef.current;
        if (!target || content === writtenRef.current) continue;
        if (target !== loadedKeyRef.current) continue;

        if (content === null) {
          await removeComposerDraft(target);
        } else {
          await saveComposerDraft(target, content);
        }
        writtenRef.current = content;
      }
    } catch (error) {
      // The in-memory draft is still intact, so the next edit retries; surfacing
      // a failed write must not tear down the composer.
      console.error('[Lumo] Failed to persist the composer draft:', error);
    } finally {
      drainingRef.current = false;
    }
  }, []);

  /** Commits the pending draft now instead of waiting out the debounce. */
  const flush = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    dirtyRef.current = true;
    void drain();
  }, [drain]);

  const save = useCallback(
    (content: ComposerDraftContent) => {
      if (!readyRef.current) return;

      latestRef.current = isComposerDraftEmpty(content)
        ? null
        : {
            text: content.text,
            images: content.images,
            textAttachments: content.textAttachments,
          };

      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        dirtyRef.current = true;
        void drain();
      }, SAVE_DEBOUNCE_MS);
    },
    [drain],
  );

  const hasDraft = useCallback(() => latestRef.current !== null, []);

  const append = useCallback(
    (items: readonly ComposerDraftContent[]) => {
      if (!readyRef.current || items.length === 0) return;

      const base = latestRef.current;
      const texts = [
        ...(base?.text ? [base.text] : []),
        ...items.map((item) => item.text).filter((text) => text.length > 0),
      ];
      const merged: ComposerDraftContent = {
        text: texts.join('\n\n'),
        images: [...(base?.images ?? []), ...items.flatMap((item) => item.images)],
        textAttachments: [
          ...(base?.textAttachments ?? []),
          ...items.flatMap((item) => item.textAttachments),
        ],
      };

      latestRef.current = isComposerDraftEmpty(merged) ? null : merged;
      // Written through immediately: the caller is unmounting, so there is no
      // later keystroke that would carry this value to disk.
      flush();
    },
    [flush],
  );

  // ─── Read (once per panel lifetime) ───────────────────────────────────────

  useEffect(() => {
    if (key === null) return;
    let cancelled = false;

    void pruneStaleDraftsOnce();

    void (async () => {
      try {
        const stored = await loadComposerDraft(key);
        if (cancelled) return;
        const content = stored
          ? {
              text: stored.text,
              images: stored.images,
              textAttachments: stored.textAttachments,
            }
          : null;
        latestRef.current = content;
        loadedKeyRef.current = key;
        // Just read, so it is already stored: writing it back would only extend
        // the TTL of a draft the user has not touched.
        writtenRef.current = content;
        setDraft(stored);
      } catch (error) {
        console.error('[Lumo] Failed to restore the composer draft:', error);
      } finally {
        if (!cancelled) {
          readyRef.current = true;
          setIsReady(true);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [key]);

  // ─── Flush on the moments a document can still write ──────────────────────

  useEffect(() => {
    const flushIfReady = () => {
      if (readyRef.current) flush();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushIfReady();
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', flushIfReady);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', flushIfReady);
      // Unmount is the last chance for teardown that keeps the document alive
      // (X on a split panel, a width collapse). The write is asynchronous, but
      // the transaction is started before the component is gone and IndexedDB
      // commits it, which is the same reasoning `useChatStream` relies on.
      flushIfReady();
    };
  }, [flush]);

  return { isReady, draft, hasDraft, save, flush, append };
}
