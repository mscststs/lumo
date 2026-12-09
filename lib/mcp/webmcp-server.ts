/**
 * WebMCP page-scoped MCP servers.
 *
 * A WebMCP surface belongs to one tab/document, not to the browser as a whole.
 * Modelling every page as its own MCP server is what keeps `mcp list`, the
 * capability index and the runtime context honest: a tool is always attributable
 * to a page, a URL and a tab id, and two pages may expose the same tool name
 * without colliding in the flat AI tool namespace.
 *
 * Two names per tool, deliberately:
 *
 * - `getTools()` returns the page's short name (`video_info`). This is what
 *   `mcp tools`, `mcp call webmcp:tab123.video_info` and the prompt use.
 * - `getAITools()` returns the globally unique flat name
 *   (`webmcp_tab123_video_info`). Flat tool mode and stored tool calls depend on
 *   that name, so it must stay stable across this refactor.
 *
 * `getTool()` bridges the two for `McpRegistry.getTool`; the conversion catalogue
 * registers the flat names as aliases so replayed history still resolves.
 */

import { jsonSchema } from 'ai';
import type {
  AnyTool,
  IMcpServer,
  McpServerInfo,
  McpServerStatus,
  McpToolDefinition,
  McpToolExecutionContext,
  WebMcpTabState,
} from './types';
import type { WebMcpExecuteToolMessage } from './webmcp-messages';
import { mcpRegistry } from './registry';
import { WEBMCP_SESSION_KEY } from './webmcp-messages';
import { onStorageChange, storageGet } from '@/lib/platform/runtime-storage';
import {
  WEBMCP_TIMEOUT_FIELD,
  resolveWebMcpTimeoutMs,
} from './webmcp-timeout';

/** Stable server id for one page. Must not contain `.` (`mcp call` splits there). */
export function webMcpServerId(tabId: number): string {
  return `webmcp:tab${tabId}`;
}

/** Flat, globally unique AI tool name. Kept for history and flat tool mode. */
export function webMcpFlatToolName(tabId: number, toolName: string): string {
  return `webmcp_tab${tabId}_${toolName}`;
}

/** A single-line, length-bounded page title for prompts and CLI rows. */
function oneLine(value: string, max = 80): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Native `getTools()` returns schemas as JSON strings; the polyfill as objects. */
function normalizeSchema(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : { type: 'object', properties: {} };
    } catch {
      return { type: 'object', properties: {} };
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { type: 'object', properties: {} };
}

/**
 * Add our budget field to a page tool's schema.
 *
 * Only used when the page declares no `timeout` / `timeoutMs` of its own: the
 * value is consumed by the bridge and stripped from the forwarded arguments, so
 * the page tool never receives a parameter its schema does not define.
 */
function withTimeoutField(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const properties =
    (schema.properties as Record<string, unknown> | undefined) ?? {};
  return {
    ...schema,
    type: schema.type ?? 'object',
    properties: {
      ...properties,
      [WEBMCP_TIMEOUT_FIELD]: {
        type: 'number',
        description:
          'Execution budget in milliseconds (default 25000, max 600000). ' +
          'Give a long-running tool more time; this argument is not passed to the page tool.',
      },
    },
  };
}

/** Whether the page tool already declares a budget of its own. */
function declaresTimeout(schema: Record<string, unknown>): boolean {
  const properties =
    (schema.properties as Record<string, unknown> | undefined) ?? {};
  return WEBMCP_TIMEOUT_FIELD in properties || 'timeout' in properties;
}

/** The registry surface the manager needs; a fake keeps lifecycle tests local. */
export interface WebMcpServerRegistry {
  register(server: IMcpServer): void;
  unregister(id: string): void;
  notifyChange(): void;
}

/** Read the authoritative per-tab tool state from session storage. */
async function readWebMcpTabStates(): Promise<WebMcpTabState[]> {
  try {
    const result = await storageGet('session', WEBMCP_SESSION_KEY);
    const states = result[WEBMCP_SESSION_KEY];
    return Array.isArray(states) ? (states as WebMcpTabState[]) : [];
  } catch {
    return [];
  }
}

