// @vitest-environment jsdom
/**
 * The in-process VM channel must behave like the wire.
 *
 * The host answers a guest `mcp` call by posting `tool-call` and waiting for
 * `tool-result`. That reply travels *client → host*, so the loopback has to hand
 * it to `handleMessage` exactly like `startVmHost` does for a real port.
 *
 * Regression: it did not. `exec` was special-cased and everything else was
 * dropped, so `tool-result` never reached the pending map — every `mcp call`
 * inside the VM (builtin, WebMCP, HTTP) stayed "Running" forever, while
 * `mcp list` (which never crosses the port) looked perfectly healthy.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handled: Array<Record<string, unknown>> = [];
let hostPort: { postMessage: (message: unknown) => void } | null = null;
const invoke = vi.fn();

vi.mock('@/lib/shell/unkernel/host', () => ({
  handleMessage: (_port: unknown, message: Record<string, unknown>) => {
    handled.push(message);
    if (message.type === 'exec') hostPort = _port as { postMessage: (m: unknown) => void };
  },
  registerLocalPort: () => {},
  unregisterLocalPort: () => {},
}));

vi.mock('@/lib/tools/gateway', () => ({
  createToolGateway: () => ({
    listServers: () => [{ id: 'browser', name: 'Browser', description: '', toolCount: 1 }],
    listTools: () => [{ name: 'browser_tabs', description: '', inputSchema: {} }],
    invoke,
  }),
}));

const { executeUnkernelLocally } = await import('@/lib/shell/unkernel/local');

const context = { conversationId: 'c1' } as never;

beforeEach(() => {
  handled.length = 0;
  hostPort = null;
  invoke.mockReset();
  invoke.mockResolvedValue({ content: [{ type: 'text', text: 'tabs' }] });
});

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for the channel');
}

describe('executeUnkernelLocally tool channel', () => {
  it('feeds a tool result back to the host instead of dropping it', async () => {
    const result = executeUnkernelLocally(
      context,
      { command: 'mcp call browser.browser_tabs' },
      new AbortController().signal,
    );

    await until(() => hostPort !== null);
    const exec = handled.find((message) => message.type === 'exec')!;
    expect(exec).toMatchObject({ command: 'mcp call browser.browser_tabs', conversationId: 'c1' });

    // The host asks its owner to run the tool.
    hostPort!.postMessage({
      type: 'tool-call',
      execId: exec.id,
      callId: 'call-1',
      request: { op: 'invoke', serverId: 'browser', toolName: 'browser_tabs', params: {} },
    });

    await until(() => handled.some((message) => message.type === 'tool-result'));
    expect(invoke).toHaveBeenCalledWith(
      'browser',
      'browser_tabs',
      {},
      expect.objectContaining({ conversationId: 'c1' }),
    );
    expect(handled.find((message) => message.type === 'tool-result')).toMatchObject({
      callId: 'call-1',
      ok: true,
    });

    hostPort!.postMessage({
      type: 'exec-result',
      id: exec.id,
      stdout: 'tabs\n',
      stderr: '',
      exitCode: 0,
      truncated: false,
      attachments: [],
      durationMs: 5,
    });
    await expect(result).resolves.toMatchObject({ stdout: 'tabs\n', exitCode: 0 });
  });

  it('reports a failed tool call to the host rather than hanging', async () => {
    invoke.mockRejectedValue(new Error('has no local executor'));
    const result = executeUnkernelLocally(
      context,
      { command: 'mcp call webmcp:tab1.echo' },
      new AbortController().signal,
    );

    await until(() => hostPort !== null);
    const exec = handled.find((message) => message.type === 'exec')!;
    hostPort!.postMessage({
      type: 'tool-call',
      execId: exec.id,
      callId: 'call-2',
      request: { op: 'invoke', serverId: 'webmcp:tab1', toolName: 'echo', params: {} },
    });

    await until(() => handled.some((message) => message.type === 'tool-result'));
    expect(handled.find((message) => message.type === 'tool-result')).toMatchObject({
      callId: 'call-2',
      ok: false,
      error: 'has no local executor',
    });

    hostPort!.postMessage({ type: 'exec-error', id: exec.id, message: 'mcp call failed', code: 'ERROR' });
    await expect(result).rejects.toThrow('mcp call failed');
  });
});
