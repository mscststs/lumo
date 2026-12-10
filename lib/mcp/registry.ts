import type { IMcpServer, McpServerState, McpToolExecutionContext, AnyTool } from './types';
import { parseToolCallArguments } from './argument-normalization';
import { parseBlobRef } from '@/lib/platform/blob-ref';
import {
  IMAGE_PAYLOAD_OMITTED,
  normalizeImagePayload,
  unusableImageText,
} from '@/lib/shared/image-payload';

/**
 * Check if a value is already a MCP CallToolResult structure.
 * CallToolResult: { content: [{type: "text", text}, {type: "image", data, mimeType}, ...], isError?: boolean }
 */
function isCallToolResult(value: unknown): value is {
  content: Array<{ type: string; [key: string]: unknown }>;
  isError?: boolean;
} {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return Array.isArray(obj.content);
}

/** Parse a `data:<mime>;base64,<payload>` URL into its parts. */
function parseDataUrl(dataUrl: string): { mimeType: string; data: string } | undefined {
  const comma = dataUrl.indexOf(',');
  if (comma <= 0) return undefined;
  const header = dataUrl.slice(5, comma); // strip leading "data:"
  return { mimeType: header.split(';')[0] || 'image/png', data: dataUrl.slice(comma + 1) };
}

/**
 * Normalize a tool execute result into MCP CallToolResult format.
 * - If already a CallToolResult, return as-is (images preserved).
 * - If it's an error-shaped object { error: "..." }, wrap as isError: true.
 * - Otherwise wrap the value as a text content part.
 *
 * Images must be declared explicitly by the tool, as a
 * `{ type: 'image', data, mimeType }` content part (see `page_screenshot`).
 * Scanning arbitrary results for `data:image/` strings was tried and removed:
 * any tool that merely *reports* image URLs — `page_evaluate` returning
 * `img.src`, `page_query_selector_all` returning attributes — had its payload
 * rewritten into an image part plus a `[image NNKB]` placeholder, destroying
 * the data the caller asked for. Truncated data URLs made it worse, rendering
 * as a blank box sized by a PNG header with no pixels behind it.
 */
export function normalizeToCallToolResult(result: unknown, toolName?: string): {
  content: Array<{ type: string; [key: string]: unknown }>;
  isError: boolean;
} {
  // Already a CallToolResult
  if (isCallToolResult(result)) {
    return result as { content: Array<{ type: string; [key: string]: unknown }>; isError: boolean };
  }

  // A tool that produced nothing. `JSON.stringify(undefined) ?? ''` used to turn
  // this into a *successful* answer whose text was empty — the empty string a
  // call like `mcp call page_screenshot '{"tabId":N}'` printed, and the reason a
  // model kept retrying a call that had in fact done nothing. Reaching here means
  // the tool itself is wrong (`page_screenshot`'s missing scope used to land
  // exactly here), so it is reported as a defect, not as an answer.
  if (result == null) {
    const name = toolName ? `"${toolName}"` : 'The tool';
    return {
      content: [
        {
          type: 'text',
          text: `${name} finished without returning a result. This is a defect in the tool, and repeating the same call will not help.`,
        },
      ],
      isError: true,
    };
  }

  // A bare base64 image data-URL
  if (typeof result === 'string') {
    if (result.startsWith('data:image/')) {
      const parsed = parseDataUrl(result);
      if (parsed) {
        return { content: [{ type: 'image', data: parsed.data, mimeType: parsed.mimeType }], isError: false };
      }
    }
    // An empty string is a valid "nothing to report", but rendering it as an
    // empty text part leaves the caller with nothing to show or reason about.
    return {
      content: [{ type: 'text', text: result.length > 0 ? result : '(the tool returned nothing)' }],
      isError: false,
    };
  }

  // Error-shaped object from built-in tools: { error: "message" }
  if (
    result &&
    typeof result === 'object' &&
    typeof (result as Record<string, unknown>).error === 'string' &&
    Object.keys(result as object).length <= 2
  ) {
    return {
      content: [{ type: 'text', text: (result as Record<string, unknown>).error as string }],
      isError: true,
    };
  }

  // Normal result — stringify and wrap
  const text = typeof result === 'string' ? result : JSON.stringify(result) ?? '';
  return {
    content: [{ type: 'text', text }],
    isError: false,
  };
}

/**
 * Convert a normalized CallToolResult into a model-friendly output.
 *
 * Results carrying image content become `content` parts — the native format
 * both Anthropic (`tool_result` image blocks) and OpenAI Responses
 * (`input_image` in function outputs) understand. Text-only results keep the
 * legacy `json` shape so existing tools keep a byte-identical model prompt.
 */
