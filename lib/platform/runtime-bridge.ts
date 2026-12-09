/**
 * The wire between the offscreen turn host and the service worker.
 *
 * The host runs the assistant turn but cannot touch `chrome.*` beyond
 * `runtime`: offscreen documents only receive a minimal API surface. Everything
 * privileged — settings, the built-in MCP tools, `identity`, `notifications` —
 * is executed by the service worker on the host's behalf.
 *
 * ## Why `sendMessage` and not a Port
 *
 * The service worker is terminated after ~30s of inactivity and re-created on
 * the next event. A long-lived Port would break on every one of those cycles
 * (and would have to be re-established mid-turn); `runtime.sendMessage` wakes
 * the worker on demand and is stateless from the caller's point of view. Tool
 * calls are short, so the worker's "one handler at most ~5 minutes" limit is
 * never in play — the *turn* lives in the offscreen document, which has no such
 * limit.
 *
 * ## Shape
 *
 * Requests are tagged with {@link BRIDGE_MARKER} so this protocol can never be
 * confused with the page (`lumo:page:*`), WebMCP (`webmcp:*`) or event-bus
 * traffic. The worker answers with `{ ok: true, value }` or `{ ok: false, error }`.
 */

import type { McpServerInfo, McpServerStatus, McpToolDefinition } from '@/lib/mcp/types';
import type { TurnNotificationMode } from '@/lib/settings/turn-notification';
import type { TurnNotificationTarget } from '@/lib/shared/turn-notification-id';
import type { StorageAreaName, StorageChange } from '@/lib/platform/runtime-storage';

/** Envelope key. Deliberately disjoint from every other message bus. */
export const BRIDGE_MARKER = 'lumoBridge';

/**
 * How long one brokered tool call may run before it is abandoned.
 *
 * A tool is arbitrary work — a page tool driving a UI, a CDP round trip on a page
 * that navigated away, a debugger command to a target that is gone. None of those
 * waits is bounded by the tool itself, and an unbounded wait is indistinguishable
 * from a deadlock: the shell command that called it never finishes, and because
 * `sh` runs under a per-conversation lock, every later script in that
 * conversation queues behind it.
 *
 * This is the backstop, not the tool's own budget: WebMCP page tools may declare
 * up to 10 minutes and are honoured on top of it (see `webmcp-timeout.ts`).
 */
export const BROKERED_TOOL_TIMEOUT_MS = 120_000;

/** Extra time the host allows the worker before giving up on the reply. */
export const BROKERED_TOOL_GRACE_MS = 20_000;

/** A tool call's own declared budget, when its arguments carry one. */
export function declaredToolBudgetMs(params: unknown): number | undefined {
  if (!params || typeof params !== 'object') return undefined;
  const record = params as Record<string, unknown>;
  for (const field of ['timeoutMs', 'timeout'] as const) {
    const raw = record[field];
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  }
  return undefined;
}

/** One tool of a brokered server, in both of its naming spaces. */
interface BrokeredTool extends McpToolDefinition {
  /**
   * The name the model sees, when it differs from the CLI name.
   *
   * WebMCP page tools are the case: the CLI resolves a page-scoped short name
   * (`video_info`) while the model was always given the globally unique one
   * (`webmcp_tab123_video_info`). Stored tool calls depend on the latter.
   */
  aiName?: string;
}

/** A tool surface entry as serialized by the worker. */
export interface BrokeredServer {
  info: McpServerInfo;
  status: McpServerStatus;
  tools: BrokeredTool[];
}

/** Context that travels with one tool invocation. */
export interface ToolInvokeContext {
  conversationId?: string;
  /**
   * The tab this conversation is about, when the panel is tab-scoped.
   *
   * It is the *default* target for page-level tools: without it a turn keeps
   * acting on whatever tab happens to be active, which after a tab switch is a
   * different page than the one the user was talking about. Absent (window
   * scope), tools resolve the active tab exactly as before.
   */
  tabId?: number;
}

export type BridgeResponse<T> = { ok: true; value: T } | { ok: false; error: string };

export type BridgeRequest =
  | {
      [BRIDGE_MARKER]: 'storage:get';
      area: StorageAreaName;
      keys?: string | string[] | null;
    }
  | {
      [BRIDGE_MARKER]: 'storage:set';
      area: StorageAreaName;
      values: Record<string, unknown>;
    }
  | {
      [BRIDGE_MARKER]: 'storage:remove';
      area: StorageAreaName;
      keys: string | string[];
    }
  | { [BRIDGE_MARKER]: 'tools:catalog' }
  | {
      [BRIDGE_MARKER]: 'tools:invoke';
      /** Invocation id, echoed by `tools:cancel`. */
      id: string;
      serverId: string;
      toolName: string;
      params: unknown;
      context?: ToolInvokeContext;
    }
  | { [BRIDGE_MARKER]: 'tools:cancel'; id: string }
  | {
      [BRIDGE_MARKER]: 'identity:web-auth-flow';
      url: string;
      interactive: boolean;
    }
  | {
      /**
       * Toolbar badge count.
       *
       * The host owns the count (it owns the turns) but cannot paint it: an
       * offscreen document has no `chrome.action`. `0` clears it.
       */
      [BRIDGE_MARKER]: 'badge:set';
      count: number;
    }
  | {
      [BRIDGE_MARKER]: 'notify:turn-complete';
      mode: TurnNotificationMode;
      options: {
        title?: string;
        failed?: boolean;
        elapsedMs?: number;
        /** Window/tab of the finished reply, encoded into the notification id. */
        target?: TurnNotificationTarget;
      };
    };

/**
 * Worker → every trusted context: something the host caches went stale.
 *
 * `storage:changed` mirrors `chrome.storage.onChanged`, which the offscreen
 * document never receives; `tools:changed` tells the host its brokered tool
 * catalog is out of date (a WebMCP page registered tools, a server reconnected).
 */
export type BridgeBroadcast =
  | {
      [BRIDGE_MARKER]: 'storage:changed';
      area: StorageAreaName;
      changes: Record<string, StorageChange>;
    }
  | { [BRIDGE_MARKER]: 'tools:changed' };

/** Narrow an arbitrary runtime message to a bridge request. */
export function asBridgeRequest(message: unknown): BridgeRequest | null {
  if (!message || typeof message !== 'object') return null;
  const marker = (message as Record<string, unknown>)[BRIDGE_MARKER];
  return typeof marker === 'string' ? (message as BridgeRequest) : null;
}
