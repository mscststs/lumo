/**
 * Paths and limits shared by the Linux backend.
 *
 * Kept out of `boot.ts` so the runner (which the integration tests use without a
 * browser) does not import the browser-only boot code, and out of `host.ts` so
 * the process-group runner and the port protocol cannot drift apart.
 */

export const GUEST_HOME = '/home/lumo';
export const GUEST_TMP = '/tmp';
export const GUEST_RUN = '/run/lumo';
export const TOOLS_PATH = '/opt/tools';

export const GUEST_PATH = [
  TOOLS_PATH,
  '/run/kw/bin',
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
  '/usr/lib/kw/bin',
].join(':');

/** `bash` reads this before the script; it records the process-group leader. */
export const BASH_ENV_SCRIPT = '[ -e "$LUMO_PGID_FILE" ] || echo $$ > "$LUMO_PGID_FILE"';

export const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
export const MAX_TIMER_MS = 2 ** 31 - 1;
export const CLEANUP_TIMEOUT_MS = 5_000;

/** Map the tool's `cwd` (a library path) to the guest's. `/` means `$HOME`. */
export function toGuestCwd(cwd?: string): string {
  if (!cwd || cwd === '/') return GUEST_HOME;
  if (cwd === GUEST_HOME || cwd.startsWith(`${GUEST_HOME}/`)) return cwd;
  if (cwd.startsWith('/')) return cwd;
  return `${GUEST_HOME}/${cwd}`;
}

/** Map a guest cwd back to a library path for the bridged commands. */
export function toStorageCwd(guestCwd: string): string {
  if (guestCwd === GUEST_HOME) return '/';
  if (guestCwd.startsWith(`${GUEST_HOME}/`)) return guestCwd.slice(GUEST_HOME.length);
  return guestCwd;
}
