/**
 * @vitest-environment jsdom
 *
 * MAIN-world WebMCP monitor lifecycle.
 *
 * The bug this pins: a monitor that read only `navigator.modelContextTesting`
 * reported `tools: []` on Chrome 150+, even though the page had tools. The
 * monitor now discovers through `document.modelContext.getTools()` and keeps
 * working across SPA registrations, extension reloads (`bridge-gone`) and
 * `getTools()` responses that resolve out of order.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startWebMcpPageMonitor } from '@/lib/mcp/webmcp-page-monitor';

type AnyRecord = Record<string, unknown>;

interface NativeContext {
  getTools: ReturnType<typeof vi.fn>;
  executeTool?: ReturnType<typeof vi.fn>;
}

function install(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    configurable: true,
    writable: true,
    value,
  });
}

function remove(target: object, key: string): void {
  delete (target as Record<string, unknown>)[key];
}

function nativeContext(
  tools: unknown[],
  execute: (tool: unknown, args: string) => Promise<unknown> = async () =>
    '{"ok":true}',
): NativeContext {
  return {
    getTools: vi.fn(async () => tools),
    executeTool: vi.fn(execute),
  };
}

function setNativeContext(context: NativeContext): void {
  install(document, 'modelContext', context);
}

function sendFromBridge(data: AnyRecord): void {
  window.dispatchEvent(
    new MessageEvent('message', { data, source: window as unknown as Window }),
  );
}

/** Let the monitor's promise chain settle under fake timers. */
async function drain(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

type PostMessageMock = {
  mock: { calls: Array<[message: unknown, targetOrigin: string]> };
};

let postSpy: PostMessageMock;
let stop: (() => void) | null = null;

function postsOfType(type: string): AnyRecord[] {
  return postSpy.mock.calls
    .map(([message]) => message as AnyRecord)
    .filter((message) => message.type === type);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  postSpy = vi
    .spyOn(window, 'postMessage')
    .mockImplementation(() => undefined) as unknown as PostMessageMock;
});

afterEach(() => {
  stop?.();
  stop = null;
  remove(document, 'modelContext');
  remove(navigator, 'modelContext');
  remove(navigator, 'modelContextTesting');
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as { __lumoWebmcpMainReady?: boolean }).__lumoWebmcpMainReady;
});

