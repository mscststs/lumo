/**
 * Running one guest command, bounded.
 *
 * The interesting part is not "call the kernel" — it is everything that can go
 * wrong around it: a boot that never finishes, a host command whose fetch never
 * returns, a client that disappeared mid-flight, an output that must be spilled
 * to `tmp/` before the port chokes on it. Each of those has a deadline or a
 * latch here, because the queue behind this execution is shared by every
 * conversation.
 *
 * Process lifetime, timeout and abort of the guest script itself live in
 * `runner.ts`; the session (kernel, mount, queue) in `session.ts`; the tool
 * bridge in `surface-gateway.ts`.
 */

import { LumoFileSystem } from '../vfs';
import { consumePortError } from '@/lib/platform/runtime-errors';
import type { CommandSnapshot } from './commands';
import { vmLog } from './log';
import type { ExecErrorMessage, ExecResultMessage, VmExecRequest } from './protocol';
import { runGuestScript } from './runner';
import {
  clearExecFor,
  dropHostCaches,
  ensureSession,
  isHostDirty,
  isPortConnected,
  markHostDirty,
  resetVm,
  setCurrentExec,
  type ExecContext,
} from './session';
import { callOwner, SurfaceGateway } from './surface-gateway';

const MAX_OUTPUT_LINES = 2000;
const MAX_OUTPUT_CHARS = 50_000;

/**
 * Backstop for one guest command.
 *
 * The VM runs arbitrary programs and host commands; a program that never exits
 * (a fetch with no timeout, a hung guest process) would otherwise hold the
 * global execution queue forever — and because the queue is shared by every
 * conversation, every later `sh` would queue behind it until the browser
 * restarts. Long legitimate work can ask for more through `timeoutMs`.
 */
const VM_EXEC_WATCHDOG_MS = 5 * 60_000;
/**
 * Boot budget.
 *
 * Booting reads the distro image from OPFS, starts the wasm worker and mounts the
 * home. That takes seconds on a healthy profile; minutes mean the image or the
 * worker is wedged, and telling the model so beats letting the first `sh` of the
 * session hang forever.
 */
const VM_BOOT_TIMEOUT_MS = 120_000;
/** Extra slack on top of a caller-supplied budget before the watchdog fires. */
const VM_EXEC_WATCHDOG_GRACE_MS = 30_000;

function truncate(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_OUTPUT_CHARS) {
    const lines = text.split('\n');
    if (lines.length <= MAX_OUTPUT_LINES) return { text, truncated: false };
    return { text: lines.slice(0, MAX_OUTPUT_LINES).join('\n'), truncated: true };
  }
  return { text: text.slice(0, MAX_OUTPUT_CHARS), truncated: true };
}

