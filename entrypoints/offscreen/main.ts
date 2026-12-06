/**
 * The extension's one offscreen document: the background runtime.
 *
 * Two things live here, for the same reason and the same lifetime:
 *
 * - the assistant **turn host** (`store/turn/host.ts`), so a turn keeps running
 *   when its side panel is closed, and
 * - the experimental **Linux VM** (`lib/shell/unkernel/host.ts`), so switching
 *   windows does not reboot it.
 *
 * Why offscreen and not the side panel: a side panel exists once per window, so
 * both would be per-window, and closing the panel would destroy them. Why
 * offscreen and not the service worker: a worker is terminated after ~30s idle
 * and a single handler is cut at ~6 minutes, which a turn is longer than.
 *
 * What this document *does not* have is any `chrome.*` API beyond `runtime`
 * (measured on Chrome 156). `lib/turn-host/bridge.ts` forwards exactly the calls
 * the runtime needs to the worker and installs the adapters that let the rest of
 * the code stay unaware of the difference.
 */

import { startVmHost } from '@/lib/shell/unkernel/host';
import { fetchToolCatalog, installHostBridge, onToolCatalogChanged } from '@/lib/turn-host/bridge';
import { useBrokeredBuiltins, refreshBrokeredTools, startMcpRuntime } from '@/lib/mcp';
import { startTurnHost } from '@/store/turn/host';

// Ordering matters: the bridge and the brokered tool source must be installed
// before anything reads settings or registers an MCP server.
installHostBridge();
useBrokeredBuiltins(fetchToolCatalog);
onToolCatalogChanged(() => {
  void refreshBrokeredTools().catch((error) => {
    console.error('[Lumo] Failed to refresh the brokered tool catalog:', error);
  });
});

// The worker owns the built-ins and the page servers and exports them as the
// catalog above; every other transport — HTTP/SSE endpoints and extension
// providers — is this document's own session to open (`execution-owner.ts`).
// Without this pass they were registered from settings and never connected, so
// they showed up as `disconnected` with zero tools.
startMcpRuntime();

startTurnHost();
startVmHost();

/**
 * Browser smoke test, used by `scripts/e2e/unkernel-host.mjs`.
 *
 * Opening `offscreen.html?selftest=1` in a tab boots the production path
 * (vendored web bundle, OPFS image, worker, mount, tools mount) and reports the
 * result in the title. Normal document creation never passes the query string.
 */
if (new URLSearchParams(location.search).get('selftest') === '1') void runSelfTest();

async function runSelfTest(): Promise<void> {
  try {
    const [{ ensureKernel, stopKernel }, { runGuestScript }, { LumoFileSystem }, { toStorageCwd }] =
      await Promise.all([
        import('@/lib/shell/unkernel/boot'),
        import('@/lib/shell/unkernel/runner'),
        import('@/lib/shell/vfs'),
        import('@/lib/shell/unkernel/constants'),
      ]);
    const { kernel, vfs } = await ensureKernel(
      () => new LumoFileSystem(),
      { current: () => null, invalidate: async () => {}, toStorageCwd },
    );
    const fs = new LumoFileSystem();
    await fs.refresh();
    vfs.setFileSystem(fs);
    const result = await runGuestScript(
      kernel,
      'echo selftest; uname -m; jq --version; echo data.txt > selftest.txt; cat selftest.txt',
      { cwd: '/home/lumo' },
    );
    await stopKernel();
    document.title = result.exitCode === 0 ? `ok:${result.stdout.trim()}` : `fail:${result.stderr}`;
  } catch (error) {
    document.title = `fail:${error instanceof Error ? error.message : String(error)}`;
  }
}
