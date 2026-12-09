/**
 * What a call prints, and how a caller reads it without guessing.
 *
 * The incident: a model ran `mcp call page_read --json` first (the envelope
 * form), then switched to `--raw` (the tool's own text) and kept unwrapping the
 * envelope that was no longer there. Six `TypeError`s, four `head -c` calls, and
 * one `Object.keys` before it found the data it already had.
 *
 * Two answers, pinned here:
 *  - the default output and `--raw` are the same thing: the tool's own text.
 *    `--json` is the only form that wraps it;
 *  - `--peek N` gives the first N characters without cutting a document in half.
 */

import { describe, expect, it } from 'vitest';
import { runMcpCli, type McpCliFs } from '@/lib/shell/mcp-cli';
import type {
  NormalizedToolResult,
  ToolGateway,
  ToolServerSummary,
  ToolSummary,
} from '@/lib/tools/gateway';
import { pickServer, pickTool } from '@/lib/tools/resolve';

/** The text a page tool actually returns: one JSON object, no envelope. */
const PAGE_JSON = JSON.stringify({
  url: 'https://example.test/',
  title: 'Example',
  markdown: '# Hello\n\n世界',
  limit: { totalChars: 16, returnedChars: 16, offset: 0, truncated: false },
});

const RESULT: NormalizedToolResult = {
  content: [{ type: 'text', text: PAGE_JSON }],
  isError: false,
};

function createGateway(result: NormalizedToolResult = RESULT): ToolGateway {
  const server: ToolServerSummary = {
    id: 'page-interact',
    name: 'Page Interaction',
    status: 'connected',
    enabled: true,
    builtin: true,
    toolCount: 1,
  };
  const tool: ToolSummary = {
    name: 'page_read',
    description: 'Read the page as Markdown',
    returns: 'json {url, title, markdown, limit{truncated}}',
    inputSchema: { type: 'object', properties: {} },
  };
  return {
    listServers: () => [server],
    listTools: () => [tool],
    resolveServer: (query) => pickServer([server], query, () => server.id),
    resolveTool: (serverId, query) => pickTool([tool], serverId, query),
    invoke: async () => result,
  };
}

function createFs(): McpCliFs {
  return {
    resolvePath: (_base, path) => path,
    mkdir: async () => undefined,
    writeFile: async () => undefined,
  };
}

async function cli(args: string[], result: NormalizedToolResult = RESULT) {
  return runMcpCli(args, { gateway: createGateway(result), fs: createFs(), cwd: '/', stdin: '' });
}

describe('mcp call output', () => {
  it('prints the tool’s own text by default', async () => {
    const result = await cli(['call', 'page_read', '{}']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(PAGE_JSON);
    // Parsed as JSON directly — no envelope to strip.
    expect(JSON.parse(result.stdout).markdown).toContain('# Hello');
  });

  it('prints exactly the same thing with --raw', async () => {
    // The two forms were documented as different and are not; a caller that
    // learned one and used the other is the failure this guards.
    const plain = await cli(['call', 'page_read', '{}']);
    const raw = await cli(['call', 'page_read', '{}', '--raw']);

    expect(raw.stdout).toBe(plain.stdout);
  });

  it('wraps only for --json, which is the debugging form', async () => {
    const result = await cli(['call', 'page_read', '{}', '--json']);
    const envelope = JSON.parse(result.stdout);

    expect(envelope.isError).toBe(false);
    expect(JSON.parse(envelope.content[0].text).markdown).toContain('# Hello');
  });
});

describe('mcp call --peek', () => {
  it('prints the first N characters and says how many remain', async () => {
    const result = await cli(['call', 'page_read', '{}', '--peek', '10']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(PAGE_JSON.slice(0, 10));
    expect(result.stderr).toContain(`peeked 10 of ${PAGE_JSON.length} characters`);
  });

  it('counts characters, not UTF-16 units, so an emoji survives', async () => {
    // A surrogate pair is two UTF-16 units and one character. Clipping by
    // `slice()` would cut it in half and hand back a lone surrogate, which is
    // what `head -c` does to multi-byte characters for the same reason.
    const emoji = 'a\u{1F600}b';
    const result = await cli(
      ['call', 'page_read', '{}', '--peek', '2'],
      { content: [{ type: 'text', text: emoji }], isError: false },
    );

    expect(result.stdout.trim()).toBe('a\u{1F600}');
    expect(Array.from(result.stdout.trim())).toHaveLength(2);
  });

  it('stays quiet when nothing was cut', async () => {
    const result = await cli(['call', 'page_read', '{}', '--peek', '100000']);

    expect(result.stdout.trim()).toBe(PAGE_JSON);
    expect(result.stderr).toBe('');
  });

  it('rejects a non-positive count', async () => {
    const result = await cli(['call', 'page_read', '{}', '--peek', 'abc']);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('--peek expects a positive number');
  });

  it('refuses to be combined with --output', async () => {
    const result = await cli(['call', 'page_read', '{}', '--peek', '10', '--output', 'p.json']);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('use --peek or --output, not both');
  });
});

describe('mcp describe', () => {
  it('prints the return shape above the schema', async () => {
    const result = await cli(['describe', 'page_read']);
    const described = JSON.parse(result.stdout) as { returns?: string; inputSchema: unknown };

    expect(described.returns).toContain('markdown');
    expect(described.returns).toContain('limit{truncated}');
  });

  it('says nothing about returns when the server does not declare it', async () => {
    const gateway = createGateway();
    const tool = gateway.listTools('page-interact')[0]!;
    const { returns: _ignored, ...withoutReturns } = tool;
    const result = await runMcpCli(['describe', 'page_read'], {
      gateway: { ...gateway, listTools: () => [withoutReturns], resolveTool: () => withoutReturns },
      fs: createFs(),
      cwd: '/',
      stdin: '',
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).not.toHaveProperty('returns');
  });
});
