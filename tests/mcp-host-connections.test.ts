/**
 * The host must open the sessions it owns.
 *
 * Regression this pins: turns run in the offscreen host, whose registry mirrors
 * the worker's built-ins and page servers from `tools:catalog` and registers
 * every other server from settings — but nothing ever called `connect()`. An
 * extension provider therefore appeared in `mcp list` as `disconnected 0`, under
 * its fallback name (`Extension obkobbon…`, the descriptor only arrives with a
 * successful probe), and its tools were missing from the model's tool set while
 * the settings page happily reported "9 tools".
 *
 * The contract is derived from `lib/mcp/execution-owner.ts`: what the worker
 * exports, the host mirrors; everything else the host connects itself.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMcpServer, McpServerStatus, McpTransportType } from '@/lib/mcp/types';

const mocks = vi.hoisted(() => ({
  getMcpSettings: vi.fn(),
  externalConnect: vi.fn(),
  extensionConnect: vi.fn(),
}));

/**
 * One provider id per test: `initExtensionProviders` owns a module-level map and
 * registers each provider id once per process, so reusing an id across tests
 * would silently register nothing the second time.
 */
function hostSettings(extensionId: string) {
  return {
    servers: [
      {
        id: 'external-1',
        name: 'ScriptHub',
        description: '',
        transport: 'http-stream' as const,
        url: 'https://example.test/mcp',
        enabled: true,
      },
    ],
    extensionProviders: [{ id: extensionId, enabled: true }],
    webmcpEnabled: false,
    disabledBuiltins: [],
  };
}

vi.mock('@/lib/platform/storage', () => ({
  storage: { getMcpSettings: mocks.getMcpSettings, setMcpSettings: async () => {} },
}));

vi.mock('@/lib/files/storage', () => ({
  fileStorage: {
    migrateLegacyShellArtifacts: async () => {},
    pruneTempFiles: async () => {},
  },
}));

/** An extension provider that answers a probe by connecting. */
vi.mock('@/lib/mcp/extension-server', () => ({
  ExtensionMcpServer: class {
    private status: McpServerStatus = 'disconnected';
    constructor(private config: { id: string; enabled: boolean }) {}
    getInfo() {
      return {
        id: `ext:${this.config.id}`,
        name: 'Lumo Userscripts',
        description: 'extension provider',
        transport: 'extension' as const,
        builtin: false,
        enabled: this.config.enabled,
      };
    }
    getStatus() {
      return this.status;
    }
    getTools() {
      return [];
    }
    getAITools() {
      return {};
    }
    getError() {
      return undefined;
    }
    async connect() {
      mocks.extensionConnect();
      this.status = 'connected';
    }
    async disconnect() {
      this.status = 'disconnected';
    }
  },
}));

vi.mock('@/lib/mcp/external-server', () => ({
  ExternalMcpServer: class {
    private status: McpServerStatus = 'disconnected';
    constructor(private config: { id: string; name: string; transport: string; enabled: boolean }) {}
    getInfo() {
      return {
        id: this.config.id,
        name: this.config.name,
        description: '',
        transport: this.config.transport as 'http-stream',
        builtin: false,
        enabled: this.config.enabled,
      };
    }
    getStatus() {
      return this.status;
    }
    getTools() {
      return [];
    }
    getAITools() {
      return {};
    }
    getError() {
      return undefined;
    }
    async connect() {
      mocks.externalConnect();
      this.status = 'connected';
    }
    async disconnect() {
      this.status = 'disconnected';
    }
  },
  hasAuthorizationHeader: () => false,
}));

vi.stubGlobal('chrome', {
  storage: { onChanged: { addListener: () => {}, removeListener: () => {} } },
});

const { connectOwnedServers, initMcpRegistry, startMcpRuntime, useBrokeredBuiltins } = await import(
  '@/lib/mcp/index'
);
const { mcpRegistry } = await import('@/lib/mcp/registry');

/** Let already-resolved promises (and their continuations) run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

interface FakeOptions {
  id: string;
  transport: McpTransportType;
  enabled?: boolean;
  /** Start every pass from a failed state, to prove retries happen. */
  status?: McpServerStatus;
  /** Keep failing, the way a provider that is not installed does. */
  connectFails?: boolean;
}

const registered: string[] = [];

/** A server whose connect() records itself and reaches `connected`. */
function fakeServer(options: FakeOptions) {
  const state = { status: options.status ?? ('disconnected' as McpServerStatus) };
  const connect = vi.fn(async () => {
    state.status = options.connectFails ? 'error' : 'connected';
  });
  const server: IMcpServer = {
    getInfo: () => ({
      id: options.id,
      name: options.id,
      description: '',
      transport: options.transport,
      builtin: false,
      enabled: options.enabled ?? true,
    }),
    connect,
    disconnect: async () => {
      state.status = 'disconnected';
    },
    getStatus: () => state.status,
    getTools: () => [],
    getAITools: () => ({}),
    getError: () => undefined,
  };
  registered.push(options.id);
  mcpRegistry.register(server);
  return { server, connect, state };
}

