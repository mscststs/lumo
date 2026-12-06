/**
 * The offscreen turn host: turns that outlive their panel.
 *
 * One instance per extension profile, started by `entrypoints/offscreen/main.ts`
 * next to the Linux VM host. It owns one {@link TurnSlot} per side-panel slot and
 * publishes each slot's state to whichever panel is attached — a closed panel is
 * simply an unattached slot, not an aborted turn.
 *
 * ## Why an offscreen document
 *
 * Measured on Chrome 156 (`/tmp/lumo-probe`): a service worker dies after ~30s
 * idle and a single message handler is cut at ~6 minutes, while an offscreen
 * document stays alive indefinitely with normal timers. A turn is minutes long
 * and must survive the panel being closed, so it cannot live in the worker.
 * What the worker has (and the offscreen host does not) is the `chrome.*` API
 * surface; `lib/turn-host/*` bridges exactly those calls and nothing else.
 *
 * ## Publishing
 *
 * A stream emits an update per token. Snapshots are coalesced on a short timer so
 * a burst of tokens costs a handful of structured clones instead of hundreds;
 * the trailing update always flushes, so the view never rests on a stale frame.
 * Messages that are not part of a snapshot (`notice`, `conversation-saved`, the adopted
 * conversation) go out immediately — they are ordering signals, not state.
 *
 * ## Detach policy
 *
 * A panel can go away in two ways: its document is closed (the Port disconnects)
 * or its React subtree unmounts while the document lives (split view narrowing,
 * conversation switch). Both are routed through {@link TurnHost.releaseSlot},
 * which applies the user's `closePanelBehavior`. Disconnects get a short grace
 * period because React StrictMode mounts, unmounts and mounts again in
 * development; without it, that second unmount would kill a just-started turn.
 */

import { TurnHostStorage } from '@/store/turn/host-storage';
import {
  DEFAULT_RUNNING_BADGE,
  countBadgedTurns,
  normalizeRunningBadge,
  type RunningBadgeMode,
} from '@/lib/settings/running-badge';
import { brokeredInvocationTrace, setBadge } from '@/lib/turn-host/bridge';
import { consumePortError } from '@/lib/platform/runtime-errors';
import { onStorageChange } from '@/lib/platform/runtime-storage';
import { storage } from '@/lib/platform/storage';
import {
  TURN_HOST_PORT,
  expectsReply,
  type HostCommand,
  type HostCommandEnvelope,
  type HostEvent,
  type SlotSnapshot,
} from '@/lib/turn-host/protocol';
import { TurnSlot, type SlotPorts } from '@/store/turn/slot';
import type { CompactionNotice, Conversation } from '@/types';

/**
 * Coalescing window for stream snapshots.
 *
 * ~30 frames/s: indistinguishable from the token stream for a human, and it
 * bounds how often a large `parts` array is structured-cloned across the Port.
 */
const SNAPSHOT_INTERVAL_MS = 32;

/**
 * How long a disconnect waits before it is treated as a closed panel.
 *
 * Long enough to swallow React's StrictMode unmount/remount and a reload of the
 * same document, short enough that "closed the panel" still aborts promptly when
 * the user chose that behaviour.
 */
const DISCONNECT_GRACE_MS = 300;

interface Binding {
  key: string;
  slot: TurnSlot;
  windowId: number | null;
  panelId: number;
  closeBehavior: 'continue' | 'stop';
  port: chrome.runtime.Port | null;
  timer: ReturnType<typeof setTimeout> | null;
  pending: SlotSnapshot | null;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
}

export class TurnHost {
  /** Where the host's conversation writes go (see `host-storage.ts`). */
  private readonly store = new TurnHostStorage();
  private readonly bindings = new Map<string, Binding>();
  private readonly portKeys = new Map<chrome.runtime.Port, string>();
  private readonly portSeq = new WeakMap<chrome.runtime.Port, number>();
  private nextPortSeq = 0;
  private started = false;
  /**
   * Ring buffer of the last commands, for diagnostics.
   *
   * The host has no UI and no console a user can reach, so an ordering bug (a
   * panel attaching with the wrong conversation, a stray reset) is otherwise
   * invisible. Read through `__lumoTurnHost.debugLog()`.
   */
  private readonly trace: string[] = [];
  private unsubscribeStorage: (() => void) | null = null;
  /**
   * Badge policy, mirrored from `uiSettings.runningBadge`.
   *
   * Cached rather than read per publish: a stream emits per token, and a storage
   * round trip through the worker on each one would be absurd. It is refreshed at
   * startup and whenever settings change.
   */
  private badgeMode: RunningBadgeMode = DEFAULT_RUNNING_BADGE;
  /** Last count pushed to the worker, so only real changes cost a message. */
  private badgeCount = -1;

