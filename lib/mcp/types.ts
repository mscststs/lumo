import type { Tool } from 'ai';
import type { McpAuthFailureReason } from './oauth/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = Tool<any, any, any>;

/**
 * MCP Server transport types - extensible for future protocols
 */
export type McpTransportType = 'builtin' | 'http-stream' | 'sse' | 'webmcp' | 'extension';

/**
 * MCP Server status
 *
 * `unauthorized` is deliberately distinct from `error`: the connection is
 * healthy, the server simply wants a user in the loop (MCP authorization).
 * Collapsing the two is what makes an OAuth-protected server look broken and
 * hides the one action that fixes it.
 */
export type McpServerStatus =
  | 'connected'
  | 'disconnected'
  | 'error'
  | 'connecting'
  /** The endpoint wants a user; nothing is wrong. */
  | 'unauthorized'
  /**
   * The consent window is open (or about to open).
   *
   * Distinct from `connecting` so the click is acknowledged where it happened:
   * the browser flow can sit on discovery, or on the window itself, for long
   * enough that a silent spinner reads as "nothing happened".
   */
  | 'authorizing';

/**
 * Tool definition as exposed by an MCP server
 */
export interface McpToolDefinition {
  name: string;
  description: string;
  /**
   * What the tool returns, in one line: the kind and the keys a caller extracts.
   *
   * Printed by `mcp describe` and carried by `ToolSummary`, because a shell
   * caller that cannot see the shape guesses it — and a wrong guess (envelope vs
   * data) costs several failed calls.
   */
  returns?: string;
  /**
   * What a successful result may contain, for capability gating.
   *
   * Copied from the tool's own declaration (`tool({ metadata: { outputs } })`)
   * rather than maintained here, so the flat tool list and the shell's `mcp`
   * surface cannot disagree about which tools an image-blind model should see.
   */
  outputs?: ToolOutputs;
  /** JSON Schema for the tool's input parameters */
  inputSchema: Record<string, unknown>;
}

/** What a tool declares its successful results may contain. */
export interface ToolOutputs {
  text?: boolean;
  images?: boolean;
  /** The image is the answer: without a way to read one, the call cannot succeed. */
  imageOnly?: boolean;
}

/**
 * Page identity for a page-scoped MCP server.
 *
 * WebMCP is not one browser-wide server: every tab/document is its own tool
 * surface. A server that represents one page carries this so the CLI, the
 * capability index and the runtime section can all name the page instead of
 * repeating its title and URL in every tool description.
 */
export interface McpPageContext {
  tabId: number;
  url: string;
  title: string;
}

/**
 * MCP Server metadata for display and management
 */
export interface McpServerInfo {
  /** Unique identifier for this server */
  id: string;
  /** Human-readable name */
  name: string;
  /** Description of the server's purpose */
  description: string;
  /** Transport type */
  transport: McpTransportType;
  /** Whether this is a built-in server that cannot be removed */
  builtin: boolean;
  /** Whether this server is enabled */
  enabled: boolean;
  /** Server icon (lucide icon name or URL) */
  icon?: string;
  /**
   * Present when this server represents one browser page (WebMCP).
   *
   * Page-scoped servers are registered and removed as tabs report or lose
   * tools; the identity is the tab, not a single aggregate "webmcp" server.
   */
  page?: McpPageContext;
  /**
   * MCP protocol revision the client and server agreed on, once connected.
   *
   * MCP has two eras: `2026-07-28` and later declare a version per request,
   * while `2025-11-25` and earlier negotiate one in the `initialize` handshake.
   * Showing the negotiated revision is the only way to tell which one an
   * endpoint ended up on without a log dive, so it is surfaced for external
   * servers only.
   */
  protocolVersion?: string;
}

/**
 * Configuration for an external MCP server (HTTP Stream / SSE)
 */
export interface McpHttpServerConfig {
  id: string;
  name: string;
  description: string;
  transport: 'http-stream' | 'sse';
  url: string;
  headers?: Record<string, string>;
  enabled: boolean;
}

/**
 * Configuration for a WebMCP server
 */
interface McpWebMcpServerConfig {
  id: string;
  name: string;
  description: string;
  transport: 'webmcp';
  /** The origin/URL pattern where WebMCP tools are exposed */
  origin: string;
  enabled: boolean;
}

/**
 * Union type for all external MCP server configurations
 */
export type McpExternalServerConfig = McpHttpServerConfig | McpWebMcpServerConfig;

/**
 * WebMCP tool definition reported from a page's document.modelContext
 */
export interface WebMcpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Per-tab WebMCP state tracked by the background service worker
 */
