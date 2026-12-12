/**
 * Which shell backend a turn uses.
 *
 * `just-bash` is the shipped, in-process interpreter. `unkernel` is the Linux VM
 * (see `doc/shell-unkernel.md`). The two are parallel: a turn that resolves to
 * one leaves every code path of the other untouched.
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
 * A setting, not a mode: the shell is the tool surface, so `sh` exists on every
 * turn and only the backend behind it can differ. An explicit choice wins where
 * the host can actually run the VM; everywhere else the shipped in-process
 * interpreter answers, which is what keeps `sh` available on a browser without
 * JSPI instead of removing the capability entirely.
 */
export function resolveShellEngine(settings: {
  shellEngine?: ShellEngine;
}): ShellEngine {
  return settings.shellEngine === 'unkernel' && isUnkernelSupported()
    ? 'unkernel'
    : 'just-bash';
}
