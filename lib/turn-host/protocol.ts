/**
 * Wire protocol between the side panel and the turn host.
 *
 * The panel is a view over one `TurnSlot` living in the offscreen host: it sends
 * commands and renders the last {@link SlotSnapshot} it received. Snapshots are
 * self-contained (they carry every field the transcript needs, not a delta), so
 * a panel that attaches mid-turn — or re-attaches after being closed — converges
 * on the first message instead of having to replay a history of actions.
 *
 * `seq` is what makes that safe: snapshots can be coalesced on the way out and
 * arrive out of order around event messages, so the client drops anything older
 * than what it already has.
 *
 * Plain data only. Every field crosses a structured clone.
 */

import type { AssistantTurn } from '@/lib/conversation/turn';
import type { LiveUsage } from '@/lib/ai/context-usage';
import type { StepMetrics } from '@/lib/ai/step-metrics';
import type { ChatErrorInfo } from '@/lib/ai/provider-error';
import type { BusySendBehavior } from '@/lib/settings/busy-send';
import type { ClosePanelBehavior } from '@/lib/settings/close-panel';
import type { PanelScope } from '@/lib/platform/panel-scope';
import type {
  ChatMessage,
  ChatMessagePart,
  CompactionNotice,
  ModelConfig,
  ProviderConfig,
  QueuedUserInput,
} from '@/types';

/**
 * How long the host waits before it treats a disconnect as a closed panel.
 *
 * Lives here because it is a contract between the two ends, not a detail of one:
 * the client's fallback for "the detach reply never arrived" has to outlast it, or
 * a slow reply would be read as a closed panel and apply `closePanelBehavior` to a
 * turn the user only navigated away from.
 */
export const DISCONNECT_GRACE_MS = 300;

/** Port name the panel connects with. Mirrors `lumo:vm` for the Linux shell. */
export const TURN_HOST_PORT = 'lumo:turn';

/** Everything the transcript needs about one turn slot, in one message. */
export interface SlotSnapshot {
  /**
   * Identity of the slot that produced this snapshot.
   *
   * `seq` orders snapshots *within one instance*, but a panel's view can be re-keyed
   * onto another `TurnSlot` (a conversation is parked, then adopted back; a tab's
   * slot is retired in favour of another). Every instance counts from its own base,
   * so a client that only compared `seq` would drop the new instance's snapshots as
   * "older" and keep rendering the previous conversation — including its appended
   * rows. The id is what lets the client tell "next frame of the same instance" from
   * "a different instance, so the sequence resets".
   */
  instanceId: string;
  /** Monotonic within `instanceId`. A client applies only a newer one of the same instance. */
  seq: number;
  /** The conversation this slot shows. `null` means a blank chat. */
  conversationId: string | null;
  isStreaming: boolean;
  isCompacting: boolean;
  isRetrying: boolean;
  retryAttempt: number;
  /** Identity of the in-flight assistant turn, once allocated. */
  turn: AssistantTurn | null;
  parts: ChatMessagePart[];
  liveUsage: LiveUsage | null;
  liveMetrics: StepMetrics | null;
  error: ChatErrorInfo | null;
  /**
   * Messages composed while the turn streamed. They live in the host, not the
   * composer: a panel can close between composing one and the loop taking it.
   */
  queued: QueuedUserInput[];
  /**
   * Transcript rows the slot has appended that the panel's stored copy may not
   * contain yet.
   *
   * Three producers, one meaning: the outgoing user message (published with the
   * turn start, so a sent message is a row at once), the segment a steering
   * boundary closed, and the message that boundary delivered. Writing is durable
   * but reading it back is asynchronous, so the view applies these rows directly
   * instead of waiting for (and briefly showing) the stale checkpoint it still
   * holds. Keyed by message id, so applying them twice changes nothing. Cleared
   * when the slot starts leaving the conversation, and shrunk to the surviving
   * prefix when the user deletes a message.
   */
  appended: ChatMessage[];
}

