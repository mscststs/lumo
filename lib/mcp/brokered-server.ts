/**
 * A built-in MCP server the offscreen host can *describe* but not execute.
 *
 * The host needs the exact same tool surface the side panel used to have — names,
 * descriptions, JSON schemas, model-visible output mapping — so prompts, stored
 * tool calls and the capability index behave identically. What it cannot do is
 * run them: tabs, scripting, debugger, cookies, downloads, history, bookmarks
 * and tab groups do not exist in an offscreen document.
 *
 * So the worker's registry is the single source of truth: it serializes its
 * declarations (`tools:catalog`) and executes on request (`tools:invoke`). This
 * class is the host's local mirror of one such server. It never duplicates a
 * tool implementation, which is what keeps the two contexts from drifting — the
 * only thing that differs is where `execute` physically runs.
 *
 * Registration is additive and idempotent: a catalog refresh may add a WebMCP
 * page server, drop one whose page navigated away, or flip a status. Tools that
 * disappear are simply not advertised any more; history conversion still finds
 * their declarations through the registry's descriptor catalogue while the
 * server is registered.
 */

import { jsonSchema, tool } from 'ai';
import type { IMcpServer, McpServerInfo, McpServerStatus, McpToolDefinition, AnyTool, McpToolExecutionContext } from '@/lib/mcp/types';
import type { BrokeredServer } from '@/lib/platform/runtime-bridge';
import { invokeBrokeredTool } from '@/lib/turn-host/bridge';

let invocationSeq = 0;

export class BrokeredMcpServer implements IMcpServer {
  constructor(private entry: BrokeredServer) {}

  getInfo(): McpServerInfo {
    return this.entry.info;
  }

  /**
   * Nothing to connect: the worker already holds the connection.
   *
   * Kept as a resolved promise so the registry's `connectAll` pass treats this
   * server exactly like any other.
   */
  async connect(): Promise<void> {
    // The host cannot reconnect the worker's servers on its own; a catalog
    // refresh is the way that happens, and it is driven by `tools:changed`.
  }

  async disconnect(): Promise<void> {
    // Same reasoning: the worker owns the lifecycle.
  }

  getStatus(): McpServerStatus {
    return this.entry.status;
  }

  /**
   * Failures are reported by the worker, which owns the connection; the host
   * only ever knows the status it was last told.
   */
  getError(): string | undefined {
    return undefined;
  }

  /**
   * Resolve a tool by either of its names.
   *
   * `mcp call` addresses tools by the CLI name from `getTools()` — the short one
   * for a WebMCP page (`video_info`) — while this server's AI surface keys them by
   * the globally unique flat name (`webmcp_tab123_video_info`). Without this
   * bridge `McpRegistry.getTool` found nothing and the shell reported
   * "has no local executor" for every page-scoped tool, even though the catalog
   * and the schemas were perfectly readable.
   */
  getTool(toolName: string, context?: McpToolExecutionContext): AnyTool | undefined {
    const tools = this.getAITools(context);
    if (tools[toolName]) return tools[toolName];
    const entry = this.entry.tools.find((definition) => definition.name === toolName);
    if (!entry) return undefined;
    return tools[entry.aiName ?? entry.name];
  }

  getTools(): McpToolDefinition[] {
    return this.entry.tools.map((definition) => ({
      name: definition.name,
      description: definition.description,
      // Carried through from the worker's own declaration: the host runs the
      // turn, so `mcp describe` here must answer exactly as it does there.
      ...(definition.returns ? { returns: definition.returns } : {}),
      inputSchema: definition.inputSchema,
    }));
  }

  getAITools(context?: McpToolExecutionContext): Record<string, AnyTool> {
    const tools: Record<string, AnyTool> = {};
    for (const definition of this.entry.tools) {
      const aiName = definition.aiName ?? definition.name;
      const serverId = this.entry.info.id;
      const toolName = definition.name;
      tools[aiName] = tool({
        description: definition.description,
        inputSchema: jsonSchema(definition.inputSchema as Parameters<typeof jsonSchema>[0]),
        execute: async (params: unknown, options: { abortSignal?: AbortSignal }) => {
          invocationSeq += 1;
          return invokeBrokeredTool({
            id: `${serverId}:${toolName}:${Date.now()}:${invocationSeq}`,
            serverId,
            toolName,
            params,
            ...(context?.conversationId || context?.tabId !== undefined
              ? {
                  context: {
                    ...(context.conversationId ? { conversationId: context.conversationId } : {}),
                    ...(context.tabId !== undefined ? { tabId: context.tabId } : {}),
                  },
                }
              : {}),
            ...(options?.abortSignal ? { signal: options.abortSignal } : {}),
          });
        },
      });
    }
    return tools;
  }

  /** Adopt a newer catalog entry (status/tools changed). */
  update(entry: BrokeredServer): void {
    this.entry = entry;
  }
}

/** Every brokered server this context has registered, by id. */
const registered = new Map<string, BrokeredMcpServer>();

interface BrokeredRegistry {
  register(server: IMcpServer): void;
  unregister(id: string): void;
  notifyChange(): void;
  getServer(id: string): IMcpServer | undefined;
}

/**
 * Mirror the worker's catalog into a registry.
 *
 * Servers missing from the catalog are unregistered: a WebMCP page that
 * navigated away must stop advertising tools, and a built-in the user disabled
 * in settings must disappear from the prompt on the next turn.
 */
export function applyBrokeredCatalog(registry: BrokeredRegistry, catalog: BrokeredServer[]): void {
  const seen = new Set<string>();
  for (const entry of catalog) {
    seen.add(entry.info.id);
    const existing = registered.get(entry.info.id);
    if (existing) {
      existing.update(entry);
      continue;
    }
    const server = new BrokeredMcpServer(entry);
    registered.set(entry.info.id, server);
    registry.register(server);
  }

  for (const id of [...registered.keys()]) {
    if (seen.has(id)) continue;
    registered.delete(id);
    registry.unregister(id);
  }

  registry.notifyChange();
}
