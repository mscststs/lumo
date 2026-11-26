/**
 * WebMCP page-server lifecycle.
 *
 * Session storage is the only source of truth: a tab with tools is one MCP
 * server, a tab that loses them is gone. These tests pin that translation so a
 * page can never get stuck as a connected server after navigation or close.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WebMcpServerManager,
  webMcpServerId,
  type WebMcpServerRegistry,
} from '@/lib/mcp/webmcp-server';
import { WEBMCP_SESSION_KEY } from '@/lib/mcp/webmcp-messages';
import type { IMcpServer, WebMcpTabState } from '@/lib/mcp/types';

type StorageListener = (
  changes: Record<string, { newValue?: unknown }>,
  areaName: string,
) => void;

function makeRegistry(): WebMcpServerRegistry & {
  servers: Map<string, IMcpServer>;
  notifications: number;
} {
  const servers = new Map<string, IMcpServer>();
  const registry = {
    servers,
    notifications: 0,
    register(server: IMcpServer) {
      servers.set(server.getInfo().id, server);
    },
    unregister(id: string) {
      servers.delete(id);
    },
    notifyChange() {
      registry.notifications += 1;
    },
  };
  return registry;
}

function makeChrome(initial: WebMcpTabState[]) {
  const listeners: StorageListener[] = [];
  let states = initial;
  const api = {
    storage: {
      session: {
        get: vi.fn(async () => ({ [WEBMCP_SESSION_KEY]: states })),
      },
      onChanged: {
        addListener: (listener: StorageListener) => listeners.push(listener),
        removeListener: (listener: StorageListener) => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        },
      },
    },
  };
  return {
    api,
    listeners,
    setStates(next: WebMcpTabState[]) {
      states = next;
      const event = { [WEBMCP_SESSION_KEY]: { newValue: next } };
      for (const listener of [...listeners]) listener(event, 'session');
    },
  };
}

function tabState(
  tabId: number,
  tools: string[],
  title = `Page ${tabId}`,
): WebMcpTabState {
  return {
    tabId,
    title,
    url: `https://example.test/${tabId}`,
    lastUpdated: Date.now(),
    tools: tools.map((name) => ({
      name,
      description: `${name} description`,
      inputSchema: { type: 'object' },
    })),
  };
}

let harness: ReturnType<typeof makeChrome>;
let registry: ReturnType<typeof makeRegistry>;

beforeEach(() => {
  harness = makeChrome([]);
  registry = makeRegistry();
  vi.stubGlobal('chrome', harness.api);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('WebMCP server manager', () => {
  it('registers one server per tab that reports tools, and skips empty tabs', async () => {
    harness = makeChrome([
      tabState(1, ['video_info', 'comments']),
      tabState(2, []),
      tabState(3, ['search']),
    ]);
    vi.stubGlobal('chrome', harness.api);

    const manager = new WebMcpServerManager(registry);
    await manager.start();

    expect([...registry.servers.keys()].sort()).toEqual([
      webMcpServerId(1),
      webMcpServerId(3),
    ]);
    const first = registry.servers.get(webMcpServerId(1));
    expect(first?.getTools().map((tool) => tool.name)).toEqual([
      'video_info',
      'comments',
    ]);
    expect(first?.getInfo().page).toEqual({
      tabId: 1,
      url: 'https://example.test/1',
      title: 'Page 1',
    });

    await manager.stop();
  });

  it('updates an existing page server in place when its tools change', async () => {
    harness = makeChrome([tabState(1, ['video_info'])]);
    vi.stubGlobal('chrome', harness.api);

    const manager = new WebMcpServerManager(registry);
    await manager.start();
    const server = registry.servers.get(webMcpServerId(1));
    expect(server?.getTools().map((tool) => tool.name)).toEqual(['video_info']);

    harness.setStates([tabState(1, ['video_info', 'subtitles'], 'Renamed')]);

    expect(registry.servers.get(webMcpServerId(1))).toBe(server);
    expect(server?.getTools().map((tool) => tool.name)).toEqual([
      'video_info',
      'subtitles',
    ]);
    expect(server?.getInfo().page?.title).toBe('Renamed');

    await manager.stop();
  });

  it('unregisters a page server when its state disappears', async () => {
    harness = makeChrome([tabState(1, ['video_info']), tabState(2, ['search'])]);
    vi.stubGlobal('chrome', harness.api);

    const manager = new WebMcpServerManager(registry);
    await manager.start();
    expect(registry.servers.size).toBe(2);

    harness.setStates([tabState(2, ['search'])]);

    expect(registry.servers.has(webMcpServerId(1))).toBe(false);
    expect(registry.servers.has(webMcpServerId(2))).toBe(true);

    await manager.stop();
  });

  it('removes every page server and its listener when stopped', async () => {
    harness = makeChrome([tabState(1, ['video_info'])]);
    vi.stubGlobal('chrome', harness.api);

    const manager = new WebMcpServerManager(registry);
    await manager.start();
    expect(registry.servers.size).toBe(1);

    await manager.stop();

    expect(registry.servers.size).toBe(0);
    expect(harness.listeners).toHaveLength(0);
  });

  it('ignores session-storage changes from other areas or keys', async () => {
    harness = makeChrome([tabState(1, ['video_info'])]);
    vi.stubGlobal('chrome', harness.api);

    const manager = new WebMcpServerManager(registry);
    await manager.start();

    for (const listener of [...harness.listeners]) {
      listener({ otherKey: { newValue: [] } }, 'session');
      listener({ [WEBMCP_SESSION_KEY]: { newValue: [] } }, 'local');
    }
    expect(registry.servers.size).toBe(1);

    await manager.stop();
  });
});
