/**
 * `mcp list` must make page-scoped servers legible.
 *
 * The original aggregate "webmcp" row showed a count and a name, so the model
 * could not tell which page a tool belonged to and had no reason to expand it.
 * These tests pin the replacement: one row per page, a tab/title/URL line, and
 * the callable tool names in the same output.
 */

import { describe, expect, it } from 'vitest';
import { McpToolGateway, type ToolGateway } from '@/lib/tools/gateway';
import { runMcpCli, type McpCliFs } from '@/lib/shell/mcp-cli';
import type { McpServerState } from '@/lib/mcp/types';

const fs: McpCliFs = {
  resolvePath: (_base, path) => path,
  mkdir: async () => undefined,
  writeFile: async () => undefined,
};

const states: McpServerState[] = [
  {
    info: {
      id: 'webmcp:tab7',
      name: 'WebMCP',
      description: 'WebMCP tools for tab 7 — Video page — https://example.test/video',
      transport: 'webmcp',
      builtin: true,
      enabled: true,
      page: {
        tabId: 7,
        url: 'https://example.test/video',
        title: 'Video page',
      },
    },
    status: 'connected',
    tools: [
      { name: 'video_info', description: 'Read video info', inputSchema: { type: 'object' } },
      { name: 'video_comments', description: 'Read comments', inputSchema: { type: 'object' } },
    ],
  },
  {
    info: {
      id: 'external-1',
      name: 'ScriptHub',
      description: '',
      transport: 'http-stream',
      builtin: false,
      enabled: true,
    },
    status: 'connected',
    tools: [{ name: 'run_script', description: 'Run', inputSchema: { type: 'object' } }],
  },
];

async function cli(gateway: ToolGateway, args: string[]) {
  return runMcpCli(args, { gateway, fs, cwd: '/', stdin: '' });
}

describe('mcp list with page-scoped servers', () => {
  it('prints the page identity and tool names for a page server', async () => {
    const result = await cli(new McpToolGateway(states), ['list']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('webmcp:tab7');
    expect(result.stdout).toContain('tab 7');
    expect(result.stdout).toContain('Video page');
    expect(result.stdout).toContain('https://example.test/video');
    expect(result.stdout).toContain('video_info, video_comments');
    // Other servers keep the compact one-line form.
    expect(result.stdout).toContain('external-1');
  });

  it('includes page metadata and tool names in --json', async () => {
    const result = await cli(new McpToolGateway(states), ['list', '--json']);
    const payload = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    const page = payload.find((entry) => entry.id === 'webmcp:tab7');

    expect(page).toMatchObject({
      page: {
        tabId: 7,
        url: 'https://example.test/video',
        title: 'Video page',
      },
      tools: 2,
      toolNames: ['video_info', 'video_comments'],
    });
  });

  it('prints the page header when expanding a page server', async () => {
    const result = await cli(new McpToolGateway(states), ['tools', 'webmcp:tab7']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('tab 7');
    expect(result.stdout).toContain('Video page');
    expect(result.stdout).toContain('video_info');
  });
});

/**
 * A row the model cannot act on must say why.
 *
 * A real support report stalled here: `ext:obkobbon… disconnected 0` was the
 * whole story in `mcp list`, because the reason only existed in `--json`. The
 * read that would have fixed it in one step — "the provider never answered the
 * probe" — was invisible.
 */
describe('mcp list diagnostics', () => {
  const brokenStates: McpServerState[] = [
    {
      info: {
        id: 'ext:obkobbonakfdjloobfkkamfpdmeifaga',
        name: 'Extension obkobbon',
        description: 'Extension provider over the runtime MCP transport',
        transport: 'extension',
        builtin: false,
        enabled: true,
      },
      status: 'error',
      tools: [],
      error: 'Extension is not installed, or it does not expose an agent endpoint.',
    },
    {
      info: {
        id: 'external-1',
        name: 'ScriptHub',
        description: '',
        transport: 'http-stream',
        builtin: false,
        enabled: true,
      },
      status: 'connected',
      tools: [{ name: 'run_script', description: 'Run', inputSchema: { type: 'object' } }],
      // A stale reason from an earlier attempt must not outlive the connection.
      error: 'connect ECONNREFUSED',
    },
  ];

  it('prints the failure reason next to a server that is not connected', async () => {
    const result = await cli(new McpToolGateway(brokenStates), ['list']);

    expect(result.stdout).toContain('ext:obkobbonakfdjloobfkkamfpdmeifaga');
    expect(result.stdout).toContain('not installed');
    // The connected row keeps its compact single line.
    expect(result.stdout).not.toContain('ECONNREFUSED');
  });
});
