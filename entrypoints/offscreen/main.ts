/**
 * Offscreen document host for the experimental Linux shell.
 *
 * This page has no UI. It owns the one shared VM (started by the first `sh`
 * call), answers side panels over `chrome.runtime` ports, and is kept alive
 * while the browser is open so switching windows does not reboot Linux.
 *
 * Why offscreen and not the side panel: a side panel exists once per window, so
 * a VM there would be per-window (N × ~280 MB, and N separate page caches). The
 * offscreen document is one per extension profile and has the DOM APIs the
 * kernel needs (OPFS for the distro image, workers, host-permission `fetch`).
 */

import { startVmHost } from '@/lib/shell/unkernel/host';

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
