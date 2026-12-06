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
 * It is a separate module so that "what a host command may see" has one home and
 * can be exercised without building the whole command table.
 */

import { isVirtualVfsPath, type LumoFileSystem } from '../vfs';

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
  return typeof path === 'string' && isVirtualVfsPath(path);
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
          if (hidden(args[0]) || hidden(args[1])) deny(String(args[0]));
          onWrite();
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
      return bound;
    },
  });
}
