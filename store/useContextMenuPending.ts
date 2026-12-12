/**
 * Consumes quick actions the background left in `chrome.storage.session`.
 *
 * Two paths must both work, which is why the payload goes through storage
 * rather than `chrome.runtime.sendMessage`:
 * - Cold open: the panel was closed when the menu was clicked, so the payload
 *   was already written by the time we mount and must be read on mount.
 * - Warm: the panel was open, so the write arrives as a storage change event.
 *
 * Both funnel into one callback, deduplicated **by payload identity** so the
 * overlap applies an action once.
 *
 * Storage is extension-wide, and in tab-owned mode one panel document exists per
 * *tab* that ever opened the panel — Chrome keeps a hidden one alive while its tab
 * is in the background (see `doc/panel-scope.md`). So a payload is addressed to one
 * panel: it is stored under that panel's scope key
 * (`contextMenuPendingKey`, `w12` / `w12.t34`), and this hook only reads, watches
 * and clears its own. Two tabs' actions coexist, and a document of another tab can
 * neither claim one nor clear it.
 *
 * ## Delivery is guaranteed, and bounded
 *
 * A right-click that appears to do nothing is the one failure this feature cannot
 * afford, so nothing here may wait forever:
 *
 * - The payload is held while the consumer says it is not ready (the layout is
 *   still being restored, so routing would talk to a one-panel guess). That hold
 *   has a deadline: after {@link RELEASE_TIMEOUT_MS} the action is delivered to
 *   whatever exists. The consumer's own preconditions — model selection and a
 *   mounted composer — are re-checked where the action lands, so an early
 *   delivery is queued there rather than lost.
 * - Deduplication compares the payload itself, not a clock. Two clicks in the same
 *   millisecond are two clicks; a monotonic `timestamp > last` guard silently
 *   dropped the second one.
 */

import { useEffect, useRef } from 'react';
import { contextMenuPendingKey, type ContextMenuPendingData } from '@/lib/prompt/context-menu';
import { usePanelScope } from '@/lib/hooks/use-panel-scope';

/**
 * How long a pending action stays valid. A payload older than this was left by a
 * click the user has since abandoned (they closed the panel, walked away, then
 * reopened it), and firing it then would be a surprise.
 */
const PENDING_TTL_MS = 30_000;

/**
 * How long an action may be held waiting for the consumer to declare readiness.
 *
 * Long enough for the layout restore and the width measurement (both are storage
 * and DOM reads), short enough that a consumer stuck in a state it never leaves
 * cannot swallow the click.
 */
export const RELEASE_TIMEOUT_MS = 2_000;

interface UseContextMenuPendingOptions {
  /**
   * Whether the consumer is ready to route an action.
   *
   * On a cold open the panel mounts long before it knows how many chat panels it
   * should show — that count is an async storage read — so dispatching on the
   * next animation frame (the previous behaviour) could route to panel 0 while
   * panel 1 was still on its way, ignoring the user's split layout. Gating on an
   * explicit signal replaces that guess about timing with a fact; the deadline
   * above keeps it from becoming a trap.
   *
   * Defaults to ready, for consumers with nothing to wait for.
   */
  isReady?: boolean;
}

/** Identity of one click's payload, for deduplication across the two read paths. */
function signature(pending: ContextMenuPendingData): string {
  return `${pending.actionId}@${pending.timestamp}`;
}