describe('initial discovery', () => {
  it('reports native tools on a Chrome that has no testing API', async () => {
    setNativeContext(
      nativeContext([
        {
          name: 'video_info',
          description: 'Read video info',
          inputSchema: '{"type":"object","properties":{}}',
        },
      ]),
    );

    stop = startWebMcpPageMonitor({
      initialDelayMs: 5,
      reconcileIntervalMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(10);
    await drain();

    const reports = postsOfType('webmcp:tools-report');
    expect(reports).toHaveLength(1);
    expect(reports[0]?.tools).toEqual([
      {
        name: 'video_info',
        description: 'Read video info',
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
  });

  it('reports through the testing shim on an old engine', async () => {
    install(navigator, 'modelContextTesting', {
      listTools: () => [
        { name: 'legacy', description: 'Old', inputSchema: '{}' },
      ],
    });

    stop = startWebMcpPageMonitor({
      initialDelayMs: 5,
      reconcileIntervalMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(10);
    await drain();

    expect(postsOfType('webmcp:tools-report')[0]?.tools).toMatchObject([
      { name: 'legacy' },
    ]);
  });
});

describe('report ordering', () => {
  it('drops a stale getTools() result that resolves after a newer one', async () => {
    const pending: Array<{ resolve: (value: unknown[]) => void }> = [];
    install(document, 'modelContext', {
      getTools: vi.fn(
        () =>
          new Promise<unknown[]>((resolve) => {
            pending.push({ resolve });
          }),
      ),
    });

    stop = startWebMcpPageMonitor({
      initialDelayMs: 60_000,
      reconcileIntervalMs: 60_000,
    });

    sendFromBridge({ type: 'webmcp:request-tools', source: 'lumo-extension' });
    sendFromBridge({ type: 'webmcp:request-tools', source: 'lumo-extension' });
    expect(pending).toHaveLength(2);

    // The newer request answers first, then the older one.
    pending[1]?.resolve([{ name: 'newer', description: '', inputSchema: '{}' }]);
    await drain();
    pending[0]?.resolve([{ name: 'older', description: '', inputSchema: '{}' }]);
    await drain();

    const reports = postsOfType('webmcp:tools-report');
    expect(reports).toHaveLength(1);
    expect(reports[0]?.tools).toMatchObject([{ name: 'newer' }]);
  });
});

describe('tool execution', () => {
  it('executes through the native descriptor path and returns the result', async () => {
    const descriptor = {
      name: 'do_thing',
      description: 'Does a thing',
      inputSchema: '{}',
    };
    const executeTool = vi.fn(async () => '{"content":[]}');
    install(document, 'modelContext', {
      getTools: async () => [descriptor],
      executeTool,
    });

    stop = startWebMcpPageMonitor({
      initialDelayMs: 60_000,
      reconcileIntervalMs: 60_000,
    });

    sendFromBridge({
      type: 'webmcp:execute-tool',
      source: 'lumo-extension',
      executionId: 'exec-1',
      toolName: 'do_thing',
      args: { bvid: 'BV1' },
    });
    await drain();

    expect(executeTool).toHaveBeenCalledWith(descriptor, { bvid: 'BV1' });
    expect(postsOfType('webmcp:execute-result')).toEqual([
      {
        type: 'webmcp:execute-result',
        executionId: 'exec-1',
        success: true,
        result: '{"content":[]}',
      },
    ]);
  });

  it('reports a failed execution as an error result', async () => {
    install(document, 'modelContext', {
      getTools: async () => [{ name: 'boom', description: '', inputSchema: '{}' }],
      executeTool: async () => {
        throw new Error('tool exploded');
      },
    });

    stop = startWebMcpPageMonitor({
      initialDelayMs: 60_000,
      reconcileIntervalMs: 60_000,
    });

    sendFromBridge({
      type: 'webmcp:execute-tool',
      source: 'lumo-extension',
      executionId: 'exec-2',
      toolName: 'boom',
      args: {},
    });
    await drain();

    expect(postsOfType('webmcp:execute-result')).toEqual([
      {
        type: 'webmcp:execute-result',
        executionId: 'exec-2',
        success: false,
        error:
          'tool exploded [WebMCP sent object arguments; caller passed object]',
      },
    ]);
  });
});

describe('bridge liveness', () => {
  it('keeps probing after bridge-gone, then stops after the retry budget', async () => {
    setNativeContext(
      nativeContext([{ name: 't', description: '', inputSchema: '{}' }]),
    );

    stop = startWebMcpPageMonitor({
      initialDelayMs: 60_000,
      reconcileIntervalMs: 60_000,
      bridgeRetryIntervalMs: 10,
      bridgeRetryAttempts: 2,
    });

    sendFromBridge({ type: 'webmcp:bridge-gone', source: 'lumo-extension' });
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(10);
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10);
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(2);

    // Budget exhausted: no endless chatter from a page whose bridge is gone.
    await vi.advanceTimersByTimeAsync(1_000);
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(2);
  });

  it('recovers immediately when a fresh bridge announces itself', async () => {
    setNativeContext(
      nativeContext([{ name: 't', description: '', inputSchema: '{}' }]),
    );

    stop = startWebMcpPageMonitor({
      initialDelayMs: 60_000,
      reconcileIntervalMs: 60_000,
      bridgeRetryIntervalMs: 10,
      bridgeRetryAttempts: 5,
    });

    sendFromBridge({ type: 'webmcp:bridge-gone', source: 'lumo-extension' });
    await vi.advanceTimersByTimeAsync(10);
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(1);

    sendFromBridge({ type: 'webmcp:bridge-ready', source: 'lumo-extension' });
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(2);

    // The retry timer was cleared, so silence beyond this point.
    await vi.advanceTimersByTimeAsync(1_000);
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(2);
  });

  it('reports on toolchange while the bridge is believed dead', async () => {
    const context = Object.assign(new EventTarget(), {
      getTools: vi.fn(async () => [
        { name: 'late', description: '', inputSchema: '{}' },
      ]),
    });
    install(document, 'modelContext', context);

    stop = startWebMcpPageMonitor({
      initialDelayMs: 60_000,
      reconcileIntervalMs: 60_000,
      bridgeRetryAttempts: 1,
    });

    sendFromBridge({ type: 'webmcp:bridge-gone', source: 'lumo-extension' });
    context.dispatchEvent(new Event('toolchange'));
    await drain();

    expect(postsOfType('webmcp:tools-report')).toHaveLength(1);
  });
});

describe('reconciliation', () => {
  it('re-reports when the tool list changes without a toolchange event', async () => {
    const tools: unknown[] = [];
    install(document, 'modelContext', {
      getTools: vi.fn(async () => tools),
    });

    stop = startWebMcpPageMonitor({
      initialDelayMs: 5,
      reconcileIntervalMs: 100,
    });
    await vi.advanceTimersByTimeAsync(10);
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(1);

    // Registering without firing the event is the SPA failure mode.
    tools.push({ name: 'late', description: '', inputSchema: '{}' });
    await vi.advanceTimersByTimeAsync(100);
    await drain();

    const reports = postsOfType('webmcp:tools-report');
    expect(reports).toHaveLength(2);
    expect(reports[1]?.tools).toMatchObject([{ name: 'late' }]);
  });

  it('does not re-report an unchanged list', async () => {
    setNativeContext(
      nativeContext([{ name: 'same', description: '', inputSchema: '{}' }]),
    );

    stop = startWebMcpPageMonitor({
      initialDelayMs: 5,
      reconcileIntervalMs: 100,
    });
    await vi.advanceTimersByTimeAsync(10);
    await drain();
    await vi.advanceTimersByTimeAsync(300);
    await drain();

    expect(postsOfType('webmcp:tools-report')).toHaveLength(1);
  });
});

describe('lifecycle', () => {
  it('stops all work once disposed', async () => {
    setNativeContext(
      nativeContext([{ name: 't', description: '', inputSchema: '{}' }]),
    );

    stop = startWebMcpPageMonitor({
      initialDelayMs: 5,
      reconcileIntervalMs: 50,
    });
    await vi.advanceTimersByTimeAsync(10);
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(1);

    stop();
    stop = null;

    sendFromBridge({ type: 'webmcp:request-tools', source: 'lumo-extension' });
    sendFromBridge({ type: 'webmcp:bridge-ready', source: 'lumo-extension' });
    await vi.advanceTimersByTimeAsync(1_000);
    await drain();

    expect(postsOfType('webmcp:tools-report')).toHaveLength(1);
  });
});

describe('reconciliation cost', () => {
  it('does not poll a page that has no WebMCP surface', async () => {
    // No `document.modelContext`, no testing shim: the event cannot fire and no
    // tool list can ever appear, so a periodic `getTools()` would be a wakeup
    // that buys nothing. The initial report still runs (one empty list).
    stop = startWebMcpPageMonitor({
      initialDelayMs: 5,
      reconcileIntervalMs: 50,
    });
    await vi.advanceTimersByTimeAsync(10);
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(1);
  });

  it('retires the loop after consecutive empty reports and restarts on toolchange', async () => {
    const context = Object.assign(new EventTarget(), {
      getTools: vi.fn(async () => [] as unknown[]),
    });
    install(document, 'modelContext', context);

    stop = startWebMcpPageMonitor({
      initialDelayMs: 5,
      reconcileIntervalMs: 100,
    });
    await vi.advanceTimersByTimeAsync(10);
    await drain();
    expect(postsOfType('webmcp:tools-report')).toHaveLength(1);

    // Three empty ticks is the retirement threshold (`RECONCILE_MAX_EMPTY_TICKS`).
    await vi.advanceTimersByTimeAsync(300);
    await drain();
    const callsAfterRetirement = (context.getTools as ReturnType<typeof vi.fn>).mock.calls.length;

    await vi.advanceTimersByTimeAsync(500);
    await drain();
    expect((context.getTools as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      callsAfterRetirement,
    );

    // A late SPA registration announces itself; the loop comes back for it.
    (context.getTools as ReturnType<typeof vi.fn>).mockImplementation(async () => [
      { name: 'late', description: '', inputSchema: '{}' },
    ]);
    context.dispatchEvent(new Event('toolchange'));
    await drain();

    const reports = postsOfType('webmcp:tools-report');
    expect(reports).toHaveLength(2);
    expect(reports[1]?.tools).toMatchObject([{ name: 'late' }]);
  });
});