/** Model selection a turn (or a retry) runs with. */
export interface TurnModelSelection {
  provider: ProviderConfig;
  model: ModelConfig;
  selectedProviderId: string;
  selectedModelId: string;
}

export type HostCommand =
  /**
   * Bind this port to its slot.
   *
   * `scope` is the panel's identity: a window (`tabId: null`) or, when the panel
   * follows the active tab, one tab. A tab-scoped slot is a *different* slot —
   * the host must never hand a tab's running turn to another tab's panel.
   *
   * `scope` can be `null` for a client that attached before the document
   * resolved its window; that binding is keyed by the port until a scoped attach
   * migrates it (see `TurnHost.attach`).
   */
  | {
      type: 'attach';
      scope: PanelScope | null;
      slot: number;
      conversationId: string | null;
      closeBehavior: ClosePanelBehavior;
      panelVisible: boolean;
    }
  /**
   * Leave this slot without necessarily stopping it.
   *
   * Answerable on purpose: the client posts it and only disconnects once the reply
   * lands, so "detach then disconnect" cannot arrive in the wrong order. A
   * disconnect the host sees first is indistinguishable from a closed panel, and
   * the panel would then be judged by `closePanelBehavior`.
   */
  | { type: 'detach'; interrupt: boolean }
  | { type: 'visibility'; visible: boolean }
  | { type: 'select'; conversationId: string | null }
  | ({ type: 'send'; content: QueuedUserInput; busySend: BusySendBehavior } & TurnModelSelection)
  | { type: 'stop' }
  /**
   * The column was closed for good: give up this slot id, keep the turn.
   *
   * Slot ids are reused by the layout, so a closed column's key must not stay
   * bound — the next panel to land on that id would otherwise inherit a turn it
   * never started. The turn itself is *not* cancelled: it is parked, so the
   * running list, the badge and the completion notification still track it and
   * opening the conversation again adopts it back mid-stream. That is the same
   * rule `+` follows, which is why both paths share this one parking machinery.
   */
  | { type: 'park' }
  | ({ type: 'retry' } & Pick<TurnModelSelection, 'provider' | 'model'>)
  | ({ type: 'compact' } & Pick<TurnModelSelection, 'provider' | 'model'>)
  | { type: 'enqueue'; content: QueuedUserInput }
  | { type: 'dequeue'; id: string }
  | ({ type: 'regenerate'; messageId: string } & Pick<TurnModelSelection, 'provider' | 'model'>)
  /**
   * Remove one message and everything after it.
   *
   * A transcript edit belongs to the slot, not the panel: the slot is the single
   * writer for a held conversation, and only it can drop the `appended` rows that
   * would otherwise resurrect a deleted message when the view merges the record.
   */
  | { type: 'deleteMessage'; messageId: string }
  | { type: 'forget'; conversationId: string }
  /** Every conversation is gone (clear all): blank every slot. */
  | { type: 'forgetAll' };

/**
 * One turn the host is running, reported to every attached panel.
 *
 * A tab-scoped panel only ever shows its own tab's slot, so without this list a
 * turn that kept running after its tab was closed would be invisible: no badge
 * on the panel, no way to click back into it. `scope` is what the panel needs to
 * decide between "go to that tab" and "take the conversation over here".
 */
