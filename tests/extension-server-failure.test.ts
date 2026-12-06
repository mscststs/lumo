/**
 * A throwing probe must be visible, not a permanent `connecting`.
 *
 * The offscreen host's runtime has no `getManifest`, so the probe used to reject
 * and the rejection escaped `doConnect()`. Nothing recorded a reason: `connect()`
 * settled, the status stayed `connecting`, the tool list stayed empty, and the
 * settings page kept claiming the provider was fine.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ probeExtension: vi.fn() }));

vi.mock('@/lib/mcp/extension-probe', () => ({
  probeExtension: mocks.probeExtension,
  authorizeExtension: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  mocks.probeExtension.mockReset();
});

describe('ExtensionMcpServer.connect', () => {
  it('surfaces a throwing probe as an error instead of staying on connecting', async () => {
    vi.stubGlobal('chrome', {
      runtime: { id: 'lumo-test', getManifest: () => ({ version: '1.0.0' }) },
    });
    mocks.probeExtension.mockRejectedValue(new Error('chrome.runtime.getManifest is not a function'));

    const { ExtensionMcpServer } = await import('@/lib/mcp/extension-server');
    const server = new ExtensionMcpServer({ id: 'a'.repeat(32), enabled: true });

    await server.connect();

    expect(server.getStatus()).toBe('error');
    expect(server.getError()).toMatch(/getManifest/);
  });
});