export function mcpToModelOutput({
  output,
}: {
  toolCallId: string;
  input: unknown;
  output: unknown;
}): unknown {
  const result = output as {
    content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
  } | null;
  if (!result || typeof result !== 'object' || !Array.isArray(result.content)) {
    return { type: 'json', value: output as never };
  }
  if (!result.content.some((part) => part.type === 'image')) {
    // Preserve legacy behavior: plain results are stringified as JSON.
    return { type: 'json', value: output as never };
  }
  return {
    type: 'content',
    value: result.content.map(modelPartOf),
  };
}

/**
 * One server-declared content part, as the model prompt should see it.
 *
 * An `image` part is a *claim*: some servers send a data URL, some send a JPEG
 * under `image/png`, some send an error body with an image type. Sending any of
 * those unchanged reaches the provider as `image/png` and comes back as
 * `400102`; only bytes that decode as an image keep the image shape.
 *
 * The exception is a **stored reference** (`lumo-blob:`): a replayed
 * transcript carries an id, not bytes, so the claim cannot be checked here. It
 * is passed through as a file part of the declared type and
 * `projectPromptImages` resolves it — or replaces it with a text note when the
 * bytes are gone. This function must not downgrade it: "not decodable" is the
 * wrong answer for a reference that the projection can read.
 */
function modelPartOf(part: { type?: string; text?: string; mimeType?: unknown; data?: unknown }) {
  if (part.type === 'text') {
    return { type: 'text' as const, text: part.text ?? '' };
  }
  if (part.type === 'image') {
    if (typeof part.data === 'string' && parseBlobRef(part.data) !== undefined) {
      return {
        type: 'file' as const,
        mediaType: typeof part.mimeType === 'string' ? part.mimeType : 'image/png',
        data: { type: 'data' as const, data: part.data },
      };
    }
    const normalized = normalizeImagePayload(part.data);
    if (normalized) {
      return {
        type: 'file' as const,
        mediaType: normalized.mimeType,
        data: { type: 'data' as const, data: normalized.data },
      };
    }
    return {
      type: 'text' as const,
      text: unusableImageText(part.data, IMAGE_PAYLOAD_OMITTED),
    };
  }
  return { type: 'text' as const, text: JSON.stringify(part) };
}

/**
 * Wrap a tool's execute function so its output is always a CallToolResult and
 * its input is type-recovered.
 *
 * This is the model-facing path (`getAllAITools` feeds `streamText`), including
 * contexts that run turns locally instead of through the worker's bridge — the
 * Firefox/fallback engine, where `invokeTool` never sees the call. Those
 * arguments come straight from the model, so the coercion described in
 * `lib/mcp/argument-normalization.ts` has to happen here as well as at the
 * worker's own entry points.
 */
function wrapToolExecute(originalTool: AnyTool, toolName: string): AnyTool {
  const originalExecute = (originalTool as any).execute;
  if (typeof originalExecute !== 'function') return originalTool;

  return {
    ...originalTool,
    execute: async (...args: any[]) => {
      const [params, ...rest] = args;
      // The SDK has already parsed this input on the model-facing path; doing it
      // again is idempotent and keeps one contract for every caller that reaches
      // a tool object (the bridge, a shell script, a test).
      const prepared = await parseToolCallArguments(originalTool, params, toolName);
      if (!prepared.ok) throw new Error(prepared.message);
      const result = await originalExecute(prepared.value, ...rest);
      return normalizeToCallToolResult(result, toolName);
    },
    ...((originalTool as any).toModelOutput == null ? { toModelOutput: mcpToModelOutput } : {}),
  } as AnyTool;
}

/**
 * MCP Registry - manages all MCP server instances (built-in and external).
 * Provides a unified interface to discover tools across all connected servers.
 */
class McpRegistry {
  private servers: Map<string, IMcpServer> = new Map();
  private listeners: Set<() => void> = new Set();
  /**
   * Cached projection for `useSyncExternalStore`.
   *
   * React compares snapshots by identity on every render, so a freshly built
   * array would both re-render forever and defeat tearing detection. The cache
   * is invalidated by `notifyListeners()`, which every mutation already funnels
   * through, so the cost of keeping it is one boolean.
   */
  private snapshot: McpServerState[] = [];
  private snapshotStale = true;

  /**
   * Register an MCP server instance
   */
  register(server: IMcpServer): void {
    const info = server.getInfo();
    this.servers.set(info.id, server);
    this.notifyListeners();
  }