/** Bound a promise that cannot be cancelled, clearing the timer either way. */
async function timeLimited<T>(work: Promise<T>, ms: number, describe: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(describe()), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** An error carrying a code the client already knows how to render. */
function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Post to the caller, at most once: a race must never answer twice. */
function postOnce(
  port: chrome.runtime.Port,
  message: ExecErrorMessage | ExecResultMessage,
): void {
  try {
    port.postMessage(message);
  } catch {
    // The client went away; there is nobody left to tell.
  }
}

/**
 * Run one execution, start to finish.
 *
 * Never throws: every failure becomes an `exec-error` on the port, because the
 * caller is a queued promise whose only other outcome would be silence.
 */
export async function runExec(port: chrome.runtime.Port, request: VmExecRequest): Promise<void> {
  if (!isPortConnected(port)) {
    // Tell the caller anyway: an in-process caller is still waiting on a reply,
    // and a silent return here is a hang with no diagnosis.
    postOnce(port, {
      type: 'exec-error',
      id: request.id,
      message: 'The client that started this command is gone.',
      code: 'CLIENT_GONE',
    });
    return;
  }

  const started = Date.now();
  const controller = new AbortController();
  const onDisconnect = (): void => {
    // The client went away mid-run; consume its error so Chrome does not log it
    // as unchecked, then abort the script as usual.
    consumePortError();
    controller.abort();
  };
  port.onDisconnect.addListener(onDisconnect);

  // Abort and the watchdog share one latch so the two can never both post.
  let abandoned: Error | null = null;
  const onAbort = (): void => {
    if (abandoned) return;
    abandoned = codedError('aborted', 'ABORTED');
  };
  controller.signal.addEventListener('abort', onAbort, { once: true });

  const budget = request.timeoutMs
    ? Math.max(request.timeoutMs + VM_EXEC_WATCHDOG_GRACE_MS, VM_EXEC_WATCHDOG_MS)
    : VM_EXEC_WATCHDOG_MS;
  const watchdog = setTimeout(() => {
    if (abandoned) return;
    abandoned = codedError(
      `The command did not finish within ${Math.round(budget / 1000)}s. The Linux VM was reset.`,
      'TIMEOUT',
    );
    controller.abort();
  }, budget);

  let posted = false;
  const settleOnce = (message: ExecErrorMessage | ExecResultMessage): void => {
    if (posted) return;
    posted = true;
    postOnce(port, message);
  };

  const body = (async (): Promise<void> => {
    // `ensureSession()` can take a while (image → OPFS → worker boot) and used to
    // be awaited *before* the abort hook existed, so a boot that never finished
    // could not be cancelled at all.
    if (controller.signal.aborted) throw abandoned ?? codedError('aborted', 'ABORTED');
    // Boot is bounded and cancellable: a wedged image must not hang the session.
    const { kernel: vm, vfs } = await timeLimited(ensureSession(), VM_BOOT_TIMEOUT_MS, () =>
      codedError(
        `The Linux VM did not start within ${Math.round(VM_BOOT_TIMEOUT_MS / 1000)}s. It was reset.`,
        'BOOT_TIMEOUT',
      ),
    );
    if (controller.signal.aborted) throw abandoned ?? codedError('aborted', 'ABORTED');

    const fs = new LumoFileSystem(
      request.conversationId ? { conversationId: request.conversationId } : {},
    );
    await fs.refresh();
    vfs.setFileSystem(fs);
    if (isHostDirty()) await dropHostCaches();

    const gateway = new SurfaceGateway(request.surface, (toolRequest, signal) =>
      callOwner(port, request.id, toolRequest, signal ?? controller.signal),
    );

    const context: ExecContext = {
      id: request.id,
      port,
      ...(request.conversationId ? { conversationId: request.conversationId } : {}),
      signal: controller.signal,
      controller,
      attachments: [],
      gateway,
      kernel: vm,
      vfs,
    };
    setCurrentExec(context);

    const run = await runGuestScript(vm, request.command, {
      ...(request.cwd ? { cwd: request.cwd } : {}),
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.conversationId ? { conversationId: request.conversationId } : {}),
      signal: controller.signal,
    });

    if (run.aborted) {
      settleOnce({ type: 'exec-error', id: request.id, message: 'aborted', code: 'ABORTED' });
      return;
    }

    const preview = truncate(run.stdout);
    const previewErr = truncate(run.stderr);
    const truncated = preview.truncated || previewErr.truncated;
    let fullOutputPath: string | undefined;
    if (truncated) {
      const name = `sh-${Date.now()}-${request.id.slice(0, 8)}.txt`;
      const path = `/tmp/${name}`;
      const parts = [run.stdout];
      if (run.stderr.length > 0) parts.push('--- stderr ---', run.stderr);
      try {
        await fs.mkdir('/tmp', { recursive: true }).catch(() => undefined);
        await fs.writeFile(path, parts.join('\n'));
        // The spill is a host-side write; the guest must see it on the next run.
        markHostDirty();
        fullOutputPath = path;
      } catch {
        previewErr.text += '\n[full output could not be written to tmp/]';
      }
    }

    const message: ExecResultMessage = {
      type: 'exec-result',
      id: request.id,
      stdout: preview.text,
      stderr: previewErr.text,
      exitCode: run.exitCode,
      truncated,
      ...(fullOutputPath ? { fullOutputPath } : {}),
      attachments: context.attachments,
      durationMs: Date.now() - started,
    };
    settleOnce(message);
  })();

  // The body may never settle (a host command's fetch, a wedged guest process).
  // Racing it with the abort latch is what guarantees the caller gets an answer
  // and the queue moves on.
  const latched = new Promise<never>((_, reject) => {
    const rejectNow = (): void => reject(abandoned ?? codedError('aborted', 'ABORTED'));
    if (controller.signal.aborted) rejectNow();
    else controller.signal.addEventListener('abort', rejectNow, { once: true });
  });

  try {
    await Promise.race([body, latched]);
  } catch (error) {
    const reason = abandoned ?? (error instanceof Error ? error : new Error(String(error)));
    const code = (reason as { code?: string }).code ?? 'ERROR';
    settleOnce({
      type: 'exec-error',
      id: request.id,
      message: reason.message,
      ...(code ? { code } : {}),
    });
    if (code === 'ABORTED' || code === 'TIMEOUT' || code === 'BOOT_TIMEOUT') {
      resetVm(`${code}: ${reason.message}`);
    }
  } finally {
    clearTimeout(watchdog);
    controller.signal.removeEventListener('abort', onAbort);
    port.onDisconnect.removeListener(onDisconnect);
    clearExecFor(port);
  }
}
