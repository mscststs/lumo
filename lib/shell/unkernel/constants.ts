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

/**
 * No `/opt/tools` and no extra mount: `jq` and `rg` are Alpine packages inside the
 * image now. The earlier Debian image had neither, so they were vendored as
 * static aarch64 binaries and mounted read-only at `/opt/tools`, which also had
 * to sit first on `PATH`. The image owning them keeps `PATH` the stock one.
 */
export const GUEST_PATH = [
  '/run/kw/bin',
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
  '/usr/lib/kw/bin',
].join(':');

/**
 * The image's package manager, in one place.
 *
 * Two things need this path and must not drift: the boot stub that moves the
 * binary aside (so an absolute path cannot bypass the policy) and the host
 * command that forwards read-only queries to the moved binary. `apk` is the only
 * package manager the image has; `apt`/`dpkg` do not exist there.
 */
export const GUEST_PACKAGE_MANAGER = { name: 'apk', path: '/sbin/apk' } as const;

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

/**
 * Map a guest *path argument* back to the library, before it is resolved.
 *
 * `toStorageCwd` covers the process's working directory; this covers the other
 * half of what the kernel gives a process — its root. A bridged command runs
 * outside the guest's mount namespace, so an absolute argument arrives in the
 * guest's coordinates (`~/out.txt` reaches us as `/home/lumo/out.txt`, because
 * the guest shell expanded it) while the file it names lives at the library
 * root. Projecting the prefix here is the equivalent of `chroot`, and the same
 * reason `proot` rewrites path *syscall arguments* and not shell argv: only this
 * layer knows what a path is.
 *
 * Only a leading `GUEST_HOME` is projected. Relative arguments stay relative (so
 * `home/lumo/x` still names that library path), `/tmp` is bind-mounted at the same
 * name in the library, and `/skills` is already the library's `skills/` in the
 * guest.
 */
export function toStorageArg(path: string): string {
  if (path === GUEST_HOME) return '/';
  if (path.startsWith(`${GUEST_HOME}/`)) return path.slice(GUEST_HOME.length);
  return path;
}