  /**
   * Unregister an MCP server by ID
   */
  unregister(id: string): void {
    const server = this.servers.get(id);
    if (server) {
      server.disconnect().catch(console.error);
      this.servers.delete(id);
      this.notifyListeners();
    }
  }

  /**
   * Get a specific server by ID
   */
  getServer(id: string): IMcpServer | undefined {
    return this.servers.get(id);
  }

  /**
   * Get all registered servers
   */
  getAllServers(): IMcpServer[] {
    return Array.from(this.servers.values());
  }

  /**
   * Get all server states (for UI display).
   *
   * A fresh array every call — callers are free to sort or filter it. React
   * consumers must use `getSnapshot()` instead.
   */
  getAllStates(): McpServerState[] {
    return this.buildStates();
  }

  /**
   * Stable snapshot of every server state, for `useSyncExternalStore`.
   *
   * Returns the same array until something actually changed, which is the
   * contract React requires: identity is what tells it a re-render is needed.
   * Treat the result as read-only; mutate a copy.
   */
  getSnapshot(): McpServerState[] {
    if (this.snapshotStale) {
      this.snapshot = this.buildStates();
      this.snapshotStale = false;
    }
    return this.snapshot;
  }

  private buildStates(): McpServerState[] {
    return this.getAllServers().map((server) => {
      const authError = server.getAuthError?.();
      return {
        info: server.getInfo(),
        status: server.getStatus(),
        tools: server.getTools(),
        error: server.getError(),
        ...(authError ? { authError } : {}),
        ...(server.hasStoredCredentials?.() ? { hasCredentials: true } : {}),
      };
    });
  }

  /**
   * Connect all enabled servers
   */
  async connectAll(): Promise<void> {
    const servers = this.getAllServers().filter(
      (s) => s.getInfo().enabled
    );
    await Promise.allSettled(servers.map((s) => s.connect()));
    this.notifyListeners();
  }

  /**
   * Disconnect all servers
   */
  async disconnectAll(): Promise<void> {
    await Promise.allSettled(
      this.getAllServers().map((s) => s.disconnect())
    );
    this.notifyListeners();
  }

  /**
   * Resolve one tool by server id and tool name.
   *
   * The last step of every `mcp call`: the CLI resolves a name to an owner
   * first (`findToolAcrossServers`), and this turns that pair into the executor.
   * Two servers may offer the same tool name, so the pair — not the name alone —
   * is what a registry lookup can honour.
   */
  getTool(
    serverId: string,
    toolName: string,
    context?: McpToolExecutionContext,
  ): AnyTool | undefined {
    const server = this.servers.get(serverId);
    if (!server) return undefined;
    if (server.getStatus() !== 'connected' || !server.getInfo().enabled) return undefined;
    return (
      server.getTool?.(toolName, context) ??
      server.getAITools(context)[toolName]
    );
  }

  /**
   * Get all AI SDK compatible tools from all connected servers.
   * Returns a merged tools object that can be passed directly to streamText/generateText.
   * All tool execute outputs are normalized to MCP CallToolResult format.
   * @param context Optional execution context captured in tool closures for the current stream.
   */
  getAllAITools(context?: McpToolExecutionContext): Record<string, AnyTool> {
    const allTools: Record<string, AnyTool> = {};
    // `McpRegistry` merges every server into one flat name space, so a later
    // server could silently replace an earlier tool (or a built-in). Track the
    // owner and skip duplicates instead.
    const owners = new Map<string, string>();

    for (const server of this.getAllServers()) {
      if (server.getStatus() === 'connected' && server.getInfo().enabled) {
        const owner = server.getInfo().id;
        const tools = server.getAITools(context);
        for (const [name, t] of Object.entries(tools)) {
          const previous = owners.get(name);
          if (previous) {
            console.warn(
              `[MCP] Tool "${name}" from ${owner} collides with ${previous}; keeping the first registration.`,
            );
            continue;
          }
          owners.set(name, owner);
          allTools[name] = wrapToolExecute(t, name);
        }
      }
    }

    return allTools;
  }

  /**
   * Subscribe to registry state changes
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Notify all subscribers of a state change.
   * Call after modifying a server's state externally (e.g. connect/disconnect).
   */
  notifyChange(): void {
    this.notifyListeners();
  }

  private notifyListeners(): void {
    this.snapshotStale = true;
    this.listeners.forEach((listener) => listener());
  }
}

/** Singleton registry instance */
export const mcpRegistry = new McpRegistry();
