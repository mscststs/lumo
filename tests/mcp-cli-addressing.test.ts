/**
 * How a tool gets addressed, and what a wrong address says.
 *
 * The incident: the model called `mcp call browser.page_read` — the right tool
 * name under the wrong server — and the only feedback was
 * `Unknown tool "page_read" on browser. Available: browser_tabs, …`. Nothing in
 * that sentence says where `page_read` lives, so the cheapest next move was
 * another guess.
 *
 * Two answers, pinned here:
 *  - a tool is addressed by **its own name**, so the server never has to be
 *    remembered (`page_read`, `page-interact.page_read` and `--server/--tool`
 *    all reach the same tool);
 *  - a name that cannot be resolved says what to run instead.
 */

import { describe, expect, it } from 'vitest';
import { runMcpCli, type McpCliFs } from '@/lib/shell/mcp-cli';
import type {
  NormalizedToolResult,
  ToolGateway,
  ToolServerSummary,
  ToolSummary,
} from '@/lib/tools/gateway';
import { findToolAcrossServers, pickServer, pickTool } from '@/lib/tools/resolve';
import { McpToolGateway } from '@/lib/tools/gateway';
import { BrowserMcpServer } from '@/lib/mcp/servers/browser';
import { PageInteractMcpServer } from '@/lib/mcp/servers/page-interact';
import { FileMcpServer } from '@/lib/mcp/servers/file';
import { NetworkMonitorMcpServer } from '@/lib/mcp/servers/network-monitor';
import { DevToolsAdvancedMcpServer } from '@/lib/mcp/servers/devtools-advanced';
import type { McpServerState } from '@/lib/mcp/types';

const OK: NormalizedToolResult = {
  content: [{ type: 'text', text: 'ok' }],
  isError: false,
};

interface FakeServer {
  id: string;
  tools: string[];
  enabled?: boolean;
}

/**
 * A gateway that resolves exactly like the real one.
 *
 * It calls the same `pickServer`/`pickTool` the registry gateway does, so a test
 * here fails when the shared resolution rules change, not when this stub drifts.
 */
function createGateway(servers: FakeServer[], calls: unknown[] = []): ToolGateway {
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
      description: `${name} on ${serverId}`,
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
      return OK;
    },
  };
}

const SERVERS: FakeServer[] = [
  { id: 'browser', tools: ['browser_tabs', 'browser_navigate'] },
  { id: 'page-interact', tools: ['page_read', 'page_snapshot'] },
  { id: 'webmcp:tab7', tools: ['video_info'] },
  { id: 'webmcp:tab9', tools: ['video_info'] },
];

function createFs(): McpCliFs {
  return {
    resolvePath: (_base, path) => path,
    mkdir: async () => undefined,
    writeFile: async () => undefined,
  };
}

async function cli(args: string[], servers: FakeServer[] = SERVERS, calls: unknown[] = []) {
  return runMcpCli(args, {
    gateway: createGateway(servers, calls),
    fs: createFs(),
    cwd: '/',
    stdin: '',
  });
}

