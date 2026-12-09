/**
 * What a host command is allowed to see of the library.
 *
 * `libraryView` is a proxy with two rules (writes are reported; the shell's
 * synthetic `/dev`, `/etc`, `/proc` nodes are hidden), and both were previously
 * only covered indirectly through a booted VM. The proxy is pure JavaScript, so
 * it can be pinned here without assets or a kernel.
 */

import { describe, expect, it } from 'vitest';
import type { LumoFileSystem } from '@/lib/shell/vfs';
import { normalizeVfsPath } from '@/lib/shell/vfs';
import { libraryView } from '@/lib/shell/unkernel/library-view';

/** The subset of `LumoFileSystem` the view touches, recording what it was asked. */
function fakeLibrary() {
  const calls: string[] = [];
  const files: Record<string, string> = { '/notes.md': 'hello' };
  const target = {
    writeFile: async (path: string, content: string) => {
      calls.push(`writeFile:${path}`);
      files[path] = content;
    },
    readFile: async (path: string) => {
      calls.push(`readFile:${path}`);
      return files[path] ?? '';
    },
    stat: async (path: string) => {
      calls.push(`stat:${path}`);
      return { isDirectory: false, isSymbolicLink: false, size: 0, mtimeMs: 0 };
    },
    readdir: async (path: string) => {
      calls.push(`readdir:${path}`);
      return ['notes.md', 'dev', 'etc', 'proc'];
    },
    readdirWithFileTypes: async (path: string) => {
      calls.push(`readdirWithFileTypes:${path}`);
      return [{ name: 'notes.md' }, { name: 'dev' }, { name: 'proc' }, { name: 'etc' }];
    },
    resolvePath: (base: string, path: string) =>
      normalizeVfsPath(path.startsWith('/') ? path : `${base}/${path}`),
  };
  return { target: target as unknown as LumoFileSystem, calls, files };
}

describe('libraryView', () => {
  it('reports every write so the guest cache can be dropped', async () => {
    const { target, calls, files } = fakeLibrary();
    const view = libraryView(target, () => calls.push('dirty'));
    await view.writeFile('/notes.md', 'changed');
    expect(calls).toEqual(['dirty', 'writeFile:/notes.md']);
    expect(files['/notes.md']).toBe('changed');
  });

  it('hides the shell’s synthetic nodes from reads, writes and listings', async () => {
    const { target } = fakeLibrary();
    const view = libraryView(target, () => {});
    await expect(view.stat('/etc/os-release')).rejects.toThrow(/ENOENT/);
    await expect(view.writeFile('/proc/version', 'x')).rejects.toThrow(/ENOENT/);
    // `ls /` must not offer a `dev` that the Linux guest already has for real.
    expect(await view.readdir('/')).toEqual(['notes.md']);
    expect((await view.readdirWithFileTypes('/')).map((entry) => entry.name)).toEqual(['notes.md']);
  });

  it('passes the devices the VFS implements through as sinks', async () => {
    const { target, calls } = fakeLibrary();
    const view = libraryView(target, () => calls.push('dirty'));
    // Reads are forwarded as well; the real VFS answers with an empty body.
    expect(await view.readFile('/dev/null')).toBe('');
    /* `curl -o /dev/null` must not be an ENOENT, and must not pretend the library
     * changed: the VFS discards the write, so the guest cache stays valid. */
    await view.writeFile('/dev/null', 'body');
    expect(calls).toEqual(['readFile:/dev/null', 'writeFile:/dev/null']);
    // The device is not a window into the rest of `/dev`.
    await expect(view.stat('/dev')).rejects.toThrow(/ENOENT/);
  });

  it('projects the guest root before an absolute argument is resolved', async () => {
    const { target } = fakeLibrary();
    const view = libraryView(target, () => {});
    // `curl -o ~/out.txt`: the guest shell expanded `~` before the bridge saw it.
    expect(view.resolvePath('/', '/home/lumo/out.txt')).toBe('/out.txt');
    expect(view.resolvePath('/proj', '/home/lumo/s.js')).toBe('/s.js');
    expect(view.resolvePath('/proj', '/home/lumo')).toBe('/');
    // A relative argument is a library path and must not be rewritten.
    expect(view.resolvePath('/', 'home/lumo/out.txt')).toBe('/home/lumo/out.txt');
    // `/tmp` is bind-mounted at the same name, `/skills` is `$HOME/skills` already.
    expect(view.resolvePath('/', '/tmp/a')).toBe('/tmp/a');
    expect(view.resolvePath('/', '/skills/x.md')).toBe('/skills/x.md');
  });

  it('leaves ordinary paths untouched', async () => {
    const { target, calls } = fakeLibrary();
    const view = libraryView(target, () => calls.push('dirty'));
    expect(await view.readFile('/notes.md')).toBe('hello');
    await view.stat('/notes.md');
    expect(calls.join(',')).toContain('readFile:/notes.md');
  });
});
