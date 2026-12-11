import type { McpCliFs } from '@/lib/shell/mcp-cli';
import type {
  NormalizedToolResult,
  ToolGateway,
  ToolServerSummary,
  ToolSummary,
} from '@/lib/tools/gateway';
import { pickServer, pickTool } from '@/lib/tools/resolve';

/**
 * The gateway and filesystem doubles the `mcp` CLI tests need.
 *
 * `runMcpCli` takes its world as arguments rather than reaching for the registry,
 * which is what makes it testable — and what made three files each build the same
 * two doubles. The gateway here resolves through the *same* `pickServer`/
 * `pickTool` the real registry uses, so a failure means the shared resolution
 * rules changed rather than that this stub drifted.
 */

export interface FakeServer {
  id: string;
  tools: string[];
  enabled?: boolean;
}

export interface FakeGatewaySpec {
  servers?: FakeServer[];
  /** One server, one tool — the shape a page-scoped tool test needs. */
  tool?: { name: string; description?: string; returns?: string };
  result?: NormalizedToolResult;
  /** Every `invoke` payload, in order. */
  calls?: unknown[];
}

const OK: NormalizedToolResult = { content: [{ type: 'text', text: '' }], isError: false };

export function fakeGateway(spec: FakeGatewaySpec = {}): ToolGateway {
  const servers = spec.servers ?? [{ id: 'page-interact', tools: [spec.tool?.name ?? 'page_read'] }];
  const calls = spec.calls ?? [];
  const result = spec.result ?? OK;

  const summaries: ToolServerSummary[] = servers.map((server) => ({
    id: server.id,
    name: server.id,
    status: 'connected',
    enabled: server.enabled ?? true,
    builtin: true,
    toolCount: server.tools.length,
  }));

  const toolsOf = (serverId: string): ToolSummary[] =>
    (servers.find((server) => server.id === serverId)?.tools ?? []).map((name) => ({
      name,
      description: spec.tool?.description ?? `${name} on ${serverId}`,
      ...(spec.tool?.returns ? { returns: spec.tool.returns } : {}),
      inputSchema: { type: 'object', properties: {} },
    }));

  return {
    listServers: () => summaries,
    listTools: toolsOf,
    resolveServer: (query) =>
      pickServer(summaries, query, () => summaries.map((server) => server.id).join(', ')),
    resolveTool: (serverId, query) => pickTool(toolsOf(serverId), serverId, query),
    invoke: async (_serverId, _toolName, params) => {
      calls.push(params);
      return result;
    },
  };
}

/**
 * An in-memory `McpCliFs` that keeps what was written.
 *
 * `curl --output`-style commands hand the CLI a file to write and then a test
 * reads it back, so the double has to store content, not discard it.
 */
export function memoryFs(): {
  fs: McpCliFs;
  files: Map<string, Uint8Array | string>;
} {
  const files = new Map<string, Uint8Array | string>();
  return {
    files,
    fs: {
      resolvePath: (_base, path) => path,
      mkdir: async () => undefined,
      writeFile: async (path, content) => {
        files.set(path, content);
      },
    },
  };
}
