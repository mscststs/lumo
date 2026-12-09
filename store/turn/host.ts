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
import { bindingKey, sameScope, scopeKey, type PanelScope } from '@/lib/platform/panel-scope';
import {
  DISCONNECT_GRACE_MS,
  TURN_HOST_PORT,
  expectsReply,
  type HostCommand,
  type HostCommandEnvelope,
  type HostEvent,
  type RunningTurnInfo,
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
 * How many parked conversations are kept at once.
 *
 * A parked slot is a conversation the user left while it was still working, and a
 * long session can accumulate them. Settled ones hold no work — their transcript
 * is durable and reopening loads it — so they are what gets dropped when the list
 * grows. A slot that is *still running* is never collected: that would cancel work
 * the user did not cancel.
 */
const MAX_PARKED_SLOTS = 6;

/**
 * How long a detached, idle slot is kept before it is dropped.
 *
 * A tab-scoped slot outlives the tab: its conversation is durable and its pointer
 * is in session storage, but the in-memory `TurnSlot` (a transcript copy plus its
 * queue) has no owner once the tab is gone. Long enough that "I switched away for
 * a while" still comes back to the live turn, short enough that a long browsing
 * session of dozens of tabs does not accumulate them. A running slot is never
 * collected, so this cannot cancel work.
 */
const IDLE_SLOT_TTL_MS = 30 * 60 * 1000;

interface Binding {
  key: string;
  slot: TurnSlot;
  scope: PanelScope | null;
  panelId: number;
  closeBehavior: 'continue' | 'stop';
  port: chrome.runtime.Port | null;
  timer: ReturnType<typeof setTimeout> | null;
  pending: SlotSnapshot | null;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /**
   * No panel owns this slot any more: it was parked when the user moved to
   * another conversation, or retired out of the way of an adopted one.
   *
   * A parked slot keeps running (that is the point) but it no longer owns its
   * scope's conversation pointer — writing that would drag the panel back to the
   * conversation the user just left.
   */
  parked: boolean;
  /**
   * Parked *and* out of the way of an adopted slot: no key can reach it, so it is
   * only alive to finish its turn. A state, not a key suffix — `debugBackground`
   * used to count `key.includes('#orphan')`.
   */
  orphaned: boolean;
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
  /** Signature of the last published running list, to skip unchanged sends. */
  private runningSignature = '';
  /** Names orphaned slots so they stay unique (and un-attachable). */
  private orphanSeq = 0;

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
    // One collection feeds both the toolbar badge and every panel's list, which is
    // the only way the two can be guaranteed to agree on how much work is in
    // flight (see `countBadgedTurns`).
    const running = this.collectRunning();

    const count = countBadgedTurns(this.badgeMode, running);
    if (force || count !== this.badgeCount) {
      this.badgeCount = count;
      this.note(`badge ${count} (mode=${this.badgeMode})`);
      void setBadge(count).catch((error) => {
        console.warn('[Lumo] Failed to update the badge count:', error);
      });
    }
    this.publishRunning(running, force);
  }

  /** Every running turn, oldest first. The single source for badge and lists. */
  private collectRunning(): RunningTurnInfo[] {
    const running: RunningTurnInfo[] = [];
    for (const binding of this.bindings.values()) {
      const snapshot = binding.slot.snapshot;
      const conversationId = snapshot.conversationId;
      if (!conversationId || !this.isBusy(binding.slot)) continue;
      if (!binding.scope) continue;
      running.push({
        conversationId,
        scope: binding.scope,
        panelId: binding.panelId,
        startedAt: snapshot.turn?.timestamp ?? Date.now(),
        // Both halves matter: a side panel in a background window keeps its port
        // and reports itself hidden.
        visible: Boolean(binding.port) && binding.slot.panelVisible,
        parked: binding.parked,
      });
    }
    running.sort((a, b) => a.startedAt - b.startedAt);
    return running;
  }

  /**
   * Every running turn, to every attached panel.
   *
   * A tab-scoped panel shows one tab's slot and nothing else, so this is the only
   * way it can know that another tab — possibly a closed one — is still working.
   * Compared against the last published list so a token burst does not re-send an
   * unchanged list to every port.
   */
  private publishRunning(collected: RunningTurnInfo[], force = false): void {
    const key = collected
      .map(
        (turn) =>
          `${turn.conversationId}:${turn.scope.windowId}.${turn.scope.tabId ?? 'w'}:${turn.panelId}:${turn.visible}:${turn.parked}`,
      )
      .join('|');
    if (!force && key === this.runningSignature) return;
    this.runningSignature = key;

    for (const binding of this.bindings.values()) {
      this.post(binding.port, { type: 'host-state', running: collected });
    }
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
      this.cancelIdleSweep(binding);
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

  /**
   * Bounded summary of the background machinery.
   *
   * The only way to debug "the dot never went away" from a machine without
   * devtools on the offscreen document, so the counts are cheap and always live.
   */
  debugBackground(): { parked: number; orphaned: number; idleSweeps: number; running: number } {
    let parked = 0;
    let orphaned = 0;
    let idleSweeps = 0;
    let running = 0;
    for (const binding of this.bindings.values()) {
      if (binding.parked) parked += 1;
      if (binding.orphaned) orphaned += 1;
      if (binding.idleTimer) idleSweeps += 1;
      if (this.isBusy(binding.slot)) running += 1;
    }
    return { parked, orphaned, idleSweeps, running };
  }

  /** Every bound slot, for diagnostics and tests. */
  debugState(): Array<{
    key: string;
    attached: boolean;
    scope: PanelScope | null;
    panelId: number;
    closeBehavior: 'continue' | 'stop';
    snapshot: SlotSnapshot;
  }> {
    return [...this.bindings.entries()].map(([key, binding]) => ({
      key,
      attached: Boolean(binding.port),
      scope: binding.scope,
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
        // Nobody is showing this slot any more: if it is not working, nothing is
        // keeping it alive.
        this.scheduleIdleSweep(binding);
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
        ('panelId' in command
          ? ` panel=${command.panelId} scope=${command.scope ? scopeKey(command.scope) : 'unresolved'}`
          : ''),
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
   * The key is `scope:panel` once the scope is known. A panel can attach before
   * its document resolved the scope, so that first attach keys by a per-port id
   * and the later attach migrates the binding — no turn is ever created under a
   * key the panel cannot find again.
   *
   * A tab-scoped key is a distinct slot on purpose: two tabs showing "panel 0"
   * are two turns, and a snapshot from one must never reach the other.
   */
  private attach(
    port: chrome.runtime.Port,
    command: Extract<HostCommand, { type: 'attach' }>,
  ): SlotSnapshot {
    const desiredKey = command.scope
      ? bindingKey(command.scope, command.panelId)
      : `port${this.portSeq.get(port) ?? 0}`;

    const bound = this.bindView(port, desiredKey, command);
    const binding = this.activateConversation(bound, command, desiredKey);

    this.note(`bound ${desiredKey} cid=${String(binding.slot.currentConversationId)}`);
    // Reset the coalescing clock for this view and hand it the current state.
    this.sendSnapshot(binding, true);
    // A fresh view has never seen the running list; publish it even if unchanged.
    this.syncBadge(true);
    return binding.slot.snapshot;
  }

  /**
   * Decide which slot this port is the view of, and wire the port to it.
   *
   * Three candidates, in order of authority: a detached slot that already owns
   * the conversation being restored (adopt it), the binding already at this key
   * (the same slot re-attached on a new document), or this port's previous
   * binding (the key moved, e.g. the scope resolved late). Anything else creates a
   * slot.
   */
  private bindView(
    port: chrome.runtime.Port,
    desiredKey: string,
    command: Extract<HostCommand, { type: 'attach' }>,
  ): Binding {
    const binding = this.selectBinding(port, desiredKey, command);

    // Migrate to the desired key and drop the stale one.
    for (const [key, value] of [...this.bindings]) {
      if (value === binding && key !== desiredKey) this.bindings.delete(key);
    }
    this.bindings.set(desiredKey, binding);

    this.bindPort(port, binding, desiredKey, command);
    return binding;
  }

  /** Choose (and, on adoption, retire around) the slot this view lands on. */
  private selectBinding(
    port: chrome.runtime.Port,
    desiredKey: string,
    command: Extract<HostCommand, { type: 'attach' }>,
  ): Binding {
    const currentKey = this.portKeys.get(port);
    const current = currentKey ? this.bindings.get(currentKey) ?? null : null;
    const existing = this.bindings.get(desiredKey) ?? null;
    const adopted = this.adoptable(command);

    if (!adopted) return existing ?? current ?? this.createBinding(desiredKey, command);

    // Whatever was bound here is being replaced by a live turn.
    if (existing) this.retire(existing);
    if (current && current !== existing && current !== adopted) this.retire(current);
    this.releaseAdoptedPointer(adopted, command, desiredKey);
    return adopted;
  }

  /** Point the port at this binding: identity, timers, visibility. */
  private bindPort(
    port: chrome.runtime.Port,
    binding: Binding,
    desiredKey: string,
    command: Extract<HostCommand, { type: 'attach' }>,
  ): void {
    if (binding.disconnectTimer) {
      clearTimeout(binding.disconnectTimer);
      binding.disconnectTimer = null;
    }
    this.cancelIdleSweep(binding);
    // The previous port for this slot (if any) is no longer the view.
    if (binding.port && binding.port !== port) {
      this.portKeys.delete(binding.port);
    }
    binding.port = port;
    binding.scope = command.scope;
    binding.panelId = command.panelId;
    binding.closeBehavior = command.closeBehavior;
    // The slot has a view again, so it is neither parked nor orphaned. Adoption
    // re-uses the parked slot's binding, and leaving the flag set would report a
    // turn the user is watching as background work.
    binding.parked = false;
    binding.orphaned = false;
    this.portKeys.set(port, desiredKey);
    binding.slot.setPanelVisible(command.panelVisible);
  }

  /**
   * Make the slot show the conversation the panel restored.
   *
   * Selecting the id the slot is already on keeps a live turn intact — that is
   * what makes re-opening a panel attach instead of restart. Selecting a
   * different one parks whatever was running there, so the reply keeps streaming
   * in the background (see `parkConversation`).
   */
  private activateConversation(
    binding: Binding,
    command: Extract<HostCommand, { type: 'attach' }>,
    desiredKey: string,
  ): Binding {
    if (command.conversationId === binding.slot.currentConversationId) return binding;

    const target = this.isBusy(binding.slot)
      ? this.parkConversation(binding, command.panelVisible)
      : binding;
    target.slot.select(command.conversationId, null);
    if (command.conversationId) {
      void this.store.load(command.conversationId).then((conversation) => {
        if (conversation) target.slot.adoptConversation(conversation);
      });
    }
    // `parkConversation` may have re-keyed this view onto a fresh binding.
    if (target.key !== desiredKey) this.bindings.set(desiredKey, target);
    return target;
  }

  /**
   * The old scope's pointer must stop claiming an adopted conversation.
   *
   * A parked slot stopped owning its scope's pointer the moment the user switched
   * chats there: that pointer now names the conversation they moved to, and
   * clearing it would blank the panel they left behind. A parked slot from *this*
   * scope and panel keeps its identity too — the user just wrote that pointer by
   * opening the conversation.
   */
  private releaseAdoptedPointer(
    adopted: Binding,
    command: Extract<HostCommand, { type: 'attach' }>,
    desiredKey: string,
  ): void {
    const previousScope = adopted.scope;
    const previousPanel = adopted.panelId;
    const sameIdentity =
      previousPanel === command.panelId &&
      (previousScope === null
        ? command.scope === null
        : command.scope !== null && sameScope(previousScope, command.scope));
    // A parked slot has already lost the pointer: clearing it would blank the
    // panel it was parked from.
    if (!sameIdentity && !adopted.parked) {
      void this.store.forgetPointer(previousScope, previousPanel);
    }
    this.note(
      `adopted ${previousScope ? scopeKey(previousScope) : 'unresolved'}:p${previousPanel} -> ${desiredKey}`,
    );
  }

  /**
   * A detached slot that already owns the conversation this panel is restoring.
   *
   * Four situations produce one, and all mean "do not start a second turn over the
   * same record":
   *
   * - the `panelScope` setting switched between window and tab (`copyScopeState`
   *   carried the conversation pointer over, and the turn is still running under
   *   the scope it was started in);
   * - the user picked up a turn that kept running after its tab was closed;
   * - the user came back to a conversation this panel had parked;
   * - the same conversation is opened from another window's panel.
   *
   * Constraints, each of which rules out a case that must *not* adopt:
   * - different key, so a slot never adopts itself;
   * - no live port, so a conversation the user can see is never taken away;
   * - exactly one candidate, because two matches would make the choice arbitrary.
   *   Same window wins over another window, and the same panel id wins inside
   *   that, so the ordinary case (a conversation parked by *this* panel) is never
   *   ambiguous.
   *
   * The same window used to be a hard requirement. It cannot be any more: a
   * parked conversation can be opened from another window's panel, and leaving it
   * as a second owner of the same record would mean two slots writing one
   * transcript.
   */
  private adoptable(
    command: Extract<HostCommand, { type: 'attach' }>,
  ): Binding | null {
    const scope = command.scope;
    const conversationId = command.conversationId;
    if (!scope || !conversationId) return null;

    const candidates = [...this.bindings.entries()].filter(([key, binding]) => {
      if (key === bindingKey(scope, command.panelId)) return false;
      if (binding.port) return false;
      return binding.slot.currentConversationId === conversationId;
    });
    if (candidates.length === 0) return null;

    const sameWindow = candidates.filter(
      ([, binding]) => binding.scope?.windowId === scope.windowId,
    );
    const pool = sameWindow.length > 0 ? sameWindow : candidates;
    if (pool.length === 1) return pool[0]![1];

    const sameSlot = pool.filter(([, binding]) => binding.panelId === command.panelId);
    return sameSlot.length === 1 ? sameSlot[0]![1] : null;
  }

  private createBinding(
    key: string,
    command: Extract<HostCommand, { type: 'attach' }>,
  ): Binding {
    return this.newBinding(key, command.scope, command.panelId, command.closeBehavior);
  }

  /**
   * A binding with its own `TurnSlot`.
   *
   * The slot's ports close over the binding object, which is why a change of
   * conversation for one panel creates a *new* binding at the same key instead of
   * swapping the slot inside the old one (see `parkConversation`).
   */
  private newBinding(
    key: string,
    scope: PanelScope | null,
    panelId: number,
    closeBehavior: 'continue' | 'stop',
    startSeq = 0,
  ): Binding {
    const binding: Binding = {
      key,
      slot: null as unknown as TurnSlot,
      scope,
      panelId,
      closeBehavior,
      port: null,
      timer: null,
      pending: null,
      disconnectTimer: null,
      idleTimer: null,
      parked: false,
      orphaned: false,
    };
    binding.slot = new TurnSlot(this.slotPorts(binding), startSeq);
    this.bindings.set(key, binding);
    return binding;
  }

  /** Whether this slot has work in flight that must not be interrupted. */
  private isBusy(slot: TurnSlot): boolean {
    const snapshot = slot.snapshot;
    return snapshot.isStreaming || snapshot.isCompacting;
  }

  /**
   * Hand the panel a different conversation while its reply keeps running.
   *
   * A running reply belongs to its conversation, not to the panel: switching to
   * another chat parks it (badge, completion notification and the history list's
   * running dot keep tracking it) instead of aborting it. Coming back adopts the
   * parked slot — see {@link adoptable} — so the user lands mid-stream.
   *
   * The parked slot keeps its `Binding` object because its slot ports close over
   * it, so the panel's key moves to a fresh binding rather than the slot moving
   * to another one.
   */
  private parkConversation(binding: Binding, visible: boolean): Binding {
    if (!this.isBusy(binding.slot)) {
      // Nothing in flight: the slot is simply reused, as it always was. The
      // abandon is silent because the caller selects the new conversation right
      // after this — a "no conversation" event in between would make the panel
      // drop back to a blank chat and then fight its way out again.
      const dropped = binding.slot.releaseConversation();
      if (dropped.length > 0) {
        console.info('[Lumo] Dropped queued messages after a conversation change:', dropped.length);
      }
      return binding;
    }

    const key = binding.key;
    const port = binding.port;
    const conversationId = binding.slot.currentConversationId;
    // The fresh slot is a *different* slot, so its `slotId` already tells the
    // client not to compare sequences. Continuing the numbering anyway keeps the
    // log readable and makes the order obvious when two slots are in play.
    const startSeq = binding.slot.snapshot.seq + 1;
    const { scope, panelId, closeBehavior } = binding;

    // The running slot keeps this binding, now un-attachable and invisible.
    binding.port = null;
    if (port && this.portKeys.get(port) === key) this.portKeys.delete(port);
    binding.slot.setPanelVisible(false);
    this.bindings.delete(key);
    this.orphanSeq += 1;
    binding.key = `${key}#orphan${this.orphanSeq}`;
    binding.parked = true;
    binding.orphaned = false;
    this.bindings.set(binding.key, binding);
    this.scheduleIdleSweep(binding);
    this.note(`parked ${key} cid=${String(conversationId)} -> ${binding.key}`);

    // The panel's key gets a fresh slot for the conversation it is opening.
    const fresh = this.newBinding(key, scope, panelId, closeBehavior, startSeq);
    if (port) {
      fresh.port = port;
      this.portKeys.set(port, key);
    }
    // The new view inherits the visibility the panel reported, not a guess: a
    // panel in a background window is mounted and hidden at the same time.
    fresh.slot.setPanelVisible(visible);
    this.reclaimSettledParked();
    this.syncBadge();
    return fresh;
  }

  /** Bound the parked set by dropping the ones with nothing left to do. */
  private reclaimSettledParked(): void {
    const parked = [...this.bindings.values()].filter((binding) => binding.parked);
    let over = parked.length - MAX_PARKED_SLOTS;
    if (over <= 0) return;
    for (const binding of parked) {
      if (over <= 0) return;
      if (this.isBusy(binding.slot)) continue;
      this.dropSlot(binding);
      over -= 1;
    }
  }

  /** Forget a slot: no timers, no port, no memory. The conversation stays on disk. */
  private dropSlot(binding: Binding): void {
    this.bindings.delete(binding.key);
    this.cancelIdleSweep(binding);
    if (binding.timer) {
      clearTimeout(binding.timer);
      binding.timer = null;
    }
    if (binding.disconnectTimer) {
      clearTimeout(binding.disconnectTimer);
      binding.disconnectTimer = null;
    }
    binding.slot.dispose();
    this.note(`dropped ${binding.key}`);
  }

  /**
   * Drop a slot that nobody is showing and nothing is running.
   *
   * Rescheduled while the slot is still working, so a long background turn is
   * never collected mid-flight; a slot that is re-attached cancels the sweep.
   * The conversation is already durable, and its pointer lives in session
   * storage, so dropping the in-memory copy loses nothing the user can see.
   */
  private scheduleIdleSweep(binding: Binding): void {
    if (binding.idleTimer) return;
    binding.idleTimer = setTimeout(() => {
      binding.idleTimer = null;
      if (binding.port || !this.bindings.has(binding.key)) return;
      if (this.isBusy(binding.slot)) {
        this.scheduleIdleSweep(binding);
        return;
      }
      this.dropSlot(binding);
      this.syncBadge();
    }, IDLE_SLOT_TTL_MS);
  }

  private cancelIdleSweep(binding: Binding): void {
    if (!binding.idleTimer) return;
    clearTimeout(binding.idleTimer);
    binding.idleTimer = null;
  }

  /**
   * Drop a binding because its slot is being replaced by an adopted one.
   *
   * An idle slot is disposed outright. A slot that is still working is *not*
   * stopped — the user did not cancel it — it is moved to a key nothing can
   * attach to, where it keeps publishing (so the badge and the running list stay
   * honest) until it settles and the idle sweep collects it.
   */
  private retire(binding: Binding): void {
    if (binding.port) {
      if (this.portKeys.get(binding.port) === binding.key) this.portKeys.delete(binding.port);
      binding.port = null;
    }
    if (binding.timer) {
      clearTimeout(binding.timer);
      binding.timer = null;
    }
    if (binding.disconnectTimer) {
      clearTimeout(binding.disconnectTimer);
      binding.disconnectTimer = null;
    }
    this.cancelIdleSweep(binding);

    if (!this.isBusy(binding.slot)) {
      this.dropSlot(binding);
      return;
    }

    this.bindings.delete(binding.key);
    this.orphanSeq += 1;
    binding.key = `${binding.key}#orphan${this.orphanSeq}`;
    binding.parked = true;
    binding.orphaned = true;
    this.bindings.set(binding.key, binding);
    this.note(`orphaned ${binding.key} (still working)`);
    // Nothing can attach to an orphan, so it must collect itself once it settles.
    this.scheduleIdleSweep(binding);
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
        // A panel coming back is the one moment a stale list is worth repairing:
        // `host-state` is event-driven, and a dropped message would otherwise hide
        // a background turn until the next publish.
        if (command.visible) this.syncBadge(true);
        return null;
      case 'detach':
        this.portKeys.delete(port);
        binding.port = null;
        this.releaseSlot(binding, command.interrupt);
        // The slot is now unattached. If it is not working, nothing is keeping it
        // alive: schedule the sweep that drops it (a running slot is skipped).
        this.scheduleIdleSweep(binding);
        return null;
      case 'select': {
        // An explicit selection (history, new chat) follows the same rule as an
        // attach: leaving a running conversation parks it instead of aborting it.
        let target = binding;
        if (command.conversationId !== target.slot.currentConversationId) {
          target = this.parkConversation(target, target.slot.panelVisible);
        }
        target.slot.select(command.conversationId, null);
        // `select` is a no-op when the slot is already on that conversation — and
        // after parking it always is, because the fresh slot starts blank. The
        // view still has to be told, or it keeps rendering the conversation the
        // user just left.
        this.sendSnapshot(target, true);
        return null;
      }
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
      case 'release': {
        // Stop the turn, then drop the slot entirely: slot ids are reused by the
        // layout, and a surviving binding would hand the next panel on this id a
        // running turn it never started.
        const dropped = slot.abandon();
        this.dropSlot(binding);
        if (this.portKeys.get(port) === binding.key) this.portKeys.delete(port);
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
        // And every scope's pointer, so no panel keeps restoring a record that no
        // longer exists.
        void this.store.forgetPointersFor(command.conversationId);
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
      notificationTarget: () =>
        binding.scope
          ? { windowId: binding.scope.windowId, tabId: binding.scope.tabId }
          : null,
      // Tab-scoped panels make their tab the default target for page tools: a
      // turn started on tab A must not act on tab B because the user switched.
      targetTabId: () => binding.scope?.tabId ?? undefined,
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
    // The slot adopts the record; the *pointer* is not written here. It has one
    // writer — the panel, which is the only context that knows what the user is
    // looking at — and a second writer caused real bugs (a parked slot's background
    // compaction wrote its conversation back into the panel's key and dragged the
    // view to the chat the user had left). See `scopeConversationKey`'s doc.
    binding.slot.adoptConversation(conversation);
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
