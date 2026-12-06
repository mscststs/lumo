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
    await expect(view.readFile('/dev/null')).rejects.toThrow(/ENOENT/);
    await expect(view.stat('/etc/os-release')).rejects.toThrow(/ENOENT/);
    await expect(view.writeFile('/proc/version', 'x')).rejects.toThrow(/ENOENT/);
    // `ls /` must not offer a `dev` that the Linux guest already has for real.
    expect(await view.readdir('/')).toEqual(['notes.md']);
    expect((await view.readdirWithFileTypes('/')).map((entry) => entry.name)).toEqual(['notes.md']);
  });

  it('leaves ordinary paths untouched', async () => {
    const { target, calls } = fakeLibrary();
    const view = libraryView(target, () => calls.push('dirty'));
    expect(await view.readFile('/notes.md')).toBe('hello');
    await view.stat('/notes.md');
    expect(calls.join(',')).toContain('readFile:/notes.md');
  });
});