  /** Register the Port listener. Idempotent; the offscreen document loads once. */
  start(): void {
    if (this.started) return;
    this.started = true;
    chrome.runtime.onConnect.addListener(this.handleConnect);

    void this.refreshBadgeMode();
    this.unsubscribeStorage = onStorageChange((area, changes) => {
      if (area !== 'local' || !changes.uiSettings) return;
      void this.refreshBadgeMode();
    });

    // The document is going away (extension update/reload, browser shutdown).
    // Best effort: if this does not land, `onStartup`/`onInstalled` clear it.
    window.addEventListener('pagehide', () => {
      void setBadge(0).catch(() => {});
    });
  }

  /** Re-read the policy, then repaint. */
  private async refreshBadgeMode(): Promise<void> {
    try {
      const settings = await storage.getUISettings();
      this.badgeMode = normalizeRunningBadge(settings.runningBadge);
    } catch {
      // An unreadable settings blob leaves the previous mode in place.
    }
    this.syncBadge();
  }

  /**
   * Push the current count to the worker when it changed.
   *
   * Called after every slot publish, which is where every transition that can
   * change the answer lands (turn start/settle, visibility, attach/detach).
   */
  private syncBadge(force = false): void {
    const count = countBadgedTurns(
      this.badgeMode,
      [...this.bindings.values()].map((binding) => binding.slot.snapshot),
    );
    if (!force && count === this.badgeCount) return;
    this.badgeCount = count;
    this.note(`badge ${count} (mode=${this.badgeMode})`);
    void setBadge(count).catch((error) => {
      console.warn('[Lumo] Failed to update the badge count:', error);
    });
  }

  /**
   * Release every listener and timer.
   *
   * The offscreen document never calls this (it lives as long as the browser),
   * but the class is instantiable: tests create several, and a host that kept
   * listening after its test would fire timers and badge updates into the next
   * one.
   */
  dispose(): void {
    chrome.runtime.onConnect.removeListener(this.handleConnect);
    this.unsubscribeStorage?.();
    this.unsubscribeStorage = null;
    for (const binding of this.bindings.values()) {
      if (binding.timer) clearTimeout(binding.timer);
      if (binding.disconnectTimer) clearTimeout(binding.disconnectTimer);
      binding.slot.dispose();
    }
    this.bindings.clear();
    this.portKeys.clear();
    this.started = false;
  }

  /** Snapshot of one slot, for diagnostics and tests. */
  snapshotFor(key: string): SlotSnapshot | null {
    return this.bindings.get(key)?.slot.snapshot ?? null;
  }

  /** The last actions the host took, oldest first. */
  debugLog(): string[] {
    return [...this.trace];
  }

  /** The last tool calls this host brokered, oldest first. */
  debugBrokerTrace(): string[] {
    return brokeredInvocationTrace();
  }

  private note(line: string): void {
    this.trace.push(`${new Date().toISOString()} ${line}`);
    if (this.trace.length > 80) this.trace.shift();
  }

  /** Every bound slot, for diagnostics and tests. */
  debugState(): Array<{
    key: string;
    attached: boolean;
    windowId: number | null;
    panelId: number;
    closeBehavior: 'continue' | 'stop';
    snapshot: SlotSnapshot;
  }> {
    return [...this.bindings.entries()].map(([key, binding]) => ({
      key,
      attached: Boolean(binding.port),
      windowId: binding.windowId,
      panelId: binding.panelId,
      closeBehavior: binding.closeBehavior,
      snapshot: binding.slot.snapshot,
    }));
  }

  // -------------------------------------------------------------------------
  // Ports
  // -------------------------------------------------------------------------

  private readonly handleConnect = (port: chrome.runtime.Port): void => {
    if (port.name !== TURN_HOST_PORT) return;
    this.acceptPort(port);
  };

