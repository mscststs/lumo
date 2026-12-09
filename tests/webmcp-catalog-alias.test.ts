/**
 * History conversion keeps working across the page-server split.
 *
 * Stored tool calls were written with the flat name
 * (`webmcp_tab7_video_info`), while the page server now exposes the short name
 * (`video_info`) to the CLI and prompt. The conversion catalogue has to know
 * both, otherwise an old conversation collapses to "tool no longer available".
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcpRegistry } from '@/lib/mcp/registry';
import { buildToolCatalog } from '@/lib/tools/catalog';
import { WebMcpPageServer, webMcpFlatToolName, webMcpServerId } from '@/lib/mcp/webmcp-server';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('WebMCP catalogue aliases', () => {
  it('registers both the short CLI name and the flat history name', () => {
    const server = new WebMcpPageServer({
      tabId: 7,
      title: 'Video',
      url: 'https://example.test/video',
      lastUpdated: Date.now(),
      tools: [
        {
          name: 'video_info',
          description: 'Read video info',
          inputSchema: { type: 'object' },
        },
      ],
    });

    vi.spyOn(mcpRegistry, 'getAllStates').mockReturnValue([
      {
        info: server.getInfo(),
        status: 'connected',
        tools: server.getTools(),
      },
    ]);
    vi.spyOn(mcpRegistry, 'getServer').mockReturnValue(server);

    const catalog = buildToolCatalog();

    expect(catalog.has('video_info')).toBe(true);
    expect(catalog.has(webMcpFlatToolName(7, 'video_info'))).toBe(true);
    expect(catalog.get(webMcpFlatToolName(7, 'video_info'))?.name).toBe(
      webMcpFlatToolName(7, 'video_info'),
    );
    // The page identity is on the server, not duplicated into every tool name.
    expect(server.getInfo().id).toBe(webMcpServerId(7));
  });

  it('resolves the short CLI name through the registry', () => {
    const server = new WebMcpPageServer({
      tabId: 7,
      title: 'Video',
      url: 'https://example.test/video',
      lastUpdated: Date.now(),
      tools: [
        {
          name: 'video_info',
          description: 'Read video info',
          inputSchema: { type: 'object' },
        },
      ],
    });

    mcpRegistry.register(server);
    try {
      expect(mcpRegistry.getTool(webMcpServerId(7), 'video_info')).toBeDefined();
      expect(
        mcpRegistry.getTool(webMcpServerId(7), webMcpFlatToolName(7, 'video_info')),
      ).toBeDefined();
    } finally {
      mcpRegistry.unregister(webMcpServerId(7));
    }
  });
});

describe('WebMCP page tools follow the tab scope', () => {
  const state = {
    tabId: 7,
    title: 'Video',
    url: 'https://example.test/video',
    lastUpdated: Date.now(),
    tools: [
      {
        name: 'video_info',
        description: 'Read video info',
        inputSchema: { type: 'object' },
      },
    ],
  };

  it('offers a page tool only to a turn about that tab', () => {
    const server = new WebMcpPageServer(state);
    const flat = webMcpFlatToolName(7, 'video_info');

    // Window scope: no bound tab, so every page tool is fair game.
    expect(Object.keys(server.getAITools())).toContain(flat);
    // The tab this conversation belongs to.
    expect(Object.keys(server.getAITools({ tabId: 7 }))).toContain(flat);
    // Another tab's conversation must not be offered this page's tools.
    expect(server.getAITools({ tabId: 8 })).toEqual({});
    expect(server.getTool(flat, { tabId: 8 })).toBeUndefined();
    expect(server.getTool('video_info', { tabId: 7 })?.description).toContain('WebMCP');
  });
});