beforeEach(() => {
  mocks.getMcpSettings.mockResolvedValue(structuredClone(hostSettings('obkobbonakfdjloobfkkamfpdmeifaga')));
  mocks.externalConnect.mockClear();
  mocks.extensionConnect.mockClear();
});

afterEach(() => {
  for (const id of registered.splice(0)) mcpRegistry.unregister(id);
  // Restore "this context executes everything" so one test cannot leak the
  // brokered filter into the next.
  useBrokeredBuiltins(null);
});

describe('connectOwnedServers', () => {
  it('opens a session for every transport the host executes, and none for a worker mirror', async () => {
    useBrokeredBuiltins(async () => []);
    const extension = fakeServer({ id: 'ext:abc', transport: 'extension' });
    const http = fakeServer({ id: 'external-1', transport: 'http-stream' });
    const page = fakeServer({ id: 'webmcp:tab1', transport: 'webmcp' });
    const builtin = fakeServer({ id: 'browser', transport: 'builtin' });

    await connectOwnedServers();

    expect(extension.connect).toHaveBeenCalledTimes(1);
    expect(http.connect).toHaveBeenCalledTimes(1);
    // Mirrored: the worker already holds these sessions.
    expect(page.connect).not.toHaveBeenCalled();
    expect(builtin.connect).not.toHaveBeenCalled();
  });

  it('connects everything in a context that executes the built-ins itself', async () => {
    useBrokeredBuiltins(null);
    const builtin = fakeServer({ id: 'browser', transport: 'builtin' });
    const extension = fakeServer({ id: 'ext:abc', transport: 'extension' });

    await connectOwnedServers();

    expect(builtin.connect).toHaveBeenCalledTimes(1);
    expect(extension.connect).toHaveBeenCalledTimes(1);
  });

  it('is idempotent: a live session is skipped, a failed one is retried', async () => {
    useBrokeredBuiltins(async () => []);
    const live = fakeServer({ id: 'ext:live', transport: 'extension' });
    const stalled = fakeServer({
      id: 'ext:stalled',
      transport: 'extension',
      status: 'error',
      connectFails: true,
    });

    await connectOwnedServers();
    await connectOwnedServers();

    expect(live.connect).toHaveBeenCalledTimes(1);
    expect(stalled.connect).toHaveBeenCalledTimes(2);
  });

  it('leaves disabled servers alone', async () => {
    useBrokeredBuiltins(async () => []);
    const disabled = fakeServer({ id: 'ext:off', transport: 'extension', enabled: false });

    await connectOwnedServers();

    expect(disabled.connect).not.toHaveBeenCalled();
  });
});

describe('startMcpRuntime', () => {
  it('registers from settings and connects the providers the catalog does not carry', async () => {
    // The host: the worker exports its own transports as a catalog.
    useBrokeredBuiltins(async () => [
      {
        info: {
          id: 'browser',
          name: 'Browser',
          description: '',
          transport: 'builtin',
          builtin: true,
          enabled: true,
        },
        status: 'connected',
        tools: [],
      },
    ]);

    startMcpRuntime();
    await settle();

    expect(mocks.externalConnect).toHaveBeenCalledTimes(1);
    expect(mocks.extensionConnect).toHaveBeenCalledTimes(1);
    // Both halves of the registry exist in this context: the mirror and the
    // native sessions.
    expect(mcpRegistry.getServer('browser')).toBeDefined();
    expect(mcpRegistry.getServer('external-1')).toBeDefined();
    expect(mcpRegistry.getServer('ext:obkobbonakfdjloobfkkamfpdmeifaga')).toBeDefined();
    expect(mcpRegistry.getServer('ext:obkobbonakfdjloobfkkamfpdmeifaga')?.getStatus()).toBe(
      'connected',
    );
  });

  it('retries on the next turn without reconnecting a healthy session', async () => {
    mocks.getMcpSettings.mockResolvedValue(structuredClone(hostSettings('secondprovider000000000000000000000')));
    useBrokeredBuiltins(async () => []);
    await initMcpRegistry();
    await connectOwnedServers();

    startMcpRuntime();
    await settle();

    // Already connected by the previous pass: the turn boundary must not churn
    // a working session (an HTTP reconnect drops the tool surface mid-turn).
    expect(mocks.externalConnect).toHaveBeenCalledTimes(1);
    expect(mocks.extensionConnect).toHaveBeenCalledTimes(1);
  });
});
