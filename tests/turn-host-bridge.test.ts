// @vitest-environment jsdom
/**
 * The host's half of a brokered tool call.
 *
 * The worker is allowed to disappear mid-call (idle termination, a crash, an
 * extension update). When it does, the `sendMessage` promise simply never
 * settles — so the host has to give up on its own, or the shell command that
 * called the tool waits forever.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_MARKER, BROKERED_TOOL_GRACE_MS, BROKERED_TOOL_TIMEOUT_MS } from '@/lib/platform/runtime-bridge';
import { brokeredInvocationTrace, invokeBrokeredTool } from '@/lib/turn-host/bridge';

const sendMessage = vi.fn<(message: Record<string, unknown>) => Promise<unknown>>();

beforeEach(() => {
  sendMessage.mockReset();
  sendMessage.mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal('chrome', {
    runtime: { id: 'test-extension', sendMessage, getURL: (path: string) => path },
    storage: { onChanged: { addListener: () => {}, removeListener: () => {} } },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

const call = (id = 'call-1', signal?: AbortSignal) =>
  invokeBrokeredTool({
    id,
    serverId: 'browser',
    toolName: 'browser_tabs',
    params: { action: 'list' },
    ...(signal ? { signal } : {}),
  });

const cancels = () =>
  sendMessage.mock.calls.filter(
    ([message]) => (message as Record<string, unknown>)[BRIDGE_MARKER] === 'tools:cancel',
  );

describe('invokeBrokeredTool', () => {
  it('gives up when the worker never answers, and cancels the orphaned call', async () => {
    vi.useFakeTimers();
    const pending = call('timeout-1');
    const settled = expect(pending).rejects.toThrow(/did not answer "tools:invoke"/);

    await vi.advanceTimersByTimeAsync(BROKERED_TOOL_TIMEOUT_MS + BROKERED_TOOL_GRACE_MS + 1);
    await settled;

    expect(cancels()).toHaveLength(1);
    expect(brokeredInvocationTrace().some((line) => line.includes('timeout-1'))).toBe(true);
  });

  it('settles immediately when the turn is aborted, and cancels the call', async () => {
    const controller = new AbortController();
    const pending = call('abort-1', controller.signal);
    const settled = expect(pending).rejects.toThrow(/aborted/);
    controller.abort();
    await settled;
    expect(cancels()).toHaveLength(1);
  });

  it('returns the worker answer and records it', async () => {
    sendMessage.mockImplementation(async (message) => {
      const request = message as Record<string, unknown>;
      if (request[BRIDGE_MARKER] === 'tools:invoke') {
        return { ok: true, value: { content: [{ type: 'text', text: 'tabs' }] } };
      }
      return { ok: true, value: null };
    });

    await expect(call('ok-1')).resolves.toEqual({ content: [{ type: 'text', text: 'tabs' }] });
    const trace = brokeredInvocationTrace();
    expect(trace.some((line) => line.includes('done browser.browser_tabs'))).toBe(true);
  });

  it('leaves no pending timer behind on a fast call', async () => {
    vi.useFakeTimers();
    sendMessage.mockResolvedValue({ ok: true, value: null });
    await call('fast-1');
    // A leaked timer would keep the offscreen document busy once per call.
    expect(vi.getTimerCount()).toBe(0);
  });
});
