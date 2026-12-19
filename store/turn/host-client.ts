/**
 * The panel's handle on the turn host.
 *
 * A thin, reconnecting Port client. It holds the last {@link SlotSnapshot} the
 * host published and turns each command into a message; nothing about turn
 * behaviour lives here (that is `TurnSlot`, in the host).
 *
 * Two properties matter for correctness:
 *
 * - **Convergence, not replay.** Re-attaching (panel re-opened, extension
 *   reloaded, host restarted) delivers a full snapshot, so the view cannot end up
 *   half-way through a stream it never saw start.
 * - **`seq` ordering.** Snapshots are coalesced by the host and interleaved with
 *   one-shot events, so a stale snapshot must never overwrite a newer one.
 */

import {
  DISCONNECT_GRACE_MS,
  TURN_HOST_PORT,
  type HostCommand,
  type HostEvent,
  type SlotSnapshot,
} from '@/lib/turn-host/protocol';
import { consumePortError } from '@/lib/platform/runtime-errors';
import { setBackgroundTurns } from '@/lib/platform/background-turns';
import type { CompactionNotice, Conversation, ModelConfig, ProviderConfig, QueuedUserInput } from '@/types';
import type { AttachInfo, SlotSendInput, TurnEngine } from './engine';
import { sameScope } from '@/lib/platform/panel-scope';

/**
 * Backstop for `detachAndClose`, in case the reply never arrives.
 *
 * The detach is answered these days, so the disconnect normally happens as soon as
 * the host confirms. This timer only covers a host that died mid-flight — and it has
 * to outlast the host's own grace period, so an unanswered detach can never be
 * read as a closed panel. Derived, not copied.
 */
const DETACH_CLOSE_FALLBACK_MS = DISCONNECT_GRACE_MS + 100;
/** Reconnect delay after the host document went away (extension reload). */
const RECONNECT_MIN_MS = 400;
/**
 * Ceiling for the reconnect delay.
 *
 * A host that cannot be reached at all — offscreen documents unavailable, an
 * extension mid-reload, a port that keeps failing — must not turn into a
 * fixed-rate retry loop for the rest of the session. Exponential backoff keeps a
 * transient restart cheap (400 ms) while a permanent failure settles at one probe
 * every 30 s.
 */
const RECONNECT_MAX_MS = 30_000;
/** How long a fresh connection waits for its first snapshot before retrying. */
const HANDSHAKE_MS = 2500;

export class TurnHostClient implements TurnEngine {
  private port: chrome.runtime.Port | null = null;
  private value: SlotSnapshot | null = null;
  private info: AttachInfo | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly noticeListeners = new Set<(notice: CompactionNotice) => void>();
  private readonly savedListeners = new Set<(conversationId: string | null) => void>();
  private readonly conversationListeners = new Set<(conversationId: string | null) => void>();
  private readonly takenListeners = new Set<(conversationId: string) => void>();
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private requestSeq = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Consecutive failed/abandoned connections; drives the backoff. */
  private reconnectAttempt = 0;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Last disconnect reason that was logged, so a down host logs once. */
  private disconnectReason: string | undefined;
  /**
   * The column was closed: the slot id is given up and the turn keeps running.
   *
   * `park` takes the binding out of the host's key table and (when something is
   * running) moves it out of reach, so an `attach` that runs afterwards — the
   * close path itself updates state, which re-runs the panel's attach effect —
   * cannot silently recreate a slot the host has just been told to forget. The
   * turn is *not* stopped: it is reachable through the running list and adopted
   * back when its conversation is opened, which is the rule `+` follows too.
   */
  private parked = false;
  private disposed = false;
  /**
   * User actions posted before the slot was bound, in the order they happened.
   *
   * A right-click action — or a message typed the instant the panel appears — can
   * reach the engine before the port exists, or before the host has processed this
   * view's `attach`. Both are asynchronous (the offscreen document is created on
   * demand, and the first snapshot is the proof the slot exists), so dropping such a
   * command loses a user action silently: the composer clears, the turn never
   * starts, and nothing anywhere says why. These are held and replayed in order once
   * the host has answered — the one thing here that cannot be re-derived, because it
   * is an event rather than state.
   */
  private readonly held: HostCommand[] = [];

  /** Commands that carry a user action, as opposed to convergent view state. */
  private static readonly USER_ACTION: ReadonlySet<HostCommand['type']> = new Set([
    'send',
    'enqueue',
    'retry',
    'compact',
    'regenerate',
    'deleteMessage',
  ]);