/**
 * One MCP server backed by one page's WebMCP tools.
 */
export class WebMcpPageServer implements IMcpServer {
  private status: McpServerStatus = 'connected';

  constructor(private state: WebMcpTabState) {}

  /** Replace the page snapshot; the manager notifies the registry. */
  update(state: WebMcpTabState): void {
    this.state = state;
  }

  getInfo(): McpServerInfo {
    const title = oneLine(this.state.title);
    const url = this.state.url;
    return {
      id: webMcpServerId(this.state.tabId),
      name: 'WebMCP',
      description:
        `WebMCP tools for tab ${this.state.tabId}` +
        (title ? ` — ${title}` : '') +
        (url ? ` — ${url}` : ''),
      transport: 'webmcp',
      builtin: true,
      enabled: true,
      icon: 'Globe2',
      page: {
        tabId: this.state.tabId,
        url,
        title: this.state.title,
      },
    };
  }

  async connect(): Promise<void> {
    this.status = 'connected';
  }

  async disconnect(): Promise<void> {
    this.status = 'disconnected';
  }

  getStatus(): McpServerStatus {
    return this.status;
  }

  /** Short names: `mcp call webmcp:tab123.video_info`. */
  getTools(): McpToolDefinition[] {
    return this.state.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: normalizeSchema(tool.inputSchema),
    }));
  }

  /**
   * Whether the turn asking for tools is about this tab.
   *
   * The catalog is built from every tab's page tools (`webmcp:tab{id}`), which is
   * right for a window-scoped panel: the model may mention any page. A tab-scoped
   * panel is a different promise — its conversation is bound to one tab, so offering
   * another tab's page tools invites acting on a page the user is not talking about.
   * `context.tabId` is that binding; absent means "any tab".
   */
  private servesContext(context?: McpToolExecutionContext): boolean {
    return context?.tabId === undefined || context.tabId === this.state.tabId;
  }

  /** Globally unique names: `webmcp_tab123_video_info`. */
  getAITools(context?: McpToolExecutionContext): Record<string, AnyTool> {
    if (!this.servesContext(context)) return {};
    const aiTools: Record<string, AnyTool> = {};
    const pageTitle = oneLine(this.state.title);
    const pageLabel = pageTitle ? `"${pageTitle}"` : `tab ${this.state.tabId}`;
    const pageUrl = this.state.url ? ` (${this.state.url})` : '';

    for (const tool of this.state.tools) {
      const toolId = webMcpFlatToolName(this.state.tabId, tool.name);
      const pageSchema = normalizeSchema(tool.inputSchema);
      const pageDeclaresTimeout = declaresTimeout(pageSchema);
      const inputSchemaObj = pageDeclaresTimeout
        ? pageSchema
        : withTimeoutField(pageSchema);

      aiTools[toolId] = {
        description:
          `WebMCP page tool for ${pageLabel}${pageUrl}. ` +
          `Prefer this over \`page_read\` / \`page_evaluate\` when it fits. ` +
          tool.description,
        inputSchema: jsonSchema(inputSchemaObj),
        execute: async (args: Record<string, unknown>) =>
          this.executeTool(tool.name, args, {
            stripTimeout: !pageDeclaresTimeout,
          }),
      };
    }

    return aiTools;
  }

  /** Resolve either the short CLI name or the flat AI tool name. */
  getTool(toolName: string, context?: McpToolExecutionContext): AnyTool | undefined {
    const flatName = toolName.startsWith('webmcp_tab')
      ? toolName
      : webMcpFlatToolName(this.state.tabId, toolName);
    return this.getAITools(context)[flatName];
  }

  getError(): string | undefined {
    return undefined;
  }

  private async executeTool(
    toolName: string,
    args: Record<string, unknown>,
    { stripTimeout }: { stripTimeout: boolean },
  ): Promise<unknown> {
    const tabId = this.state.tabId;
    const executionId = `exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const timeoutMs = resolveWebMcpTimeoutMs(args);
    // Our injected field is not part of the page tool's schema; forwarding it
    // would either fail validation or arrive as an unknown extra argument.
    const forwarded =
      stripTimeout && args && typeof args === 'object'
        ? Object.fromEntries(
            Object.entries(args).filter(
              ([key]) => key !== WEBMCP_TIMEOUT_FIELD,
            ),
          )
        : args;

    try {
      // The request shape is a protocol type, not an inline literal: the content
      // bridge destructures it by name, and a field renamed on one side only used
      // to fail as "parameter 2 is not of type 'object'".
      const request: WebMcpExecuteToolMessage = {
        type: 'webmcp:execute-tool',
        executionId,
        toolName,
        // Structured clone, deliberately not `JSON.stringify`: the native page
        // API takes an object, and a string in transport is exactly what made
        // `executeTool` fail with "parameter 2 is not of type 'object'".
        args: forwarded,
        timeoutMs,
      };
      const response = await chrome.tabs.sendMessage(tabId, request);

      if (response && response.success) {
        const raw = response.result;
        if (!raw) return { success: true };

        // The page returns a JSON-stringified CallToolResult. Parse and return
        // as-is — the registry's wrapToolExecute passes a valid CallToolResult
        // through unchanged.
        try {
          return JSON.parse(raw);
        } catch {
          return raw;
        }
      }

      return { error: response?.error || 'Unknown error' };
    } catch (err) {
      return {
        error: `Failed to communicate with tab ${tabId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }
}

