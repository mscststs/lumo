/**
 * WebMCP page-scoped server contract.
 *
 * A page tool's schema belongs to the page, so the extension cannot simply add a
 * parameter: the page would either reject it or receive an unknown argument. The
 * rule these tests pin is twofold — add `timeoutMs` only when the page declares
 * no budget of its own, and strip ours again before forwarding, while the page's
 * own `timeout`/`timeoutMs` is passed through untouched and doubles as the
 * budget.
 *
 * They also pin the two-name layer: `getTools()` exposes the short name the CLI
 * and prompt use, while `getAITools()` keeps the globally unique flat name that
 * flat tool mode and stored history depend on.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnyTool, WebMcpTabState } from '@/lib/mcp/types';
import {
  WebMcpPageServer,
  webMcpFlatToolName,
  webMcpServerId,
} from '@/lib/mcp/webmcp-server';
import { WEBMCP_DEFAULT_TIMEOUT_MS } from '@/lib/mcp/webmcp-timeout';

const TAB_ID = 7;

/** Reach the JSON Schema out of the AI SDK's `jsonSchema()` wrapper. */
function schemaOf(tool: AnyTool): { properties?: Record<string, unknown> } {
  const raw = tool.inputSchema as { jsonSchema?: unknown; schema?: unknown };
  return (raw.jsonSchema ?? raw.schema ?? raw) as { properties?: Record<string, unknown> };
}

let sent: Array<{ tabId: number; message: Record<string, unknown> }>;

beforeEach(() => {
  sent = [];
  (globalThis as any).chrome = {
    tabs: {
      sendMessage: vi.fn((tabId: number, message: Record<string, unknown>) => {
        sent.push({ tabId, message });
        return Promise.resolve({ success: true, result: '{"content":[]}' });
      }),
    },
  };
});

afterEach(() => {
  delete (globalThis as any).chrome;
});

function stateFor(
  toolName: string,
  inputSchema: Record<string, unknown>,
): WebMcpTabState {
  return {
    tabId: TAB_ID,
    title: 'Admin',
    url: 'https://example.test/admin',
    lastUpdated: Date.now(),
    tools: [{ name: toolName, description: 'Export data', inputSchema }],
  };
}

function toolsFor(
  toolName: string,
  inputSchema: Record<string, unknown>,
): Record<string, AnyTool> {
  return new WebMcpPageServer(stateFor(toolName, inputSchema)).getAITools();
}

describe('WebMCP schema and budget', () => {
  it('adds a timeout field when the page declares none, and strips it before forwarding', async () => {
    const tools = toolsFor('export', { type: 'object', properties: {} });
    const tool = tools[webMcpFlatToolName(TAB_ID, 'export')]!;

    expect(schemaOf(tool).properties).toHaveProperty('timeoutMs');

    await tool.execute!({ timeoutMs: 90_000 }, {} as never);

    expect(sent[0]).toMatchObject({
      tabId: TAB_ID,
      message: {
        type: 'webmcp:execute-tool',
        toolName: 'export',
        // Structured clone, not JSON: the page hands this straight to the
        // native `executeTool(descriptor, object)`.
        args: {},
        timeoutMs: 90_000,
      },
    });
  });

  it("forwards a page-owned timeout untouched and uses it as the budget", async () => {
    const tools = toolsFor('export', {
      type: 'object',
      properties: { timeout: { type: 'number' } },
    });
    const tool = tools[webMcpFlatToolName(TAB_ID, 'export')]!;

    const properties = schemaOf(tool).properties ?? {};
    expect(properties).toHaveProperty('timeout');
    expect(properties).not.toHaveProperty('timeoutMs');

    await tool.execute!({ timeout: 60_000 }, {} as never);

    expect(sent[0]).toMatchObject({
      message: {
        args: { timeout: 60_000 },
        timeoutMs: 60_000,
      },
    });
  });

  it('falls back to the default budget when no argument names one', async () => {
    const tools = toolsFor('export', { type: 'object', properties: {} });
    const tool = tools[webMcpFlatToolName(TAB_ID, 'export')]!;

    await tool.execute!({}, {} as never);

    expect(sent[0]!.message.timeoutMs).toBe(WEBMCP_DEFAULT_TIMEOUT_MS);
  });
});

describe('WebMCP page identity and naming', () => {
  it('identifies the server by tab and carries the page context', () => {
    const server = new WebMcpPageServer(stateFor('export', { type: 'object' }));
    const info = server.getInfo();

    expect(info.id).toBe(webMcpServerId(TAB_ID));
    expect(info.id).toBe(`webmcp:tab${TAB_ID}`);
    expect(info.page).toEqual({
      tabId: TAB_ID,
      url: 'https://example.test/admin',
      title: 'Admin',
    });
    expect(info.description).toContain('https://example.test/admin');
  });

  it('exposes short names to the CLI and flat names to the AI tool set', () => {
    const server = new WebMcpPageServer(stateFor('export', { type: 'object' }));

    expect(server.getTools()).toEqual([
      {
        name: 'export',
        description: 'Export data',
        inputSchema: { type: 'object' },
      },
    ]);

    const flatName = webMcpFlatToolName(TAB_ID, 'export');
    const aiTools = server.getAITools();
    expect(Object.keys(aiTools)).toEqual([flatName]);

    // `mcp call webmcp:tab7.export` resolves through the short name.
    expect(server.getTool('export')).toMatchObject({
      description: aiTools[flatName]!.description,
    });
    // Accepting the flat name too keeps old callers and history working.
    expect(server.getTool(flatName)).toMatchObject({
      description: aiTools[flatName]!.description,
    });
  });

  it('normalises a JSON-string schema returned by the native page API', () => {
    const server = new WebMcpPageServer({
      ...stateFor('export', {}),
      tools: [
        {
          name: 'export',
          description: '',
          inputSchema:
            '{"type":"object","properties":{"x":{"type":"number"}}}' as unknown as Record<
              string,
              unknown
            >,
        },
      ],
    });

    expect(server.getTools()[0]!.inputSchema).toEqual({
      type: 'object',
      properties: { x: { type: 'number' } },
    });
  });
});