export function useContextMenuPending(
  /**
   * Applies the action.
   *
   * Return `false` when there is nowhere to put it yet (no panel has registered),
   * and the payload is kept and retried instead of being dropped — the deadline
   * bounds how long the *readiness* wait lasts, not whether the click survives.
   */
  onPending: (pending: ContextMenuPendingData) => boolean | void,
  options?: UseContextMenuPendingOptions,
) {
  const isReady = options?.isReady ?? true;
  const scope = usePanelScope();

  // Held in a ref so a changing callback identity cannot re-run the effect and
  // re-consume a payload.
  const onPendingRef = useRef(onPending);
  onPendingRef.current = onPending;

  /** Signature of the payload already applied, so the two read paths cannot double-fire. */
  const appliedRef = useRef<string | null>(null);
  /** Payload that arrived before the consumer was ready. */
  const heldRef = useRef<ContextMenuPendingData | null>(null);
  const isReadyRef = useRef(isReady);
  isReadyRef.current = isReady;
  /**
   * This document's address, or `null` while the scope is unresolved.
   *
   * The key is what makes the payload ours, so an unresolved scope simply cannot
   * consume: there is no address to read from. In practice the tree mounts only
   * after `usePanelScopeSync` has published (see `entrypoints/sidepanel/App.tsx`).
   */
  const pendingKey = scope ? contextMenuPendingKey(scope) : null;
  const pendingKeyRef = useRef(pendingKey);
  pendingKeyRef.current = pendingKey;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  useEffect(() => {
    if (!pendingKey) return;

    let releaseTimer: ReturnType<typeof setTimeout> | null = null;

    const clearKey = () => {
      void chrome.storage.session.remove(pendingKey).catch(() => {});
    };

    const cancelHold = () => {
      if (releaseTimer !== null) clearTimeout(releaseTimer);
      releaseTimer = null;
    };

    const deliver = (pending: ContextMenuPendingData, reason: string) => {
      const id = signature(pending);
      if (appliedRef.current === id) {
        // Same click, read twice (mount read + change event): it counts once.
        clearKey();
        return;
      }
      // Applied before the effect runs: a consumer that refuses must not be called
      // again for the same click on the retry.
      appliedRef.current = id;
      const handled = onPendingRef.current(pending);
      if (handled === false) {
        // Nowhere to put it yet. Keep it and retry rather than dropping the click;
        // the timer below is the only thing between it and being lost.
        console.info(`[Lumo] Quick action "${pending.actionId}" has no panel yet; retrying.`);
        appliedRef.current = null;
        hold(pending);
        return;
      }
      console.info(`[Lumo] Quick action "${pending.actionId}" delivered (${reason}).`);
      // Clear so it is not re-applied the next time the panel opens.
      clearKey();
    };

    /**
     * Keep the payload until the consumer is ready — with a deadline, so a panel
     * that never reports readiness cannot swallow the click.
     */
    const hold = (pending: ContextMenuPendingData) => {
      heldRef.current = pending;
      cancelHold();
      releaseTimer = setTimeout(() => {
        releaseTimer = null;
        const held = heldRef.current;
        heldRef.current = null;
        if (!held) return;
        if (Date.now() - held.timestamp >= PENDING_TTL_MS) {
          console.info(`[Lumo] Dropping quick action "${held.actionId}": too old to apply.`);
          clearKey();
          return;
        }
        deliver(held, 'held payload, deadline reached');
      }, RELEASE_TIMEOUT_MS);
      console.info(`[Lumo] Quick action "${pending.actionId}" held until the panel is ready.`);
    };

    /**
     * An action found under this panel's key that was fired on another tab.
     *
     * Tab ids are only unique inside one browser session (`doc/panel-scope.md`),
     * so an action nobody consumed can outlive its tab and a later tab can be
     * given the same id. The payload carries the tab it came from, so the two
     * must agree with the address; when they do not, the payload is dead weight
     * its own tab can never legitimately claim, and it is cleared here.
     */
    const isStale = (pending: ContextMenuPendingData): boolean => {
      const own = scopeRef.current;
      if (!own || own.tabId == null) return false;
      return pending.pageContext.tabId !== own.tabId;
    };

    const consume = (pending: ContextMenuPendingData) => {
      if (isStale(pending)) {
        console.info(`[Lumo] Dropping quick action "${pending.actionId}": fired on another tab.`);
        clearKey();
        return;
      }
      if (!isReadyRef.current) {
        // Last one wins; a newer click supersedes a held one, and the deadline
        // guarantees the survivor is not held forever.
        hold(pending);
        return;
      }
      deliver(pending, 'panel ready');
    };

    const consumeOnMount = async () => {
      try {
        const result = await chrome.storage.session.get(pendingKey);
        const pending = result[pendingKey] as ContextMenuPendingData | undefined;
        if (!pending) return;
        if (Date.now() - pending.timestamp >= PENDING_TTL_MS) {
          console.info(`[Lumo] Dropping stale quick action "${pending.actionId}".`);
          clearKey();
          return;
        }
        consume(pending);
      } catch {
        // Session storage unavailable: nothing to consume.
      }
    };

    void consumeOnMount();

    const listener = (
      changes: { [key: string]: chrome.storage.StorageChange },
      areaName: string,
    ) => {
      if (areaName !== 'session') return;
      const pending = changes[pendingKey]?.newValue as ContextMenuPendingData | undefined;
      if (pending) consume(pending);
    };

    chrome.storage.onChanged.addListener(listener);
    return () => {
      cancelHold();
      chrome.storage.onChanged.removeListener(listener);
    };
    // `pendingKey` is the address, so a change of scope must re-address the
    // listener; `isReady` and the scope itself are read through refs so becoming
    // ready does not re-read and re-consume (that release is handled below).
  }, [pendingKey]);

  // Release a held payload as soon as the consumer is ready — the deadline in the
  // effect above is only the fallback for when it never is.
  useEffect(() => {
    if (!isReady) return;
    const held = heldRef.current;
    if (!held) return;
    heldRef.current = null;
    const id = signature(held);
    if (appliedRef.current === id) return;
    appliedRef.current = id;
    const handled = onPendingRef.current(held);
    const key = pendingKeyRef.current;
    if (handled === false) {
      // No panel has mounted yet after all: keep it for the next readiness change.
      heldRef.current = held;
      return;
    }
    console.info(`[Lumo] Quick action "${held.actionId}" delivered (panel became ready).`);
    if (key) void chrome.storage.session.remove(key).catch(() => {});
  }, [isReady]);
}