export interface RunningTurnInfo {
  conversationId: string;
  scope: PanelScope;
  slot: number;
  /** When the current turn started, so the list can be ordered by age. */
  startedAt: number;
  /**
   * Whether the user can see this reply right now (`attached && on screen`).
   *
   * One field, because two answers used to disagree: the badge counted "no panel
   * attached" while the completion notification asked the slot for
   * `panelVisible`. A panel in a background window is attached and hidden at the
   * same time — visible is the fact both policies need. The two halves are
   * reported separately by {@link attached} rather than folded away, because
   * "go to that tab" turns on the first half, not on the second.
   */
  visible: boolean;
  /**
   * Whether a panel view is still bound to this slot — i.e. the scope's panel
   * document still exists.
   *
   * The half of `visible` that survives the user not looking: a tab-owned panel
   * that Chrome hid because another tab came forward keeps its port (`visible:
   * false, attached: true`), so activating that tab puts the reply back on screen.
   * A panel the user *closed* is a different thing that looks identical on
   * `visible` alone: the document is gone, and in `tab + isolated` mode Chrome
   * also clears that tab's panel entry (`lib/platform/panel-ownership.ts`), so
   * activating the tab shows nothing at all — the reply is only reachable by
   * adopting the slot into another panel.
   *
   * Same boundary as {@link HeldConversation}: that list only ever describes
   * attached slots, because a detached one is not writing anything.
   */
  attached: boolean;
  /**
   * The slot was parked: its panel moved to another conversation, and this reply
   * kept running in the background.
   *
   * This is what tells a reader whether going to the owning tab would show this
   * reply rather than the chat the user switched to there; a parked slot is
   * detached as well (its binding moved out of reach), so it fails both halves of
   * that test. A detached-but-unparked slot still owns its scope's conversation
   * pointer, which is what adoption restores.
   */
  parked: boolean;
}

/**
 * A conversation a panel is currently holding — the single writer for it.
 *
 * Reported so a panel can send the user to wherever a conversation is already open
 * instead of opening it a second time: two slots checkpointing one record overwrite
 * each other's messages wholesale (`saveConversation` replaces the record). Unlike
 * {@link RunningTurnInfo} this includes idle conversations, and it is only about
 * *attached* slots, because a detached one is not writing anything.
 */
export interface HeldConversation {
  conversationId: string;
  scope: PanelScope;
  slot: number;
}

export type HostEvent =
  | { type: 'snapshot'; snapshot: SlotSnapshot }
  | { type: 'notice'; notice: CompactionNotice }
  /**
   * A conversation record was written and the panel may be showing it.
   *
   * Emitted for every *record* write the view depends on — the outgoing user
   * message, a compaction, and the settled turn — not only at the end of a turn.
   * Rows that are appended mid-turn reach the view through `appended` instead,
   * without waiting for this read-back.
   */
  | { type: 'conversation-saved'; conversationId: string | null }
  /**
   * The slot adopted a different conversation (a send created one, or the user
   * picked another). The panel follows it by loading that record.
   */
  | { type: 'conversation'; conversationId: string | null }
  /**
   * Every turn the host is running, across all scopes in this extension.
   *
   * Sent to every attached panel whenever the set changes. Panels use it to mark
   * background work in the conversation list, and the one that owns a slot
   * ignores its own entry (it already renders it).
   */
  | { type: 'host-state'; running: RunningTurnInfo[]; held: HeldConversation[] }
  /**
   * Another panel took the conversation this one was holding.
   *
   * Only reachable in a race — both panels opening it before either saw the other —
   * because the ordinary path sends the user to the panel that already has it. The
   * loser must stop showing it: its slot has moved, so it is a view of nothing.
   */
  | { type: 'conversation-taken'; conversationId: string }
  | { type: 'reply'; requestId: string; ok: boolean; value?: unknown; error?: string };

/** Commands whose result the caller awaits. */
type HostRequestCommand = Extract<
  HostCommand,
  { type: 'stop' | 'dequeue' | 'park' | 'detach' }
>;

/** Whether a command expects a `reply`. */
export function expectsReply(command: HostCommand): command is HostRequestCommand {
  return (
    command.type === 'stop' ||
    command.type === 'dequeue' ||
    command.type === 'park' ||
    command.type === 'detach'
  );
}

/** Envelope the panel sends: a command, optionally awaiting a reply. */
export interface HostCommandEnvelope {
  type: 'command';
  requestId?: string;
  command: HostCommand;
}
