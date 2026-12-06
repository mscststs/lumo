/**
 * The bridge from a guest command's `mcp`/`node` call to the window that owns it.
 *
 * The VM host has no tool registry of its own: the side panel (or whoever started
 * the execution) froze the tool *surface* into the exec request, and only the
 * owner can execute against it — its registry holds page-scoped servers, the
 * panel's conversation id, the credentials. So resolution is local and
 * synchronous, and only `invoke` crosses the port.
 *
 * The reply comes back as a `tool-result` client message; {@link resolveToolResult}
 * is where `host.ts` hands it over.
 */

import type { NormalizedToolResult, ToolGateway, ToolSummary } from '@/lib/tools/gateway';
import { pickServer, pickTool } from '@/lib/tools/resolve';
import type { ToolCallMessage, ToolRequest, ToolResultMessage, ToolSurface } from './protocol';

let callSeq = 0;

const pending = new Map<
  string,
  { resolve: (value: NormalizedToolResult) => void; reject: (error: Error) => void }
>();

/**
 * Publish a tool call to the owning panel and wait for its result.
 *
 * One settlement path, so an abort cannot leave the entry behind and a late
 * result for it cannot resolve a call twice.
 */
export function callOwner(
  port: chrome.runtime.Port,
  execId: string,
  request: ToolRequest,
  signal?: AbortSignal,
): Promise<NormalizedToolResult> {
  return new Promise((resolve, reject) => {
    const callId = `${execId}:${++callSeq}`;
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      pending.delete(callId);
      signal?.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = (): void => finish(() => reject(new Error('aborted')));

    pending.set(callId, {
      resolve: (value) => finish(() => resolve(value)),
      reject: (error) => finish(() => reject(error)),
    });
    signal?.addEventListener('abort', onAbort, { once: true });

    const message: ToolCallMessage = { type: 'tool-call', execId, callId, request };
    try {
      port.postMessage(message);
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error(String(error))));
    }
  });
}

/** Settle one published call with the owner's answer. */
export function resolveToolResult(result: ToolResultMessage): void {
  const waiter = pending.get(result.callId);
  if (!waiter) return;
  pending.delete(result.callId);
  if (result.ok && result.value) waiter.resolve(result.value);
  else waiter.reject(new Error(result.error ?? 'tool call failed'));
}

/**
 * A gateway over the surface the client froze at exec start.
 *
 * Resolution is local (and synchronous, as the command layer expects); only
 * `invoke` crosses the port, which is exactly the split the just-bash
 * `McpToolGateway` uses.
 */
export class SurfaceGateway implements ToolGateway {
  constructor(
    private readonly surface: ToolSurface,
    private readonly invokeRemote: (
      request: ToolRequest,
      signal?: AbortSignal,
    ) => Promise<NormalizedToolResult>,
  ) {}

  listServers() {
    return this.surface.servers;
  }

  listTools(serverId: string): ToolSummary[] {
    return this.surface.tools[serverId] ?? [];
  }

  resolveServer(query: string) {
    return pickServer(this.surface.servers, query, () =>
      this.surface.servers.map((server) => server.id).join(', '),
    );
  }

  resolveTool(serverId: string, query: string): ToolSummary {
    return pickTool(this.listTools(serverId), serverId, query);
  }

  invoke(
    serverId: string,
    toolName: string,
    params: unknown,
    options?: { conversationId?: string; signal?: AbortSignal },
  ): Promise<NormalizedToolResult> {
    return this.invokeRemote({ op: 'invoke', serverId, toolName, params }, options?.signal);
  }
}
