/**
 * The library as the Linux backend must see it.
 *
 * `createHostCommands` runs just-bash's own command implementations inside a VM,
 * and those implementations expect a `LumoFileSystem` rooted at the library. Two
 * things have to be true for that to be safe, and both live here rather than in
 * the command table:
 *
 *  - **Writes are reported.** just-bash commands write through `ctx.fs`
 *    directly (zip, node's fs, yq -i, `mcp --output`, `curl -o`), so the mount
 *    adapter's open-handle tracking never sees them; marking dirty lets the guest
 *    drop its cache before the next command in the script.
 *  - **The shell's synthetic nodes are hidden.** `/dev`, `/etc` and `/proc` only
 *    exist for the just-bash VFS; the Linux guest has real ones, and treating the
 *    synthetic copies as user files would put a fake `dev/null` in the library.
 *
 * The two devices the VFS implements as sinks (`/dev/null`, `/dev/zero`) are the
 * exception: they are passed through, because `curl -o /dev/null` (and `node`'s
 * `fs.writeFileSync('/dev/null', …)`, `zip`, `mcp --output`) is how a script
 * discards a body, and the VFS already swallows those writes instead of storing
 * them. Denying them turned the idiom into `ENOENT: … '/dev/null'`.
 *
 *  - **The guest owns the paths.** A bridged command runs outside the guest's
 *    mount namespace, so an absolute argument arrives in the guest's coordinates
 *    while the file it names lives at the library root. `resolvePath` is where
 *    that projection happens (see `toStorageArg`), because it is the single
 *    entry point every command uses before touching the fs — the same reason
 *    `proot` rewrites path syscall arguments and never shell argv.
 *
 * It is a separate module so that "what a host command may see" has one home and
 * can be exercised without building the whole command table.
 */

import { toStorageArg } from './constants';
import { isVirtualVfsPath, normalizeVfsPath, type LumoFileSystem } from '../vfs';

/**
 * Synthetic paths a host command may use as a sink.
 *
 * They stay inside the virtual namespace — nothing is written to storage — but
 * the devices still behave like the real ones, which is what scripts expect.
 */
const PASSTHROUGH_DEVICES = new Set(['/dev/null', '/dev/zero']);

const WRITE_METHODS = new Set([
  'writeFile',
  'appendFile',
  'rm',
  'mv',
  'cp',
  'mkdir',
  'chmod',
  'utimes',
  'createExclusive',
]);

const HIDDEN_READ_METHODS = new Set([
  'stat',
  'lstat',
  'exists',
  'readFile',
  'readFileBytes',
  'readFileBuffer',
]);

function hidden(path: unknown): boolean {
  if (typeof path !== 'string' || !isVirtualVfsPath(path)) return false;
  return !PASSTHROUGH_DEVICES.has(normalizeVfsPath(path));
}

/** A write the VFS discards: reporting it dirty would drop a cache for nothing. */
function discards(path: unknown): boolean {
  return typeof path === 'string' && PASSTHROUGH_DEVICES.has(normalizeVfsPath(path));
}

export function libraryView(fs: LumoFileSystem, onWrite: () => void): LumoFileSystem {
  const deny = (path: string): never => {
    const error = new Error(`ENOENT: no such file or directory, '${path}'`) as Error & {
      code?: string;
    };
    error.code = 'ENOENT';
    throw error;
  };
  return new Proxy(fs, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      const bound = value.bind(target) as (...args: unknown[]) => unknown;
      if (typeof property !== 'string') return bound;

      // `async` on the wrappers, not just on the methods they call: a denied
      // path must reach the caller as a rejected promise, the same way a missing
      // file does. A synchronous throw here would escape a caller that only
      // `await`s the result (and made the difference visible only from a VM).
      if (WRITE_METHODS.has(property)) {
        return async (...args: unknown[]) => {
          // `mv`/`cp` name the destination second; every other write method names
          // it first. A discarded write (`-o /dev/null`) changes nothing, so the
          // guest's cache does not need dropping for it.
          const destination = property === 'mv' || property === 'cp' ? args[1] : args[0];
          if (hidden(args[0]) || hidden(destination)) deny(String(args[0]));
          if (!discards(destination)) onWrite();
          return bound(...args);
        };
      }
      if (HIDDEN_READ_METHODS.has(property)) {
        return async (...args: unknown[]) => {
          if (hidden(args[0])) deny(String(args[0]));
          return bound(...args);
        };
      }
      if (property === 'readdir') {
        return async (path: string) => {
          if (hidden(path)) deny(path);
          const names = (await bound(path)) as string[];
          return names.filter((name) => !isVirtualVfsPath(`${path.replace(/\/$/, '')}/${name}`));
        };
      }
      if (property === 'readdirWithFileTypes') {
        return async (path: string) => {
          if (hidden(path)) deny(path);
          const entries = (await bound(path)) as Array<{ name: string }>;
          return entries.filter(
            (entry) => !isVirtualVfsPath(`${path.replace(/\/$/, '')}/${entry.name}`),
          );
        };
      }
      if (property === 'resolvePath') {
        // The kernel's root, for a command that only has its cwd: `~/x` reaches
        // this layer as `/home/lumo/x` and must name the library's `x`.
        return (base: string, path: string) => bound(base, toStorageArg(path));
      }
      return bound;
    },
  });
}