  /** How many held actions to keep while the host is unreachable. */
  private static readonly MAX_HELD = 8;

  // -------------------------------------------------------------------------
  // Engine surface
  // -------------------------------------------------------------------------

  snapshot(): SlotSnapshot | null {
    return this.value;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onNotice(listener: (notice: CompactionNotice) => void): () => void {
    this.noticeListeners.add(listener);
    return () => {
      this.noticeListeners.delete(listener);
    };
  }

  onConversationSaved(listener: (conversationId: string | null) => void): () => void {
    this.savedListeners.add(listener);
    return () => {
      this.savedListeners.delete(listener);
    };
  }

  /**
   * Another panel took the conversation this one was holding (a race).
   *
   * The view must stop showing it: its slot has moved, so what it holds is a record
   * nobody is writing any more.
   */
  onConversationTaken(listener: (conversationId: string) => void): () => void {
    this.takenListeners.add(listener);
    return () => {
      this.takenListeners.delete(listener);
    };
  }

  onConversation(listener: (conversationId: string | null) => void): () => void {
    this.conversationListeners.add(listener);
    return () => {
      this.conversationListeners.delete(listener);
    };
  }

  attach(info: AttachInfo): void {
    this.bind(info, false);
  }

  /**
   * Re-attach even though nothing but visibility changed.
   *
   * `attach` folds that case into a `visibility` command, which tells the host
   * what the slot should report but not *who* is reporting it: a document that
   * was hidden while another one attached would stay mute on the way back. This
   * sends the `attach` the host needs to hand the slot over
   * (`TurnHost.runCommand` → `bindPort`), and is only used when a document
   * becomes visible.
   */
  reclaim(info: AttachInfo): void {
    this.bind(info, true);
  }

  private bind(info: AttachInfo, force: boolean): void {
    if (this.parked) return;
    const changed =
      this.info == null ||
      !sameScope(this.info.scope, info.scope) ||
      this.info.slot !== info.slot ||
      this.info.conversationId !== info.conversationId ||
      this.info.closeBehavior !== info.closeBehavior;
    this.info = info;
    if (!this.port) {
      this.connect();
      return;
    }
    // Visibility changes are cheap and idempotent; identity changes re-attach.
    if (force || changed) this.postCommand({ type: 'attach', ...info });
    else this.postCommand({ type: 'visibility', visible: info.panelVisible });
  }

  detach(interrupt: boolean): void {
    if (this.parked) return;
    this.postCommand({ type: 'detach', interrupt });
  }

  detachAndClose(interrupt: boolean): void {
    // A parked client is already mid-shutdown: `park` owns the sequence (it waits
    // for the host's reply before dropping the port, exactly as the detach below
    // does), so doing it twice would only race the message it is waiting on.
    if (this.parked) return;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(fallback);
      this.dispose();
    };
    // The reply is the ordering guarantee: the host has handled the detach before
    // the port disappears. `detach` stays fire-and-forget for `pagehide`, where
    // the document is dying and nothing could await it.
    const fallback = setTimeout(finish, DETACH_CLOSE_FALLBACK_MS);
    void this.request<void>({ type: 'detach', interrupt }).catch(() => undefined).finally(finish);
  }

  setVisible(visible: boolean): void {
    if (this.parked || !this.info) return;
    this.info = { ...this.info, panelVisible: visible };
    this.postCommand({ type: 'visibility', visible });
  }

  select(conversationId: string | null, _conversation: Conversation | null = null): void {
    if (this.info) this.info = { ...this.info, conversationId };
    this.postCommand({ type: 'select', conversationId });
  }

  async send(input: SlotSendInput): Promise<void> {
    this.postCommand({ type: 'send', ...input });
  }

  stop(): Promise<QueuedUserInput[]> {
    return this.request<QueuedUserInput[]>({ type: 'stop' });
  }

