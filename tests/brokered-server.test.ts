// @vitest-environment jsdom
/**
 * The host's mirror of a worker-owned tool server must be callable by the name
 * the CLI uses.
 *
 * Regression: `mcp list` / `mcp describe` read the catalog (CLI names) and looked
 * healthy, but `mcp call webmcp:tab123.video_info` failed with "has no local
 * executor" — the proxy only keyed its AI tools by the flat name
 * (`webmcp_tab123_video_info`), so `McpRegistry.getTool` found nothing to invoke.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_MARKER } from '@/lib/platform/runtime-bridge';
import { BrokeredMcpServer } from '@/lib/mcp/brokered-server';
import type { BrokeredServer } from '@/lib/platform/runtime-bridge';

const sendMessage = vi.fn<(message: Record<string, unknown>) => Promise<unknown>>();

beforeEach(() => {
  sendMessage.mockReset();
  sendMessage.mockImplementation(async () => ({
    ok: true,
    value: { content: [{ type: 'text', text: 'result' }] },
  }));
  vi.stubGlobal('chrome', {
    runtime: { id: 'test-extension', sendMessage },
  });
});

const pageServer: BrokeredServer = {
  info: {
    id: 'webmcp:tab7',
    name: 'WebMCP',
    description: 'page',
    transport: 'webmcp',
    builtin: true,
    enabled: true,
    page: { tabId: 7, url: 'https://example.test', title: 'Example' },
  },
  status: 'connected',
  tools: [
    {
      name: 'video_info',
      aiName: 'webmcp_tab7_video_info',
      description: 'Read the page',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
};

describe('BrokeredMcpServer tool resolution', () => {
  it('resolves the short CLI name even though the AI tool uses the flat name', () => {
    const server = new BrokeredMcpServer(pageServer);
    expect(Object.keys(server.getAITools())).toEqual(['webmcp_tab7_video_info']);
    expect(server.getTool('video_info')).toBeDefined();
    expect(server.getTool('webmcp_tab7_video_info')).toBeDefined();
    expect(server.getTool('nope')).toBeUndefined();
  });

  it('is callable through the shell gateway, which is where the error surfaced', async () => {
    const { mcpRegistry } = await import('@/lib/mcp/registry');
    const { createToolGateway } = await import('@/lib/tools/gateway');
    const server = new BrokeredMcpServer(pageServer);
    mcpRegistry.register(server);
    try {
      // This is exactly `mcp call webmcp:tab7.video_info`: the gateway asks the
      // registry for the tool by its CLI name and needs an executor back.
      const result = await createToolGateway().invoke('webmcp:tab7', 'video_info', {});
      expect(result.content[0]).toMatchObject({ type: 'text', text: 'result' });
    } finally {
      mcpRegistry.unregister('webmcp:tab7');
    }
  });

  it('invokes the worker with the CLI name it can resolve', async () => {
    const server = new BrokeredMcpServer(pageServer);
    const tool = server.getTool('video_info')!;
    await (tool.execute as (input: unknown, options: unknown) => Promise<unknown>)(
      { query: 'x' },
      {},
    );

    const invoke = sendMessage.mock.calls
      .map(([message]) => message as Record<string, unknown>)
      .find((message) => message[BRIDGE_MARKER] === 'tools:invoke');
    expect(invoke).toMatchObject({
      serverId: 'webmcp:tab7',
      // The worker's registry resolves page tools by their short name.
      toolName: 'video_info',
      params: { query: 'x' },
    });
  });
});