describe('mcp call addresses', () => {
  it('calls by the tool name alone', async () => {
    const result = await cli(['call', 'page_read', '{}']);
    expect(result.stderr).toBe('');
    expect(result.exitCode).toBe(0);
  });

  it('still accepts the server-qualified address', async () => {
    const result = await cli(['call', 'page-interact.page_read', '{}']);
    expect(result.exitCode).toBe(0);
  });

  it('accepts --server/--tool', async () => {
    const result = await cli(['call', '--server', 'page-interact', '--tool', 'page_read']);
    expect(result.exitCode).toBe(0);
  });

  it('keeps the positional JSON as parameters when the tool came from a flag', async () => {
    // `--tool` already names the target, so the JSON after it is parameters, not
    // a second target to consume.
    const calls: unknown[] = [];
    const result = await cli(['call', '--tool', 'page_read', '{"tabId":7}'], SERVERS, calls);

    expect(result.exitCode).toBe(0);
    expect(calls).toEqual([{ tabId: 7 }]);
  });

  it('takes the tool from the positional after --server', async () => {
    const calls: unknown[] = [];
    const result = await cli(
      ['call', '--server', 'page-interact', 'page_read', '{"tabId":7}'],
      SERVERS,
      calls,
    );

    expect(result.exitCode).toBe(0);
    expect(calls).toEqual([{ tabId: 7 }]);
  });

  it('accepts a bare name in mcp batch', async () => {
    const result = await runMcpCli(['batch'], {
      gateway: createGateway(SERVERS),
      fs: createFs(),
      cwd: '/',
      stdin: '{"target":"page_read","params":{}}\n',
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('"ok":true');
  });
});

describe('mcp call failures name the next step', () => {
  it('moves a right name under a wrong server to the server that has it', async () => {
    // The incident, verbatim.
    const result = await cli(['call', 'browser.page_read', '{}']);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('browser has no tool "page_read"');
    expect(result.stderr).toContain('page-interact');
    // The suggestion has to be a command that works, not a hint to decode.
    expect(result.stderr).toContain("run: mcp call page_read '<json>'");
  });

  it('lists the qualified addresses of an ambiguous name', async () => {
    const result = await cli(['call', 'video_info', '{}']);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('webmcp:tab7.video_info');
    expect(result.stderr).toContain('webmcp:tab9.video_info');
    expect(result.stderr).toContain('<server>.<tool>');
  });

  it('points an unknown name at mcp find', async () => {
    const result = await cli(['call', 'screenshot', '{}']);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('no server has a tool named "screenshot"');
    expect(result.stderr).toContain('mcp find screenshot');
  });

  it('suggests the server a truncated name meant', async () => {
    const result = await cli(['call', 'page.page_read', '{}']);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Unknown server "page"');
    expect(result.stderr).toContain('Did you mean "page-interact"?');
  });

  it('suggests a server for mcp tools too', async () => {
    const result = await cli(['tools', 'page']);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Did you mean "page-interact"?');
  });

  it('keeps a usage error a usage error', async () => {
    const result = await cli(['call']);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('expected <tool>');
  });
});

describe('mcp describe', () => {
  it('prints a schema from the bare name', async () => {
    const result = await cli(['describe', 'page_snapshot']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('"name": "page_snapshot"');
  });

  it('prints the same schema from the qualified address', async () => {
    const qualified = await cli(['describe', 'page-interact.page_snapshot']);
    const bare = await cli(['describe', 'page_snapshot']);
    expect(qualified.stdout).toBe(bare.stdout);
  });

  it('explains a name under the wrong server', async () => {
    const result = await cli(['describe', 'browser.page_read']);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("run: mcp call page_read '<json>'");
  });
});

/**
 * The same guarantees against the real gateway and the real built-in servers.
 *
 * The tests above use a faithful fake; this one would notice a change in
 * `McpToolGateway` or in a server's own tool names, which is where the index and
 * the CLI could drift apart again.
 */
describe('the registry gateway', () => {
  function states() {
    const servers = [
      new BrowserMcpServer(),
      new PageInteractMcpServer(),
      new FileMcpServer(),
      new NetworkMonitorMcpServer(),
      new DevToolsAdvancedMcpServer(),
    ];
    return servers.map(
      (server) =>
        ({
          info: server.getInfo(),
          status: 'connected',
          tools: server.getTools(),
        }) as McpServerState,
    );
  }

  function io() {
    return {
      gateway: new McpToolGateway(states()),
      fs: createFs(),
      cwd: '/',
      stdin: '',
    };
  }

  it('resolves a built-in tool by its own name', () => {
    const lookup = findToolAcrossServers(new McpToolGateway(states()), 'page_read');

    expect(lookup.match).toEqual({ server: 'page-interact', name: 'page_read' });
    // Normalized matching keeps `page-read` working, like `pickTool` does.
    expect(findToolAcrossServers(new McpToolGateway(states()), 'page-read').match?.server).toBe(
      'page-interact',
    );
  });

  it('answers the incident with the server that has the tool', async () => {
    const result = await runMcpCli(['call', 'browser.page_read', '{}'], io());

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('page-interact');
    expect(result.stderr).toContain('run: mcp call page_read');
  });

  it('describes a built-in by its own name', async () => {
    const result = await runMcpCli(['describe', 'page_snapshot'], io());

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('accessibility snapshot');
  });
});