  private acceptPort(port: chrome.runtime.Port): void {
    this.nextPortSeq += 1;
    this.portSeq.set(port, this.nextPortSeq);

    port.onMessage.addListener((message: unknown) => {
      const envelope = message as HostCommandEnvelope | undefined;
      if (!envelope || envelope.type !== 'command') return;
      void this.handleCommand(port, envelope);
    });

    port.onDisconnect.addListener(() => {
      // Reading the pending error keeps Chrome from logging an unchecked runtime
      // error in the offscreen document; a panel going away is expected here.
      consumePortError();
      const binding = this.bindingForPort(port);
      this.portKeys.delete(port);
      if (!binding) return;
      binding.port = null;
      // Visibility changes now, the destructive decision waits: whatever this
      // disconnect turns out to mean, the panel is off screen from this moment,
      // and a turn that settles inside the grace window below would otherwise be
      // judged still-watched and skip its `away` notification. A StrictMode
      // remount re-attaches and sets this back to true.
      binding.slot.setPanelVisible(false);
      // React StrictMode (and a quick reload) unmounts and remounts in the same
      // tick; only a disconnect that stays disconnected is a closed panel.
      binding.disconnectTimer = setTimeout(() => {
        binding.disconnectTimer = null;
        if (binding.port) return;
        this.releaseSlot(binding, binding.closeBehavior === 'stop');
      }, DISCONNECT_GRACE_MS);
    });
  }

  private bindingForPort(port: chrome.runtime.Port): Binding | null {
    const key = this.portKeys.get(port);
    return key ? this.bindings.get(key) ?? null : null;
  }

