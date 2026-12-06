/**
 * Which shell backend a turn uses.
 *
 * `just-bash` is the shipped, in-process interpreter. `unkernel` is the
 * experimental Linux VM (see `PLAN-unkernel-shell.md`). The two are parallel:
 * disabling the experiment leaves every just-bash code path untouched.
 *
 * The capability probe is deliberately cheap and DOM-free: it runs while the
 * options page renders and while a turn is prepared. The full `checkSupport()`
 * happens later, in the offscreen host, where a failure is reported with a
 * precise message instead of hiding the switch.
 */

import type { ShellEngine } from '@/types';
import { isOffscreenHost } from '@/lib/turn-host/ensure';

export type { ShellEngine };

/** True when this context can host the Linux VM at all. */
export function isUnkernelSupported(): boolean {
  if (typeof chrome === 'undefined') return false;
  // The offscreen document itself has no `chrome.offscreen` API (it only gets
  // `chrome.runtime`), yet it is precisely where the VM runs. Treating that
  // context as unsupported would silently downgrade `sh` to just-bash for every
  // turn now that turns execute there.
  if (!chrome.offscreen && !isOffscreenHost()) return false;
  // JSPI is what lets the kernel suspend a guest stack; unkernel refuses to
  // boot without it. Chrome/Edge 137+, Firefox 153+, Safari 27+.
  return typeof (WebAssembly as { Suspending?: unknown }).Suspending === 'function';
}

/**
 * Resolve the engine for a turn.
 *
 * The experiment only applies to programmatic mode (the only mode that owns the
 * `sh` tool), and only where the host can run it. Everything else keeps the
 * shipped behaviour.
 */
export function resolveShellEngine(settings: {
  programmaticTools?: boolean;
  shellEngine?: ShellEngine;
}): ShellEngine {
  return settings.programmaticTools === true &&
    settings.shellEngine === 'unkernel' &&
    isUnkernelSupported()
    ? 'unkernel'
    : 'just-bash';
}
