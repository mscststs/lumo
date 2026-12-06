/**
 * A probe must always come back with an answer, never with a rejection.
 *
 * Request construction (`chrome.runtime.getManifest()`, `crypto.randomUUID()`)
 * used to happen outside the `try`, so a context missing one of those APIs made
 * `probeExtension()` reject — and `ExtensionMcpServer.doConnect` let that
 * rejection escape, leaving the server listed as `connecting` with no error for
 * the rest of the session. The offscreen turn host is exactly such a context.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('probe request construction', () => {
  it('sends the request even where getManifest is missing', async () => {
    const sendMessage = vi.fn(async (_extensionId: string, _request: unknown) => ({
      ok: true,
      service: { namespace: 'fake', name: 'Fake', version: '1.0.0' },
      status: { enabled: true, authorized: true, ready: true },
    }));
    // The offscreen host's runtime surface: no getManifest.
    vi.stubGlobal('chrome', {
      runtime: { id: 'lumo-test', sendMessage },
    });

    const { probeExtension } = await import('@/lib/mcp/extension-probe');
    const outcome = await probeExtension('a'.repeat(32));

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [extensionId, request] = sendMessage.mock.calls[0]!;
    expect(extensionId).toBe('a'.repeat(32));
    expect((request as { client: { version: string } }).client.version).toBe('');
    expect(outcome.ok).toBe(true);
  });

  it('reports a synchronous throw from sendMessage as a failed probe', async () => {
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'lumo-test',
        sendMessage: () => {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        },
      },
    });

    const { probeExtension } = await import('@/lib/mcp/extension-probe');
    const outcome = await probeExtension('a'.repeat(32));

    expect(outcome.ok).toBe(false);
    expect(outcome.unreachable).toBe(true);
    expect(outcome.error).toMatch(/Receiving end does not exist/);
  });
});
