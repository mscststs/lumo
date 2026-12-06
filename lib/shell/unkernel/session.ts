/**
 * The one Linux VM this extension profile has.
 *
 * One kernel, one mount, one execution at a time. Serialising is what makes the
 * rest simple and correct: the mount adapter can be pointed at the calling
 * conversation's `LumoFileSystem` for the duration of a script (so files written
 * in a script carry that conversation's tag), tool calls route to the one side
 * panel that asked for them, and a cache invalidation cannot land in the middle
 * of somebody else's script. The kernel itself can run several processes at once
 * when v2 needs it; the queue is a policy, not a limitation.
 *
 * This module owns that state and the rules around it (boot, reset, idle stop,
 * who is allowed to talk to it). Executing a command is `exec.ts`; speaking the
 * port protocol is `host.ts`; the tool bridge is `surface-gateway.ts`.
 */

import type { ToolGateway } from '@/lib/tools/gateway';
import { ensureKernel, idleSince, IMAGE_NAME, stopKernel, touchKernel } from './boot';
import type { CommandSnapshot } from './commands';
import { GUEST_HOME, toGuestCwd, toStorageCwd } from './constants';
import { vmLog } from './log';
import type { GuestKernel } from './types';
import { LumoFileSystem } from '../vfs';
import { UnkernelVfs } from './vfs-adapter';

/**
 * Everything a host command may need while one script is running.
 *
 * Built per execution and cleared when it ends: a command that outlives its
 * script would read another conversation's mount.
 */
export interface ExecContext {
  id: string;
  port: chrome.runtime.Port;
  conversationId?: string;
  signal: AbortSignal;
  controller: AbortController;
  attachments: CommandSnapshot['attachments'];
  gateway: ToolGateway;
  kernel: GuestKernel;
  vfs: UnkernelVfs;
}

/** Stop a kernel nobody has used for this long; booting again is cheap. */
export const IDLE_STOP_MS = 10 * 60_000;

let kernel: GuestKernel | null = null;
let vfsAdapter: UnkernelVfs | null = null;
let current: ExecContext | null = null;
/** The serialisation point: every execution is chained onto this. */
let queue: Promise<void> = Promise.resolve();
let hostDirty = false;
const connected = new Set<chrome.runtime.Port>();

/**
 * The command-facing view of the running script.
 *
 * Null outside an execution, which is exactly what tells a command that it has
 * no mount to work against.
 */
export function commandSnapshot(): CommandSnapshot | null {
  if (!current) return null;
  const { conversationId, gateway, attachments, signal, kernel: vm, vfs } = current;
  return {
    ...(conversationId ? { conversationId } : {}),
    gateway,
    attachments,
    ...(signal ? { signal } : {}),
    kernel: vm,
    vfs,
    exec: async (command, options) => {
      const cwd = options.cwd ? toGuestCwd(options.cwd) : GUEST_HOME;
      const result = await vm.exec('sh', ['-c', command], {
        user: 'root',
        cwd,
        ...(options.env ? { env: options.env } : {}),
        ...(signal ? { signal } : {}),
        maxBuffer: 256 * 1024 * 1024,
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode ?? 1 };
    },
  };
}

/** The running script, for the executor and the abort path. */
export function currentExec(): ExecContext | null {
  return current;
}

export function setCurrentExec(context: ExecContext | null): void {
  current = context;
}

/** Abort the running script, if the id matches the one the client named. */
export function abortExec(id: string): void {
  if (current && current.id === id) current.controller.abort();
}

/** Forget the running script if it belonged to `port`. */
export function clearExecFor(port: chrome.runtime.Port): void {
  if (current?.port === port) current = null;
}

/** The kernel, once booted (diagnostics and the idle stop read it). */
export function bootedKernel(): GuestKernel | null {
  return kernel;
}

/** Mark the mount stale; the next execution drops the guest's page cache. */
export function markHostDirty(dirty = true): void {
  hostDirty = dirty;
}

/** Drop the guest's page cache after a host-side write. */
export async function dropHostCaches(): Promise<void> {
  hostDirty = false;
  vfsAdapter?.consumeDirty();
  if (!kernel) return;
  try {
    await kernel.exec('sh', ['-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'], {
      user: 'root',
      maxBuffer: 1024 * 1024,
    });
  } catch {
    // A missing /proc entry only costs freshness, never the write itself.
  }
}

/** Boot (or reuse) the kernel and mount. Boot failures propagate to the caller. */
export async function ensureSession(): Promise<{ kernel: GuestKernel; vfs: UnkernelVfs }> {
  if (kernel && vfsAdapter) return { kernel, vfs: vfsAdapter };
  const started = await ensureKernel(() => new LumoFileSystem(), {
    current: commandSnapshot,
    invalidate: dropHostCaches,
    toStorageCwd,
  });
  kernel = started.kernel;
  vfsAdapter = started.vfs;
  touchKernel();
  return { kernel, vfs: vfsAdapter };
}

/** Whether the mount was invalidated by a write during the current script. */
export function isHostDirty(): boolean {
  return hostDirty;
}

/**
 * Drop the kernel and unblock the queue.
 *
 * Called when an execution was abandoned (timeout or abort) rather than finishing
 * normally: whatever held the queue may never settle, so the next command starts
 * with a fresh VM instead of inheriting a wedged one. The abandoned run keeps
 * writing into a kernel that is being stopped, which is why the reset comes
 * first.
 */
export function resetVm(reason: string): void {
  // A reset after a user Stop is the system working as designed: the aborted run
  // may still hold a guest process, so the next command starts from a fresh VM.
  // Logging it as a warning put an error-shaped line in the console every time
  // somebody stopped a long command, which made real failures harder to spot.
  if (reason.startsWith('ABORTED')) console.debug('[lumo:vm] resetting the VM:', reason);
  else vmLog('resetting the VM:', reason);
  kernel = null;
  vfsAdapter = null;
  current = null;
  // The abandoned `runExec` still holds the old queue link; replace it so the
  // next command does not wait for a promise that may never resolve.
  queue = Promise.resolve();
  void stopKernel().catch(() => {});
}

/**
 * Chain one execution onto the session.
 *
 * `runExec` reports its own failures through the port, so `onFatal` only sees the
 * unexpected — but a link that threw must neither break the chain for everybody
 * after it nor leave the caller without an answer.
 */
export function enqueueExec(task: () => Promise<void>, onFatal?: (error: unknown) => void): void {
  queue = queue.then(task).catch((error: unknown) => {
    vmLog('exec failed', error);
    onFatal?.(error);
  });
}

/** An in-process caller has no `onConnect`; it registers itself. */
export function registerPort(port: chrome.runtime.Port): void {
  connected.add(port);
}

/** Drop a port and abort whatever it was running. */
export function unregisterPort(port: chrome.runtime.Port): void {
  connected.delete(port);
  if (current?.port === port) current.controller.abort();
}

export function isPortConnected(port: chrome.runtime.Port): boolean {
  return connected.has(port);
}

export function connectedPortCount(): number {
  return connected.size;
}

/**
 * Stop a kernel that has been idle long enough.
 *
 * Only when nothing is running and nobody is attached: a boot costs seconds, so
 * an idle stop must never race a panel that is about to ask for one.
 */
export async function stopIdleKernel(): Promise<void> {
  if (!kernel || current || connected.size > 0) return;
  if (Date.now() - idleSince() < IDLE_STOP_MS) return;
  vmLog(`stopping idle VM (${IMAGE_NAME})`);
  await stopKernel();
  kernel = null;
  vfsAdapter = null;
}