export interface WebMcpTabState {
  tabId: number;
  /** Tab title at last report */
  title: string;
  /** Tab URL at last report */
  url: string;
  /** Tools registered on this tab */
  tools: WebMcpToolInfo[];
  /** Timestamp of last tool report */
  lastUpdated: number;
}

/**
 * Configuration for an extension provider (an installed extension that speaks
 * the L0 probe + standard MCP over a runtime Port).
 */
export interface McpExtensionProviderConfig {
  /** Chrome extension ID. */
  id: string;
  enabled: boolean;
  /** User-visible override; the provider's self-reported name is the default. */
  label?: string;
}

/**
 * MCP settings stored in chrome.storage
 */
export interface McpSettings {
  /** External MCP server configurations */
  servers: McpExternalServerConfig[];
  /** Disabled built-in server IDs */
  disabledBuiltins: string[];
  /** Whether WebMCP discovery and injection is enabled */
  webmcpEnabled: boolean;
  /** Installed extensions that expose an MCP endpoint. */
  extensionProviders: McpExtensionProviderConfig[];
}

/**
 * Runtime state of an MCP server including tools and status
 */
export interface McpServerState {
  info: McpServerInfo;
  status: McpServerStatus;
  tools: McpToolDefinition[];
  error?: string;
  /**
   * Why the last authorization attempt ended without credentials.
   *
   * Separate from `error` so the card can show "waiting for you" styling and,
   * when the reason is actionable, the fallback that works for that server.
   */
  authError?: McpAuthError;
  /**
   * Whether stored credentials exist for this server.
   *
   * Only external servers answer this. The UI uses it to offer "sign out" without
   * having to read the credential store itself.
   */
  hasCredentials?: boolean;
}

/** Authorization failure surfaced to the UI. */
export interface McpAuthError {
  /**
   * What the user has to do. The card translates it, so the same failure reads
   * correctly under every locale instead of leaking an English sentence.
   */
  reason: McpAuthFailureReason;
  /**
   * Raw SDK text behind the reason, kept as technical context and rendered one
   * level down. Present only when the SDK produced something a developer would
   * want to see — it is never the headline.
   */
  detail?: string;
}

/**
 * Context passed to tool execution at stream creation time.
 * Each stream call creates its own closure over this context,
 * ensuring parallel streams (multiple panels) don't conflict.
 */
export interface McpToolExecutionContext {
  /** The conversation ID associated with the current stream */
  conversationId?: string;
  /**
   * Default target tab for tools that act on a page.
   *
   * Set when the side panel is tab-scoped. A tool's explicit `tabId` argument
   * still wins; this only replaces the "whatever is active" fallback.
   */
  tabId?: number;
}

/**
 * The abstract interface that all MCP server implementations must follow.
 * This enables different transport types to be registered uniformly.
 */
export interface IMcpServer {
  /** Get server metadata */
  getInfo(): McpServerInfo;

  /** Connect to the server and discover tools */
  connect(): Promise<void>;

  /** Disconnect from the server */
  disconnect(): Promise<void>;

  /** Get current connection status */
  getStatus(): McpServerStatus;

  /** Get the list of available tools */
  getTools(): McpToolDefinition[];

  /** 
   * Get AI SDK compatible tools object.
   * Returns a record of tool name -> AI SDK tool definition.
   * @param context Optional execution context (e.g. conversationId) captured in closures.
   */
  getAITools(context?: McpToolExecutionContext): Record<string, AnyTool>;

  /**
   * Resolve a tool by the name exposed through {@link getTools}.
   *
   * Page-scoped servers keep the globally unique flat names in
   * {@link getAITools} (history and flat tool mode depend on them) while
   * exposing short names to the CLI and the capability index. The registry
   * consults this first so `mcp call webmcp:tab123.video_info` resolves even
   * though the AI tool key is `webmcp_tab123_video_info`.
   */
  getTool?(
    toolName: string,
    context?: McpToolExecutionContext,
  ): AnyTool | undefined;

  /** Get error message if status is 'error' */
  getError(): string | undefined;

  /**
   * Get why authorization is pending, for servers that support it.
   * Optional: built-in servers and WebMCP never need a user in the loop.
   */
  getAuthError?(): McpAuthError | undefined;

  /** Whether stored credentials exist, for the "sign out" affordance. */
  hasStoredCredentials?(): boolean;

  /** Start the interactive sign-in. Only servers with an OAuth flow have this. */
  authorize?(): Promise<void>;

  /** Forget the stored credentials. */
  signOut?(): Promise<void>;
}