  private async handleCommand(
    port: chrome.runtime.Port,
    envelope: HostCommandEnvelope,
  ): Promise<void> {
    const command = envelope.command;
    this.note(
      `recv ${command.type}` +
        ('conversationId' in command ? ` cid=${String(command.conversationId)}` : '') +
        ('panelId' in command ? ` panel=${command.panelId} win=${String(command.windowId)}` : ''),
    );
    try {
      const value =
        command.type === 'attach'
          ? this.attach(port, command)
          : await this.runCommand(port, command);
      if (envelope.requestId && expectsReply(command)) {
        this.post(port, { type: 'reply', requestId: envelope.requestId, ok: true, value });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (envelope.requestId) {
        this.post(port, { type: 'reply', requestId: envelope.requestId, ok: false, error: message });
      } else {
        console.error(`[Lumo] Turn host command "${command.type}" failed:`, error);
      }
    }
  }

  /**
   * Bind a panel to its slot, creating the slot on first sight.
   *
   * The key is `window:panel` once the window id is known. A panel can attach
   * before `chrome.windows.getCurrent()` resolves, so that first attach keys by
   * a per-port id and the later attach migrates the binding — no turn is ever
   * created under a key the panel cannot find again.
   */
  private attach(
    port: chrome.runtime.Port,
    command: Extract<HostCommand, { type: 'attach' }>,
  ): SlotSnapshot {
    const desiredKey =
      command.windowId != null ? `w${command.windowId}:p${command.panelId}` : `port${this.portSeq.get(port) ?? 0}`;

    // This port's existing binding, if any, plus any binding already at the key
    // (which means the same slot re-attached on a new document).
    const currentKey = this.portKeys.get(port);
    const current = currentKey ? this.bindings.get(currentKey) ?? null : null;
    const existing = this.bindings.get(desiredKey) ?? null;

    const binding: Binding = existing ?? current ?? this.createBinding(desiredKey, command);

    // Migrate to the desired key and drop the stale one.
    for (const [key, value] of [...this.bindings]) {
      if (value === binding && key !== desiredKey) this.bindings.delete(key);
    }
    this.bindings.set(desiredKey, binding);

    if (binding.disconnectTimer) {
      clearTimeout(binding.disconnectTimer);
      binding.disconnectTimer = null;
    }
    // The previous port for this slot (if any) is no longer the view.
    if (binding.port && binding.port !== port) {
      this.portKeys.delete(binding.port);
    }
    binding.port = port;
    binding.windowId = command.windowId;
    binding.panelId = command.panelId;
    binding.closeBehavior = command.closeBehavior;
    this.portKeys.set(port, desiredKey);

    binding.slot.setPanelVisible(command.panelVisible);

    // Ask the slot to show the conversation the panel restored. Selecting the id
    // it is already on keeps a live turn intact — that is what makes re-opening a
    // panel attach instead of restart.
    if (command.conversationId !== binding.slot.currentConversationId) {
      const dropped = binding.slot.abandon();
      if (dropped.length > 0) {
        console.info('[Lumo] Dropped queued messages after a conversation change:', dropped.length);
      }
      binding.slot.select(command.conversationId, null);
      if (command.conversationId) {
        void this.store.load(command.conversationId).then((conversation) => {
          if (conversation) binding.slot.adoptConversation(conversation);
        });
      }
    }

    this.note(`bound ${desiredKey} cid=${String(binding.slot.currentConversationId)}`);
    // Reset the coalescing clock for this view and hand it the current state.
    this.sendSnapshot(binding, true);
    return binding.slot.snapshot;
  }

  private createBinding(
    key: string,
    command: Extract<HostCommand, { type: 'attach' }>,
  ): Binding {
    const binding: Binding = {
      key,
      slot: null as unknown as TurnSlot,
      windowId: command.windowId,
      panelId: command.panelId,
      closeBehavior: command.closeBehavior,
      port: null,
      timer: null,
      pending: null,
      disconnectTimer: null,
    };
    binding.slot = new TurnSlot(this.slotPorts(binding));
    this.bindings.set(key, binding);
    return binding;
  }

  private async runCommand(port: chrome.runtime.Port, command: HostCommand): Promise<unknown> {
    const binding = this.bindingForPort(port);
    if (!binding) {
      // Some commands are safe to lose: `visibility` can arrive while a panel is
      // re-attaching, and `detach`/`release` can race the close that already
      // removed the slot. Anything else before `attach` is a protocol error.
      if (
        command.type === 'visibility' ||
        command.type === 'detach' ||
        command.type === 'release'
      ) {
        return null;
      }
      throw new Error(`Cannot run "${command.type}" before attach`);
    }
    const slot = binding.slot;

    switch (command.type) {
      case 'visibility':
        slot.setPanelVisible(command.visible);
        return null;
      case 'detach':
        this.portKeys.delete(port);
        binding.port = null;
        this.releaseSlot(binding, command.interrupt);
        return null;
      case 'select':
        if (command.conversationId !== slot.currentConversationId) {
          const dropped = slot.abandon();
          if (dropped.length > 0) {
            console.info('[Lumo] Dropped queued messages after a conversation change:', dropped.length);
          }
        }
        slot.select(command.conversationId, null);
        return null;
      case 'send':
        await slot.send({
          content: command.content,
          busySend: command.busySend,
          provider: command.provider,
          model: command.model,
          selectedProviderId: command.selectedProviderId,
          selectedModelId: command.selectedModelId,
        });
        return null;
      case 'stop':
        return slot.stop();
      case 'abandon':
        return slot.abandon();
      case 'release': {
        // Stop the turn, then drop the slot entirely: slot ids are reused by the
        // layout, and a surviving binding would hand the next panel on this id a
        // running turn it never started.
        const dropped = slot.abandon();
        slot.dispose();
        this.bindings.delete(binding.key);
        if (this.portKeys.get(port) === binding.key) this.portKeys.delete(port);
        if (binding.timer) {
          clearTimeout(binding.timer);
          binding.timer = null;
        }
        if (binding.disconnectTimer) {
          clearTimeout(binding.disconnectTimer);
          binding.disconnectTimer = null;
        }
        this.note(`release ${binding.key}`);
        this.syncBadge();
        return dropped;
      }
      case 'retry':
        slot.retry({ provider: command.provider, model: command.model });
        return null;
      case 'compact':
        slot.compact({ provider: command.provider, model: command.model });
        return null;
      case 'enqueue':
        slot.enqueue(command.content);
        return null;
      case 'dequeue':
        return slot.dequeue(command.id);
      case 'regenerate':
        slot.regenerate(command.messageId, {
          provider: command.provider,
          model: command.model,
        });
        return null;
      case 'forget':
        // Every slot, not just the caller's: another panel may still be running a
        // turn for the conversation that was just deleted.
        for (const other of this.bindings.values()) {
          other.slot.forget(command.conversationId);
        }
        this.syncBadge();
        return null;
      case 'forgetAll':
        for (const other of this.bindings.values()) {
          other.slot.abandon();
          other.slot.select(null);
        }
        this.syncBadge();
        return null;
      case 'attach':
      default:
        return null;
    }
  }

  /**
   * The panel went away. `interrupt` persists the partial reply and stops; the
   * other mode leaves the turn running with nobody attached.
   */
  private releaseSlot(binding: Binding, interrupt: boolean): void {
    binding.slot.setPanelVisible(false);
    if (!interrupt) return;
    const dropped = binding.slot.stop();
    if (dropped.length > 0) {
      console.info('[Lumo] Discarded queued messages when the panel stopped the turn:', dropped.length);
    }
  }

  // -------------------------------------------------------------------------
  // Slot wiring
  // -------------------------------------------------------------------------

  private slotPorts(binding: Binding): SlotPorts {
    return {
      publish: (snapshot) => {
        binding.pending = snapshot;
        this.syncBadge();
        if (!binding.port) return;
        if (binding.timer) return;
        binding.timer = setTimeout(() => this.flush(binding), SNAPSHOT_INTERVAL_MS);
      },
      notice: (notice: CompactionNotice) => {
        this.post(binding.port, { type: 'notice', notice });
      },
      conversationSaved: (conversationId) => {
        this.flush(binding);
        this.post(binding.port, { type: 'conversation-saved', conversationId });
      },
      conversation: (conversationId) => {
        this.post(binding.port, { type: 'conversation', conversationId });
      },
      save: (conversation, options) => this.save(binding, conversation, options),
      saveDraft: (conversation) => this.store.saveDraft(conversation),
      open: (conversation) => this.open(binding, conversation),
      load: (conversationId) => this.store.load(conversationId),
      isPanelVisible: () => binding.slot.panelVisible,
    };
  }

  private sendSnapshot(binding: Binding, force = false): void {
    binding.pending = binding.slot.snapshot;
    if (force) this.flush(binding);
  }

  /** Send the newest coalesced snapshot, if any, and stop the timer. */
  private flush(binding: Binding): void {
    if (binding.timer) {
      clearTimeout(binding.timer);
      binding.timer = null;
    }
    const snapshot = binding.pending;
    binding.pending = null;
    if (!snapshot || !binding.port) return;
    this.post(binding.port, { type: 'snapshot', snapshot });
  }

  private post(port: chrome.runtime.Port | null, event: HostEvent): void {
    if (!port) return;
    try {
      port.postMessage(event);
    } catch {
      // The panel went away between the check and the send.
    }
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  /**
   * Write a settled (or folded) conversation.
   *
   * `create` mirrors the old panel hook: a turn must not resurrect a
   * conversation the user deleted mid-stream, so insertion is opt-in.
   */
  /**
   * Write through and tell the view.
   *
   * The write may be the outgoing user message, a compacted history, a
   * regenerated transcript, or the settled turn. In every case the panel's copy
   * is now stale, and a sent message must appear immediately rather than at the
   * end of the turn — which is exactly the event posted here.
   */
  private async save(
    binding: Binding,
    conversation: Conversation,
    options?: { create?: boolean },
  ): Promise<void> {
    const stored = await this.store.save(conversation, options);
    if (stored) {
      this.post(binding.port, { type: 'conversation-saved', conversationId: stored.id });
    }
  }

  /**
   * Adopt the conversation as the slot's open one and persist the window-scoped
   * pointer, so a panel that is opened later (or reloaded) restores it.
   */
  private async open(binding: Binding, conversation: Conversation): Promise<void> {
    binding.slot.adoptConversation(conversation);
    await this.store.remember(binding.windowId, binding.panelId, conversation.id);
  }
}

let host: TurnHost | null = null;

/** Start the singleton host (offscreen document entrypoint). */
export function startTurnHost(): TurnHost {
  host ??= new TurnHost();
  host.start();
  // Diagnostics: the offscreen document has no UI, so the only way to inspect
  // its state (from the E2E harness, or a user's devtools) is an explicit handle.
  // It exposes snapshots and counters, never credentials.
  (globalThis as { __lumoTurnHost?: TurnHost }).__lumoTurnHost = host;
  return host;
}
