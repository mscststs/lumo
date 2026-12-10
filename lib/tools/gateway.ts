/**
 * The port between "something that wants to call a tool" and the MCP registry.
 *
 * The shell used to reach into `mcpRegistry` directly, from two places, and each
 * place re-implemented resolution, normalization and image handling. That made
 * the shell the one call path immune to any policy added to the registry wrapper
 * (audit, rate limits, redaction), and it tied every shell command to the AI
 * SDK's `Tool` object.
 *
 * Everything that calls a tool outside the model's own tool loop goes through
 * this interface instead: name resolution with ambiguity errors, a snapshot of
 * the tool surface taken when the caller starts, and one normalization of the
 * result.
 *
 * There is no implicit deadline. A call runs until the tool returns or the
 * caller's signal aborts; bounding it is the caller's decision (a script's
 * `timeoutMs`, the turn's abort) or the tool's own business, because a built-in
 * server never reads the signal and an external one owns its response time.
 */

import { mcpRegistry, normalizeToCallToolResult } from '@/lib/mcp/registry';
import { parseToolCallArguments } from '@/lib/mcp/argument-normalization';
import type { McpPageContext, McpServerState, McpToolDefinition } from '@/lib/mcp/types';
import { pickServer, pickTool } from './resolve';

export interface ToolServerSummary {
  id: string;
  name: string;
  status: string;
  enabled: boolean;
  builtin: boolean;
  toolCount: number;
  /** Present when the server represents one browser page (WebMCP). */
  page?: McpPageContext;
  error?: string;
}

export interface ToolSummary {
  name: string;
  description: string;
  /** What the tool returns, in one line. Absent for servers that do not declare it. */
  returns?: string;
  inputSchema: unknown;
}

export type ToolContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data?: string; path?: string; mimeType: string }
  | { type: string; [key: string]: unknown };

/** Narrow to a text part (`type` is a string on the loose member too). */
export function isTextPart(part: ToolContentPart): part is { type: 'text'; text: string } {
  return part.type === 'text' && typeof (part as { text?: unknown }).text === 'string';
}

/** Narrow to an image part, inline (`data`) or already spilled (`path`). */
export function isImagePart(
  part: ToolContentPart,
): part is { type: 'image'; data?: string; path?: string; mimeType: string } {
  return part.type === 'image' && typeof (part as { mimeType?: unknown }).mimeType === 'string';
}

export interface NormalizedToolResult {
  content: ToolContentPart[];
  isError: boolean;
  /** Present when the tool returned structured content alongside text. */
  structuredContent?: unknown;
}

interface ToolInvokeOptions {
  conversationId?: string;
  /** Caller cancellation, forwarded verbatim to the tool. Never a deadline. */
  signal?: AbortSignal;
}

/** The subset of an AI SDK tool the gateway needs to execute. */
interface ExecutableTool {
  inputSchema?: unknown;
  execute: (
    input: unknown,
    options: {
      toolCallId: string;
      messages: unknown[];
      abortSignal?: AbortSignal;
    },
  ) => unknown;
}

export interface ToolGateway {
  /** Servers visible to this caller, snapshotted when the gateway was created. */
  listServers(): ToolServerSummary[];
  listTools(serverId: string): ToolSummary[];
  resolveServer(query: string): ToolServerSummary;
  resolveTool(serverId: string, query: string): ToolSummary;
  invoke(
    serverId: string,
    toolName: string,
    params: unknown,
    options?: ToolInvokeOptions,
  ): Promise<NormalizedToolResult>;
}

export { normalizeKey, pickServer, pickTool } from './resolve';

function summarize(state: McpServerState, visible: readonly McpToolDefinition[]): ToolServerSummary {
  return {
    id: state.info.id,
    name: state.info.name,
    status: state.status,
    enabled: state.info.enabled,
    builtin: state.info.builtin,
    toolCount: visible.length,
    ...(state.info.page ? { page: state.info.page } : {}),
    ...(state.error ? { error: state.error } : {}),
  };
}

/**
 * A tool the caller may not use, distinct from one that does not exist.
 *
 * The shell resolves names through the gateway, and a filtered-out tool must not
 * come back as "no server has a tool named …": the tool exists, the model simply
 * cannot consume its output. The distinction is a class so a resolver can
 * re-throw it instead of replacing it with its own guess.
 */
export class ToolUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolUnavailableError';
  }
}

/** How the shell's view of the registry is narrowed before it is advertised. */
interface ToolGatewayOptions {
  /**
   * Whether the model can consume image output. `false` hides the tools whose
   * whole answer is an image (declared as `outputs.imageOnly`), which is what
   * keeps the shell's `mcp` surface consistent with the flat tool list.
   * Omitted means "do not hide anything".
   */
  canReadImages?: boolean;
}

