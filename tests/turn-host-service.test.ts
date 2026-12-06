// @vitest-environment jsdom
/**
 * The worker's half of a brokered tool call must always finish.
 *
 * A tool can await a page that navigated away, a debugger command for a closed
 * target, or a page tool that never resolves — none of which reads the abort
 * signal. An unbounded wait there hangs the shell command that called it, and
 * because `sh` is serialised per conversation, every later attempt queues behind
 * it. These pin the two ways out: the deadline, and an explicit cancel.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_MARKER } from '@/lib/platform/runtime-bridge';

const hanging = vi.fn(() => new Promise(() => {}));
const quick = vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
let toolExecute: (typeof hanging) | null = hanging;

vi.mock('@/lib/mcp', () => ({ initMcpRegistry: async () => {} }));
let registryChanged: (() => void) | null = null;
vi.mock('@/lib/mcp/registry', () => ({
  normalizeToCallToolResult: (input: unknown) => input,
  mcpRegistry: {
    getTool: () => ({ execute: toolExecute }),
    getServer: () => undefined,
    subscribe: (listener: () => void) => {
      registryChanged = listener;
      return () => {};
    },
    getAllServers: () => [],
    getAllStates: () => [],
  },
}));
vi.mock('@/lib/platform/turn-notifier', () => ({ notifyTurnComplete: async () => {} }));
vi.mock('@/lib/mcp/webmcp-server', () => ({ webMcpFlatToolName: () => 'flat' }));
vi.mock('@/lib/turn-host/badge', () => ({ applyBadge: () => {} }));
vi.mock('@/lib/platform/runtime-storage', () => ({
  storageGet: async () => ({}),
  storageSet: async () => {},
  storageRemove: async () => {},
}));

const { handleBridgeRequest } = await import('@/lib/turn-host/service');

const invoke = (id: string, params: unknown = {}) =>
  handleBridgeRequest({
    [BRIDGE_MARKER]: 'tools:invoke',
    id,
    serverId: 'browser',
    toolName: 'browser_tabs',
    params,
  });

beforeEach(() => {
  toolExecute = hanging;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('brokered tool calls', () => {
  it('abandons a tool that never settles and says why', async () => {
    vi.useFakeTimers();
    const call = invoke('hang-1');
    // Keep the rejection handled while the timers advance.
    const settled = expect(call).rejects.toThrow(/did not finish within 120s/);
    await vi.advanceTimersByTimeAsync(120_001);
    await settled;
  });

  it('lets an explicit cancel settle the call immediately', async () => {
    const call = invoke('hang-2');
    const settled = expect(call).rejects.toThrow(/aborted/);
    await handleBridgeRequest({ [BRIDGE_MARKER]: 'tools:cancel', id: 'hang-2' });
    await settled;
  });

  it('honours a tool that declares its own budget', async () => {
    vi.useFakeTimers();
    const call = invoke('hang-3', { timeoutMs: 600_000 });
    const settled = expect(call).rejects.toThrow(/did not finish within 600s/);
    await vi.advanceTimersByTimeAsync(120_001);
    // Still running: the declared budget wins over the shared backstop.
    await vi.advanceTimersByTimeAsync(600_000);
    await settled;
  });

  it('returns a fast tool untouched', async () => {
    toolExecute = quick;
    expect(await invoke('ok-1')).toEqual({ content: [{ type: 'text', text: 'ok' }] });
    expect(quick).toHaveBeenCalledTimes(1);
  });
});

describe('host broadcasts', () => {
  /**
   * Regression: with the offscreen host closed, every `tools:changed` /
   * `storage:changed` broadcast made Chrome log
   * "Unchecked runtime.lastError: Could not establish connection", which reads
   * like a fault but is the normal state (nothing is listening).
   */
  const stubChrome = (contexts: Array<{ contextType: string }>) => {
    const sendMessage = vi.fn(async () => undefined);
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'test',
        sendMessage,
        getContexts: async () => contexts,
        onMessage: { addListener: () => {}, removeListener: () => {} },
        onStartup: { addListener: () => {} },
        onInstalled: { addListener: () => {} },
      },
      storage: { onChanged: { addListener: () => {} } },
    });
    return sendMessage;
  };

  it('skips the broadcast when no host document is running', async () => {
    const sendMessage = stubChrome([]);
    const { registerTurnHostService } = await import('@/lib/turn-host/service');
    registerTurnHostService();
    registryChanged?.();
    // Let the 250ms debounce and the context check settle.
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(sendMessage).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('broadcasts when the host document is running', async () => {
    const sendMessage = stubChrome([{ contextType: 'OFFSCREEN_DOCUMENT' }]);
    const { registerTurnHostService } = await import('@/lib/turn-host/service');
    registerTurnHostService();
    registryChanged?.();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ [BRIDGE_MARKER]: 'tools:changed' }),
    );
    vi.unstubAllGlobals();
  });
});
