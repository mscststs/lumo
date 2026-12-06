/**
 * @vitest-environment jsdom
 *
 * WebMCP background re-scan contract.
 *
 * The background used to clear a tab's tools on `loading` and then wait for the
 * page to volunteer a new report. A page that registers tools after load — or an
 * SPA that registers them only after client-side navigation — left the tab
 * showing the empty state forever. `complete` now asks the page once more.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WEBMCP_SESSION_KEY } from '@/lib/mcp/webmcp-messages';

type UpdatedListener = (
  tabId: number,
  changeInfo: { status?: string },
) => void;
type RuntimeListener = (
  message: unknown,
  sender: unknown,
  respond: (response?: unknown) => void,
) => boolean | void;

const mocks = vi.hoisted(() => ({
  getMcpSettings: vi.fn(),
}));

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getMcpSettings: mocks.getMcpSettings,
    setMcpSettings: vi.fn(async () => {}),
  },
}));

interface ChromeApi {
  runtime: {
    onMessage: { addListener: (listener: RuntimeListener) => void };
  };
  storage: {
    session: { set: (value: Record<string, unknown>) => Promise<void> };
    onChanged: { addListener: () => void };
  };
  tabs: {
    onRemoved: { addListener: () => void };
    onUpdated: { addListener: (listener: UpdatedListener) => void };
    query: () => Promise<unknown[]>;
    sendMessage: (tabId: number, message: unknown) => Promise<unknown>;
  };
  scripting: {
    registerContentScripts: ReturnType<typeof vi.fn>;
    unregisterContentScripts: ReturnType<typeof vi.fn>;
    executeScript: ReturnType<typeof vi.fn>;
  };
}

interface ChromeHarness {
  api: ChromeApi;
  updated: UpdatedListener[];
  runtime: RuntimeListener[];
  sent: Array<{ tabId: number; message: unknown }>;
  sessionWrites: Array<Record<string, unknown>>;
}

function makeChrome(): ChromeHarness {
  const updated: UpdatedListener[] = [];
  const runtime: RuntimeListener[] = [];
  const sent: Array<{ tabId: number; message: unknown }> = [];
  const sessionWrites: Array<Record<string, unknown>> = [];

  const api: ChromeApi = {
    runtime: {
      onMessage: {
        addListener: (listener: RuntimeListener) => runtime.push(listener),
      },
    },
    storage: {
      session: {
        set: async (value: Record<string, unknown>) => {
          sessionWrites.push(value);
        },
      },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      onRemoved: { addListener: () => {} },
      onUpdated: { addListener: (listener: UpdatedListener) => updated.push(listener) },
      query: async () => [],
      sendMessage: async (tabId: number, message: unknown) => {
        sent.push({ tabId, message });
        return { ok: true };
      },
    },
    scripting: {
      registerContentScripts: vi.fn(async () => {}),
      unregisterContentScripts: vi.fn(async () => {}),
      executeScript: vi.fn(async () => []),
    },
  };

  return { api, updated, runtime, sent, sessionWrites };
}

async function initManager(enabled: boolean): Promise<ChromeHarness> {
  vi.resetModules();
  mocks.getMcpSettings.mockResolvedValue({ webmcpEnabled: enabled });
  const harness = makeChrome();
  vi.stubGlobal('chrome', harness.api);

  const { initWebMcpManager } = await import('@/lib/mcp/webmcp-manager');
  initWebMcpManager();

  if (enabled) {
    await vi.waitFor(() => {
      expect(harness.api.scripting.registerContentScripts).toHaveBeenCalled();
    });
  } else {
    await flush();
  }

  return harness;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function lastTabStates(
  writes: Array<Record<string, unknown>>,
): unknown {
  const last = writes[writes.length - 1];
  return last?.[WEBMCP_SESSION_KEY];
}

let harness: ChromeHarness | null = null;

beforeEach(() => {
  mocks.getMcpSettings.mockReset();
});

afterEach(() => {
  harness = null;
  vi.unstubAllGlobals();
});

describe('tab lifecycle re-scan', () => {
  it('requests a fresh report when the tab finishes loading', async () => {
    harness = await initManager(true);

    harness.updated[0]?.(42, { status: 'complete' });
    await flush();

    expect(harness.sent).toContainEqual({
      tabId: 42,
      message: { type: 'webmcp:request-tools' },
    });
  });

  it('does not message tabs while the feature is disabled', async () => {
    harness = await initManager(false);

    harness.updated[0]?.(42, { status: 'complete' });
    await flush();

    expect(harness.sent).toEqual([]);
  });

  it('clears stale tools on loading and re-requests on complete', async () => {
    harness = await initManager(true);

    harness.runtime[0]?.(
      {
        type: 'webmcp:tools-report',
        tools: [{ name: 'old', description: '', inputSchema: { type: 'object' } }],
        pageTitle: 'Video',
        pageUrl: 'https://example.test/video',
      },
      { tab: { id: 42, title: 'Video', url: 'https://example.test/video' } },
      () => {},
    );
    await flush();
    expect(lastTabStates(harness.sessionWrites)).toMatchObject([
      { tabId: 42, tools: [{ name: 'old' }] },
    ]);

    harness.updated[0]?.(42, { status: 'loading' });
    await flush();
    expect(lastTabStates(harness.sessionWrites)).toEqual([]);

    harness.updated[0]?.(42, { status: 'complete' });
    await flush();
    expect(harness.sent).toContainEqual({
      tabId: 42,
      message: { type: 'webmcp:request-tools' },
    });
  });
});