  park(): void {
    if (this.parked) return;
    this.parked = true;
    // The column is closed: an action still waiting for the handshake belongs to a
    // chat the user has left.
    this.discardHeld();
    // Same ordering guarantee as `detachAndClose`: the host has to hear `park`
    // before the port disappears. A disconnect it sees first is indistinguishable
    // from a closed panel, and a `closePanelBehavior: 'stop'` policy would abort
    // the very turn this command exists to keep.
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(fallback);
      this.dispose();
    };
    const fallback = setTimeout(finish, DETACH_CLOSE_FALLBACK_MS);
    void this.request<null>({ type: 'park' }).catch(() => undefined).finally(finish);
  }

  retry(payload: { provider: ProviderConfig; model: ModelConfig }): void {
    this.postCommand({ type: 'retry', provider: payload.provider, model: payload.model });
  }

  compact(payload: { provider: ProviderConfig; model: ModelConfig }): void {
    this.postCommand({ type: 'compact', provider: payload.provider, model: payload.model });
  }

  enqueue(content: QueuedUserInput): void {
    this.postCommand({ type: 'enqueue', content });
  }

  dequeue(id: string): Promise<QueuedUserInput | null> {
    return this.request<QueuedUserInput | null>({ type: 'dequeue', id });
  }

  regenerate(
    messageId: string,
    payload: { provider: ProviderConfig; model: ModelConfig },
  ): void {
    this.postCommand({
      type: 'regenerate',
      messageId,
      provider: payload.provider,
      model: payload.model,
    });
  }

  deleteMessage(messageId: string): void {
    this.postCommand({ type: 'deleteMessage', messageId });
  }

  forget(conversationId: string): void {
    this.postCommand({ type: 'forget', conversationId });
  }

  forgetAll(): void {
    this.postCommand({ type: 'forgetAll' });
  }

  dispose(): void {
    this.disposed = true;
    // Anything still waiting was meant for a view that no longer exists: replaying
    // it against a later attach would run an action nobody asked for any more.
    this.discardHeld();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.reconnectTimer = null;
    this.handshakeTimer = null;
    this.rejectPending(new Error('The turn host connection was closed'));
    // `clearBackgroundTurns` is deliberately *not* called here: on a scope switch
    // the outgoing client is disposed while the incoming one is already attached,
    // and clearing would wipe the list the new panel just received. The list is
    // module state in this document — it dies with the document, and every attach
    // re-publishes it.
    try {
      this.port?.disconnect();
    } catch {
      // Already gone.
    }
    this.port = null;
  }

  // -------------------------------------------------------------------------
  // Transport
  // -------------------------------------------------------------------------

  private connect(): void {
    if (this.disposed) return;
    try {
      this.port = chrome.runtime.connect({ name: TURN_HOST_PORT });
    } catch (error) {
      // The offscreen document is gone (extension reload, crash). Retry: the
      // caller ensures the document exists, and a later attach re-creates it.
      console.warn('[Lumo] Failed to reach the turn host:', error);
      this.scheduleReconnect();
      return;
    }

    const port = this.port;
    port.onMessage.addListener((message: unknown) => this.receive(message as HostEvent));
    port.onDisconnect.addListener(() => {
      // Expected here: the host document is created on demand and closes when it
      // is idle. Reading the pending error is what keeps Chrome from logging
      // `Unchecked runtime.lastError: Could not establish connection` against the
      // side panel; the reconnect below is the actual handling.
      const reason = consumePortError();
      if (this.port === port) this.port = null;
      if (this.disposed) return;
      if (reason && reason !== this.disconnectReason) {
        this.disconnectReason = reason;
        console.debug('[Lumo] Turn host port closed:', reason);
      }
      // The host document went away; reconnect so a restarted host re-attaches.
      this.scheduleReconnect();
    });

    // The host answers `attach` with a snapshot. If it never does, the document
    // exists but is not listening yet (it can be created and connected to in the
    // same tick); reconnect once the handshake window expires.
    this.armHandshake();
    if (this.info) this.postCommand({ type: 'attach', ...this.info });
  }

  private armHandshake(): void {
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (!this.port || this.value) return;
      try {
        this.port.disconnect();
      } catch {
        // Already closed.
      }
    }, HANDSHAKE_MS);
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    const delay = Math.min(
      RECONNECT_MIN_MS * 2 ** this.reconnectAttempt,
      RECONNECT_MAX_MS,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private postCommand(command: HostCommand, requestId?: string): void {
    // A request owns a promise that has to settle, so only a live port can answer
    // it; an action is held instead of lost while the slot is not ready.
    if (!requestId && TurnHostClient.USER_ACTION.has(command.type) && !this.canPost()) {
      this.hold(command);
      return;
    }
    const port = this.port;
    if (!port) {
      // Not connected yet: the attach that caused this will replay state.
      if (requestId) this.rejectRequest(requestId, new Error('The turn host is not connected'));
      return;
    }
    try {
      port.postMessage({ type: 'command', ...(requestId ? { requestId } : {}), command });
    } catch (error) {
      if (requestId) this.rejectRequest(requestId, error as Error);
    }
  }

  /**
   * Whether the host can accept a user action right now.
   *
   * The first snapshot is what proves the host processed this view's `attach`; the
   * port alone is not enough, because a command that arrives before the slot exists
   * is rejected there (`Cannot run "send" before attach`).
   */
  private canPost(): boolean {
    return this.port !== null && this.value !== null;
  }

  private hold(command: HostCommand): void {
    if (this.held.length >= TurnHostClient.MAX_HELD) {
      const dropped = this.held.shift();
      console.warn(
        '[Lumo] Dropping a queued action: the turn host is not reachable.',
        dropped?.type,
      );
    }
    this.held.push(command);
  }

  /** Replays held actions, oldest first, once the slot is bound. */
  private flushHeld(): void {
    while (this.held.length > 0 && this.canPost()) {
      this.postCommand(this.held.shift()!);
    }
  }

  /** Forgets held actions: the view they belonged to is gone. */
  private discardHeld(): void {
    this.held.length = 0;
  }

  private request<T>(command: HostCommand): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.requestSeq += 1;
      const requestId = `req-${this.requestSeq}`;
      this.pending.set(requestId, {
        resolve: (value) => resolve(value as T),
        reject,
      });
      this.postCommand(command, requestId);
    });
  }

  private receive(event: HostEvent): void {
    switch (event.type) {
      case 'snapshot':
        this.applySnapshot(event.snapshot);
        // The slot is bound now (a snapshot is the answer to `attach`), so the
        // user actions that arrived before it can finally run.
        this.flushHeld();
        return;
      case 'notice':
        for (const listener of [...this.noticeListeners]) listener(event.notice);
        return;
      case 'conversation-saved':
        for (const listener of [...this.savedListeners]) listener(event.conversationId);
        return;
      case 'conversation':
        for (const listener of [...this.conversationListeners]) listener(event.conversationId);
        return;
      case 'host-state':
        setBackgroundTurns(event.running, event.held);
        return;
      case 'conversation-taken':
        for (const listener of [...this.takenListeners]) listener(event.conversationId);
        return;
      case 'reply': {
        const waiter = this.pending.get(event.requestId);
        if (!waiter) return;
        this.pending.delete(event.requestId);
        if (event.ok) waiter.resolve(event.value);
        else waiter.reject(new Error(event.error ?? 'The turn host rejected the command'));
        return;
      }
      default:
        return;
    }
  }

  private applySnapshot(snapshot: SlotSnapshot): void {
    // The host answered, so the previous disconnect reason is history; the next
    // one (if any) is worth a line again. It is also the proof of life that
    // resets the reconnect backoff.
    this.disconnectReason = undefined;
    this.reconnectAttempt = 0;
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    // Coalesced snapshots can arrive out of order; keep the newest *of this slot*.
    // A different slot means the panel's view was re-keyed (a parked conversation
    // adopted back, a retired slot replaced): its sequence is its own and starts
    // over, so comparing bare numbers would throw the new conversation away and
    // leave the panel rendering the old one — rows and all.
    if (
      this.value &&
      snapshot.instanceId === this.value.instanceId &&
      snapshot.seq <= this.value.seq
    ) {
      return;
    }
    this.value = snapshot;
    if (this.info && this.info.conversationId !== snapshot.conversationId) {
      this.info = { ...this.info, conversationId: snapshot.conversationId };
    }
    for (const listener of [...this.listeners]) listener();
  }

  private rejectRequest(requestId: string, error: Error): void {
    const waiter = this.pending.get(requestId);
    if (!waiter) return;
    this.pending.delete(requestId);
    waiter.reject(error);
  }

  private rejectPending(error: Error): void {
    for (const [requestId, waiter] of [...this.pending]) {
      this.pending.delete(requestId);
      waiter.reject(error);
    }
  }
}

/** Whether this context can reach a turn host at all (Chrome/Edge, not jsdom). */
export function canReachTurnHost(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    Boolean(chrome.offscreen?.createDocument) &&
    Boolean(chrome.runtime?.connect)
  );
}
