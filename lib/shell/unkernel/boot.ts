/**
 * Boot the shared Linux VM inside the extension's offscreen document.
 *
 * The vendored browser bundle lives in `public/unkernel/` (built by
 * `scripts/vendor-unkernel.mjs`). It is imported by URL rather than bundled: the
 * SDK resolves its own wasm/chunks relative to `import.meta.url`, and the
 * extension already has to ship those files verbatim. The module's `_chunks`
 * directory is renamed to `chunks` by the vendor script because Chrome reserves
 * leading-underscore paths in an unpacked extension.
 *
 * The distro image is read lazily by the kernel, and a `chrome-extension://` URL
 * does not answer Range requests (verified), so the image is copied into OPFS
 * once and handed over as a `blob:` URL — a File-backed blob does answer ranges
 * without keeping the whole image in the JS heap.
 */

import type { LumoFileSystem } from '../vfs';
import { createHostCommands, type CommandHostDeps, type CommandSnapshot } from './commands';
import { GUEST_HOME } from './constants';
import { prepareGuest } from './runner';
import type { GuestKernel, UnkernelModule } from './types';
import { UnkernelVfs } from './vfs-adapter';

/**
 * Alpine is the base, with GNU tools layered on top (`scripts/build-unkernel-image.mjs`).
 *
 * Alpine is unkernel's own default distro and its image is 3.9 MB, against 74 MB
 * for Debian: the first version of this backend shipped Debian and then deleted
 * 63 MiB of it to reach 41 MB, which was still an order of magnitude more image
 * than the shell needs. The layering keeps what Debian gave us for free — bash,
 * `coreutils`, `grep -P`, `--include`, `find -printf`, `diff`'s normal format
 * (busybox alone is missing all of those) — for about 5 MB.
 *
 * The name is also the OPFS cache key: switching images re-copies on first use,
 * and `imageUrl()` deletes the previous file so a 41 MB Debian image does not sit
 * in storage forever.
 */
export const IMAGE_NAME = 'alpine.erofs';

/** Image names this extension used to cache in OPFS; see `imageUrl()`. */
const STALE_IMAGES = ['debian.erofs'];

interface BootState {
  kernel: GuestKernel;
  module: UnkernelModule;
  vfs: UnkernelVfs;
  blobUrl: string;
}

let state: BootState | null = null;
let booting: Promise<BootState> | null = null;
let usage = 0;

function runtimeUrl(path: string): string {
  return chrome.runtime.getURL(`unkernel/${path}`);
}

async function loadModule(): Promise<UnkernelModule> {
  const url = runtimeUrl('web.mjs');
  try {
    return (await import(/* @vite-ignore */ url)) as UnkernelModule;
  } catch (error) {
    throw new Error(
      `Linux shell assets are missing or unreadable (${url}). Run \`npm run vendor:unkernel\`. ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * The distro image as a blob URL, cached in OPFS.
 *
 * `navigator.storage.getDirectory()` is synchronous-handle OPFS, which is why
 * the image is not read through `openDataDisk` (that needs a dedicated worker).
 * A plain writable is enough: the file is written once and only read after.
 */
async function imageUrl(): Promise<string> {
  const source = runtimeUrl(`distro/${IMAGE_NAME}`);
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('lumo-unkernel', { create: true });
    // One image at a time: the extension shipped `debian.erofs` (41 MB) before the
    // switch to Alpine, and after the name changed nothing would ever read or
    // delete those bytes again. `entries()` is not in this tsconfig's DOM lib, so
    // the stale names are listed rather than enumerated; add one when the image
    // name changes again.
    for (const stale of STALE_IMAGES) await dir.removeEntry(stale).catch(() => {});
    let file: File | null = null;
    try {
      file = await (await dir.getFileHandle(IMAGE_NAME)).getFile();
    } catch {
      file = null;
    }
    if (!file || file.size === 0) {
      const response = await fetch(source);
      if (!response.ok) throw new Error(`image fetch failed: HTTP ${response.status}`);
      const blob = await response.blob();
      const handle = await dir.getFileHandle(IMAGE_NAME, { create: true });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      file = await handle.getFile();
    }
    return URL.createObjectURL(file);
  } catch {
    // OPFS unavailable (private mode, quota): fall back to an in-memory blob.
    const response = await fetch(source);
    if (!response.ok) throw new Error(`image fetch failed: HTTP ${response.status}`);
    return URL.createObjectURL(await response.blob());
  }
}

/**
 * Generation of the current boot.
 *
 * Booting cannot be interrupted (the wasm worker takes as long as it takes), so
 * `stopKernel()` bumps this instead: a boot that completes after a reset sees a
 * stale generation and shuts its own kernel down rather than installing a zombie
 * that nobody can reach.
 */
let generation = 0;

export async function ensureKernel(
  makeFs: () => LumoFileSystem,
  deps: CommandHostDeps & { current: () => CommandSnapshot | null },
): Promise<{ kernel: GuestKernel; vfs: UnkernelVfs }> {
  if (state) return state;
  if (booting) return booting;
  const bootedFor = ++generation;
  booting = (async () => {
    const module = await loadModule();
    const support = await module.checkSupport().catch(() => null);
    if (support && !support.ok) {
      throw new Error(
        `This browser cannot run the Linux shell: ${(support.problems ?? ['JSPI or WebAssembly is missing']).join('; ')}`,
      );
    }

    const vfs = new UnkernelVfs(makeFs());
    const blobUrl = await imageUrl();
    const commands = createHostCommands(deps);

    const kernel = await module.createKernel({
      distro: blobUrl,
      memoryMiB: 256,
      memoryFallbackMiB: [192, 128],
      worker: true,
      mounts: { [GUEST_HOME]: vfs },
      commands,
      log: (...args: unknown[]) => console.warn('[unkernel]', ...args),
    });

    await prepareGuest(kernel);
    if (generation !== bootedFor) {
      // A reset happened while this boot was in flight: hand the kernel back to
      // the runtime instead of publishing it.
      await kernel.stop().catch(() => {});
      throw new Error('Linux VM boot was cancelled');
    }
    state = { kernel, module, vfs, blobUrl };
    usage = Date.now();
    booting = null;
    return state;
  })().catch((error) => {
    booting = null;
    throw error;
  });
  return booting;
}

/** Touch the VM so the idle reaper knows a client is (still) using it. */
export function touchKernel(): void {
  usage = Date.now();
}

export function idleSince(): number {
  return usage;
}

export async function stopKernel(): Promise<void> {
  // Invalidate any in-flight boot, so its kernel cannot become the live one.
  generation += 1;
  const current = state;
  state = null;
  booting = null;
  if (!current) return;
  try {
    await current.kernel.stop();
  } catch {
    // Already gone.
  }
  try {
    URL.revokeObjectURL(current.blobUrl);
  } catch {
    // Ignore: the URL is process-local.
  }
}
