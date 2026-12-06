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
import type {
  ChatMessage,
  ChatMessagePart,
  CompactionNotice,
  ModelConfig,
  ProviderConfig,
  QueuedUserInput,
} from '@/types';

/** Port name the panel connects with. Mirrors `lumo:vm` for the Linux shell. */
export const TURN_HOST_PORT = 'lumo:turn';

/** Everything the transcript needs about one turn slot, in one message. */
export interface SlotSnapshot {
  /** Monotonic. A client only applies a snapshot newer than the one it holds. */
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
   * when the slot starts leaving the conversation.
   */
  appended: ChatMessage[];
  /** Whether the panel showing this slot is on screen (as last reported). */
  panelVisible: boolean;
}

/** Model selection a turn (or a retry) runs with. */
export interface TurnModelSelection {
  provider: ProviderConfig;
  model: ModelConfig;
  selectedProviderId: string;
  selectedModelId: string;
}

export type HostCommand =
  | {
      type: 'attach';
      windowId: number | null;
      panelId: number;
      conversationId: string | null;
      closeBehavior: ClosePanelBehavior;
      panelVisible: boolean;
    }
  | { type: 'detach'; interrupt: boolean }
  | { type: 'visibility'; visible: boolean }
  | { type: 'select'; conversationId: string | null }
  | ({ type: 'send'; content: QueuedUserInput; busySend: BusySendBehavior } & TurnModelSelection)
  | { type: 'stop' }
  | { type: 'abandon' }
  /**
   * Close the panel for good: stop its turn and drop the slot from the host.
   *
   * Distinct from `abandon`, which only empties the slot because the panel is
   * staying (a switch or a new chat). Slot ids are reused by the layout, so a
   * released slot must not leave a running turn behind for the next panel that
   * lands on that id.
   */
  | { type: 'release' }
  | ({ type: 'retry' } & Pick<TurnModelSelection, 'provider' | 'model'>)
  | ({ type: 'compact' } & Pick<TurnModelSelection, 'provider' | 'model'>)
  | { type: 'enqueue'; content: QueuedUserInput }
  | { type: 'dequeue'; id: string }
  | ({ type: 'regenerate'; messageId: string } & Pick<TurnModelSelection, 'provider' | 'model'>)
  | { type: 'forget'; conversationId: string }
  /** Every conversation is gone (clear all): blank every slot. */
  | { type: 'forgetAll' };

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
  | { type: 'reply'; requestId: string; ok: boolean; value?: unknown; error?: string };

/** Commands whose result the caller awaits. */
export type HostRequestCommand = Extract<
  HostCommand,
  { type: 'stop' | 'abandon' | 'dequeue' | 'release' }
>;

/** Whether a command expects a `reply`. */
export function expectsReply(command: HostCommand): command is HostRequestCommand {
  return (
    command.type === 'stop' ||
    command.type === 'abandon' ||
    command.type === 'dequeue' ||
    command.type === 'release'
  );
}

/** Envelope the panel sends: a command, optionally awaiting a reply. */
export interface HostCommandEnvelope {
  type: 'command';
  requestId?: string;
  command: HostCommand;
}
