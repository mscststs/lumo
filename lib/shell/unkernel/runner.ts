/**
 * Run one script on the guest, with a bounded lifetime and no survivors.
 *
 * A shell tool call must not leak a background process into the shared VM: the
 * next window's script would inherit it, and the guest would keep burning the
 * one CPU. Each script therefore runs as its own session (`setsid`), records its
 * process-group id from a `BASH_ENV` prologue, and the group is terminated when
 * the call ends — on success, timeout, abort or a host disconnect.
 *
 * The script is staged in `/run/lumo` (tmpfs) instead of passed as an argument:
 * `bash -s` would leave the script on stdin, so a script that reads stdin (a
 * `curl -d @-`, `cat`) would consume its own source. A file also removes the
 * argv size limit and gives error messages a real path.
 */

import {
  BASH_ENV_SCRIPT,
  CLEANUP_TIMEOUT_MS,
  GUEST_HOME,
  GUEST_PATH,
  GUEST_RUN,
  MAX_OUTPUT_BYTES,
  MAX_TIMER_MS,
  toGuestCwd,
} from './constants';
import type { GuestKernel } from './types';

export interface RunScriptOptions {
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  conversationId?: string;
  /** Extra environment for the script (the base environment is always set). */
  env?: Record<string, string>;
}

export interface RunScriptResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  /** The caller's signal fired (a turn abort, a closed panel). */
  aborted: boolean;
}

export async function runGuestScript(
  kernel: GuestKernel,
  command: string,
  options: RunScriptOptions = {},
): Promise<RunScriptResult> {
  const token = crypto.randomUUID();
  const scriptPath = `${GUEST_RUN}/${token}.sh`;
  const pgidPath = `${GUEST_RUN}/${token}.pgid`;
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const external = options.signal;
  const onAbort = (): void => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onAbort, { once: true });
  }
  if (options.timeoutMs && options.timeoutMs > 0) {
    timer = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
      },
      Math.min(options.timeoutMs, MAX_TIMER_MS),
    );
  }

  let stdout = '';
  let stderr = '';
  let exitCode = 1;
  let aborted = false;

  try {
    const write = await kernel.exec('sh', ['-c', `cat > ${scriptPath}`], {
      user: 'root',
      input: command,
      signal: controller.signal,
      maxBuffer: MAX_OUTPUT_BYTES,
    });
    if (write.exitCode !== 0) {
      throw new Error(write.stderr || 'could not stage the script');
    }

    const env: Record<string, string> = {
      HOME: GUEST_HOME,
      USER: 'root',
      LOGNAME: 'root',
      SHELL: '/bin/bash',
      PATH: GUEST_PATH,
      TMPDIR: '/tmp',
      BASH_ENV: `${GUEST_RUN}/env.sh`,
      LUMO_PGID_FILE: pgidPath,
      ...(options.conversationId ? { LUMO_CONVERSATION_ID: options.conversationId } : {}),
      ...options.env,
    };

    const result = await kernel.exec('setsid', ['-w', 'bash', scriptPath], {
      user: 'root',
      cwd: toGuestCwd(options.cwd),
      env,
      signal: controller.signal,
      maxBuffer: MAX_OUTPUT_BYTES,
    });
    stdout = result.stdout;
    stderr = result.stderr;
    exitCode = result.exitCode ?? (result.signal ? 128 + result.signal : 1);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    aborted = !timedOut;
    if (timedOut) {
      stderr = `bash: script exceeded its execution deadline (${options.timeoutMs}ms)\n`;
      exitCode = 124;
    }
  } finally {
    if (timer) clearTimeout(timer);
    external?.removeEventListener('abort', onAbort);
    // Always reap the group: a successful script may have left a background
    // process, and an aborted one certainly has.
    await killGroup(kernel, pgidPath);
    await kernel
      .exec('sh', ['-c', `rm -f ${scriptPath} ${pgidPath}`], {
        user: 'root',
        signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
      })
      .catch(() => undefined);
  }

  return { stdout, stderr, exitCode, timedOut, aborted };
}

async function killGroup(kernel: GuestKernel, pgidPath: string): Promise<void> {
  try {
    await kernel.exec(
      'sh',
      [
        '-c',
        `PG=$(cat ${pgidPath} 2>/dev/null); if [ -n "$PG" ]; then kill -TERM -$PG 2>/dev/null; sleep 0.05; kill -KILL -$PG 2>/dev/null; fi`,
      ],
      { user: 'root', signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) },
    );
  } catch {
    // The VM exited or the cleanup deadline passed; nothing useful to report.
  }
}

/** Stage the `BASH_ENV` prologue and the directories a run needs. */
export async function prepareGuest(kernel: GuestKernel): Promise<void> {
  const script = [
    `mkdir -p ${GUEST_HOME}/tmp ${GUEST_RUN}`,
    // The library's tmp/ becomes the machine's /tmp, so a spill the host writes
    // is readable by the script and file_read sees the script's temp files.
    `mount --bind ${GUEST_HOME}/tmp /tmp 2>/dev/null || true`,
    // Compatibility net for skills and habits that spell the library root as
    // `/skills`: the real directory is $HOME/skills. Relative paths and ~ are
    // still the documented form; this only stops an absolute path from failing.
    `ln -sfn ${GUEST_HOME}/skills /skills`,
    // Package managers are policy-blocked: the guest has no network device, so
    // they cannot reach a registry, but apt waits on DNS for ~11s before saying
    // so. Replace the entry points so even `/usr/bin/apt-get` fails at once with
    // the policy message. The original is kept for diagnostics only.
    `for bin in /usr/bin/apt /usr/bin/apt-get /usr/bin/aptitude /usr/sbin/apt-get /usr/bin/dpkg; do`,
    `  [ -e "$bin.lumo-stub" ] && continue`,
    `  if [ -e "$bin" ] && [ ! -e "$bin.lumo-real" ]; then mv "$bin" "$bin.lumo-real"; fi`,
    `  name=$(basename "$bin")`,
    `  printf '#!/bin/sh\\necho "%s: package installation is disabled in the Linux shell." >&2\\nexit 1\\n' "$name" > "$bin"`,
    `  chmod 755 "$bin"`,
    `  : > "$bin.lumo-stub"`,
    `done`,
    // curl/wget are host commands (browser fetch); make absolute paths use them
    // too, so `/usr/bin/curl` is never the network-less distro binary.
    `if [ -x /run/kw/bin/curl ]; then ln -sfn /run/kw/bin/curl /usr/bin/curl; fi`,
    `if [ -x /run/kw/bin/wget ]; then ln -sfn /run/kw/bin/wget /usr/bin/wget; fi`,
    `printf '%s\\n' '${BASH_ENV_SCRIPT.replace(/'/g, `'\\''`)}' > ${GUEST_RUN}/env.sh`,
  ].join('\n');
  const result = await kernel.exec('sh', ['-c', script], { user: 'root', cwd: '/' });
  if (result.exitCode !== 0) {
    throw new Error(`guest setup failed: ${result.stderr || result.stdout}`);
  }
}