export class McpToolGateway implements ToolGateway {
  private readonly states: McpServerState[];
  private readonly canReadImages: boolean;

  /**
   * @param states Tool surface captured by the caller. Defaults to the registry
   *   as it is now; the shell passes the same default, which makes its view of
   *   the servers stable for the duration of one script.
   * @param options Capability narrowing applied to every listing and lookup.
   */
  constructor(
    states: McpServerState[] = mcpRegistry.getAllStates(),
    options: ToolGatewayOptions = {},
  ) {
    this.states = states;
    this.canReadImages = options.canReadImages !== false;
  }

  /** The tools of one server this caller may see. */
  private visibleTools(state: McpServerState): readonly McpToolDefinition[] {
    if (this.canReadImages) return state.tools;
    return state.tools.filter((tool) => tool.outputs?.imageOnly !== true);
  }

  listServers(): ToolServerSummary[] {
    return this.states.map((state) => summarize(state, this.visibleTools(state)));
  }

  listTools(serverId: string): ToolSummary[] {
    return this.visibleTools(this.requireState(serverId)).map((tool) => ({
      name: tool.name,
      description: tool.description,
      ...(tool.returns ? { returns: tool.returns } : {}),
      inputSchema: tool.inputSchema,
    }));
  }

  resolveServer(query: string): ToolServerSummary {
    const summaries = this.listServers();
    return pickServer(summaries, query, () => summaries.map((server) => server.id).join(', '));
  }

  resolveTool(serverId: string, query: string): ToolSummary {
    const state = this.requireState(serverId);
    // A tool this caller cannot use is not "unknown": saying why is the
    // difference between `mcp find` finding nothing and the model learning that
    // the endpoint works but its own capabilities do not cover it.
    const hidden = state.tools.find(
      (tool) => tool.name === query && tool.outputs?.imageOnly === true && !this.canReadImages,
    );
    if (hidden) {
      throw new ToolUnavailableError(
        `Tool "${serverId}.${hidden.name}" returns only an image, which this model cannot read.`,
      );
    }
    const picked = pickTool([...this.visibleTools(state)], serverId, query);
    return {
      name: picked.name,
      description: picked.description,
      ...(picked.returns ? { returns: picked.returns } : {}),
      inputSchema: picked.inputSchema,
    };
  }

  async invoke(
    serverId: string,
    toolName: string,
    params: unknown,
    options: ToolInvokeOptions = {},
  ): Promise<NormalizedToolResult> {
    const state = this.requireState(serverId);
    if (state.status !== 'connected' || !state.info.enabled) {
      throw new Error(
        `Tool "${serverId}.${toolName}" is not available (server status: ${state.status}).`,
      );
    }
    if (!this.visibleTools(state).some((tool) => tool.name === toolName)) {
      throw new ToolUnavailableError(
        `Tool "${serverId}.${toolName}" returns only an image, which this model cannot read.`,
      );
    }

    const tool = mcpRegistry.getTool(
      serverId,
      toolName,
      options.conversationId ? { conversationId: options.conversationId } : {},
    ) as ExecutableTool | undefined;
    if (!tool || typeof tool.execute !== 'function') {
      throw new Error(`Tool "${serverId}.${toolName}" has no local executor.`);
    }

    // The same contract every execution boundary uses: coerce, then parse with
    // the tool's own schema, so a declared default exists here too and a call
    // the tool cannot run is reported instead of executed.
    const prepared = await parseToolCallArguments(tool, params, toolName);
    if (!prepared.ok) throw new Error(prepared.message);

    const raw = await tool.execute(prepared.value, {
      toolCallId: `gateway-${Date.now()}`,
      messages: [],
      ...(options.signal ? { abortSignal: options.signal } : {}),
    });
    const result = normalizeToCallToolResult(raw, toolName) as NormalizedToolResult;
    // `normalizeToCallToolResult` preserves an existing CallToolResult, so the
    // structured payload rides along untranslated; keep it addressable.
    const structured = (raw as { structuredContent?: unknown } | null)?.structuredContent;
    return structured === undefined ? result : { ...result, structuredContent: structured };
  }

  private requireState(serverId: string): McpServerState {
    const state = this.states.find((candidate) => candidate.info.id === serverId);
    if (!state) throw new Error(`Unknown server "${serverId}"`);
    return state;
  }
}

/** Snapshot the registry as it is right now. */
export function createToolGateway(options: ToolGatewayOptions = {}): ToolGateway {
  return new McpToolGateway(undefined, options);
}