/**
 * Keep one {@link WebMcpPageServer} registered per tab that reports tools.
 *
 * Session storage is the single source of truth. The manager only translates
 * that state into registry entries, so a page cannot get stuck as "connected":
 * when its state disappears (navigation, close, tools unregistered) the server
 * is unregistered with it.
 */
export class WebMcpServerManager {
  private readonly servers = new Map<number, WebMcpPageServer>();
  private started = false;
  /** Invalidates a session-storage read that a newer change superseded. */
  private sequence = 0;
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly registry: WebMcpServerRegistry = mcpRegistry) {}

  /** Start syncing. Safe to call repeatedly; the first call wins. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    this.unsubscribe ??= onStorageChange((area, changes) => {
      if (area !== 'session') return;
      if (!(WEBMCP_SESSION_KEY in changes)) return;
      this.sequence += 1;
      this.apply(changes[WEBMCP_SESSION_KEY]?.newValue as WebMcpTabState[] | undefined);
    });

    await this.refresh();
  }

  /** Stop syncing and remove every page server this manager registered. */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.sequence += 1;

    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }

    for (const server of this.servers.values()) {
      this.registry.unregister(server.getInfo().id);
    }
    this.servers.clear();
    this.registry.notifyChange();
  }

  /** Re-read session storage; used at startup and by tests. */
  async refresh(): Promise<void> {
    const seq = ++this.sequence;
    const states = await readWebMcpTabStates();
    if (!this.started || seq !== this.sequence) return;
    this.apply(states);
  }

  private apply(states: WebMcpTabState[] | undefined): void {
    if (!this.started) return;

    const next = new Map<number, WebMcpTabState>();
    for (const state of states ?? []) {
      // A tab with zero tools is not a usable server; it becomes one as soon
      // as the page reports a tool, and disappears again if the list empties.
      if (state?.tools?.length) next.set(state.tabId, state);
    }

    let changed = false;
    for (const [tabId, server] of this.servers) {
      if (next.has(tabId)) continue;
      this.registry.unregister(server.getInfo().id);
      this.servers.delete(tabId);
      changed = true;
    }

    for (const state of next.values()) {
      const existing = this.servers.get(state.tabId);
      if (existing) {
        existing.update(state);
      } else {
        const server = new WebMcpPageServer(state);
        this.servers.set(state.tabId, server);
        this.registry.register(server);
      }
      changed = true;
    }

    if (changed) this.registry.notifyChange();
  }
}
