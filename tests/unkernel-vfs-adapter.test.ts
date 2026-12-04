/**
 * The 9p mount adapter over Lumo's real file library.
 *
 * No VM: every method is exercised directly, so the inline (non-integration)
 * suite covers the POSIX shapes the guest relies on — open handles, append,
 * truncation, directory renames and the deliberate EOPNOTSUPP for links.
 */

import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { fileStorage } from '@/lib/mcp/file-storage';
import { LumoFileSystem } from '@/lib/shell/vfs';
import { UnkernelVfs } from '@/lib/shell/unkernel/vfs-adapter';

async function makeAdapter(): Promise<UnkernelVfs> {
  await fileStorage.clearFiles().catch(() => undefined);
  await fileStorage.writeFile('notes.md', '# Notes\n');
  await fileStorage.writeFile('dir/a.txt', 'alpha\n');
  const fs = new LumoFileSystem();
  await fs.refresh();
  return new UnkernelVfs(fs);
}

const flags = (over: Partial<{ read: boolean; write: boolean; truncate: boolean; append: boolean }> = {}) => ({
  read: true,
  write: false,
  truncate: false,
  append: false,
  ...over,
});

describe('UnkernelVfs', () => {
  let vfs: UnkernelVfs;
  beforeEach(async () => {
    vfs = await makeAdapter();
  });

  it('describes the mount root and its entries', async () => {
    expect(await vfs.getattr('/')).toMatchObject({ type: 'dir', mode: 0o755 });
    const names = (await vfs.readdir('/')).map((entry) => entry.name).sort();
    expect(names).toEqual(['dir', 'notes.md']);
    expect(await vfs.getattr('/notes.md')).toMatchObject({ type: 'file', size: 8, mode: 0o644 });
  });

  it('reads, writes and appends through an open handle', async () => {
    const handle = (await vfs.open('/notes.md', flags({ write: true }))) as Required<
      Awaited<ReturnType<UnkernelVfs['open']>>
    >;
    expect(await handle.read(2, 5)).toEqual(new TextEncoder().encode('Notes'));
    await handle.write(0, new TextEncoder().encode('#'));
    await handle.close();
    expect(await fileStorage.readFileAsText('notes.md')).toBe('# Notes\n');

    const appended = (await vfs.open('/notes.md', flags({ write: true, append: true }))) as Required<
      Awaited<ReturnType<UnkernelVfs['open']>>
    >;
    await appended.write(0, new TextEncoder().encode('more\n'));
    await appended.close();
    expect(await fileStorage.readFileAsText('notes.md')).toBe('# Notes\nmore\n');
  });

  it('truncates on open and on setattr', async () => {
    const handle = (await vfs.open('/notes.md', flags({ write: true, truncate: true }))) as Required<
      Awaited<ReturnType<UnkernelVfs['open']>>
    >;
    await handle.close();
    expect(await fileStorage.readFileAsText('notes.md')).toBe('');

    const grown = (await vfs.open('/notes.md', flags({ write: true }))) as Required<
      Awaited<ReturnType<UnkernelVfs['open']>>
    >;
    await grown.write(0, new TextEncoder().encode('abc'));
    await grown.setattr({ size: 5 });
    await grown.close();
    expect(((await fileStorage.readFileAsText('notes.md')) ?? '').length).toBe(5);
  });

  it('creates, lists and removes files and directories', async () => {
    const created = (await vfs.create('/new.txt', 0o600)) as Required<
      Awaited<ReturnType<UnkernelVfs['create']>>
    >;
    await created.write(0, new TextEncoder().encode('x'));
    await created.close();
    expect(await fileStorage.readFileAsText('new.txt')).toBe('x');
    expect((await vfs.getattr('/new.txt')).mode).toBe(0o600);
    await expect(vfs.create('/new.txt', 0o644)).rejects.toMatchObject({ code: 'EEXIST' });

    await vfs.mkdir('/sub', 0o755);
    expect((await vfs.readdir('/')).map((entry) => entry.name)).toContain('sub');
    await vfs.remove('/new.txt', false);
    expect(await fileStorage.getMetadata('new.txt')).toBeNull();
    await expect(vfs.remove('/sub', false)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('renames files and empty directories', async () => {
    await vfs.rename('/notes.md', '/renamed.md');
    expect(await fileStorage.readFileAsText('renamed.md')).toBe('# Notes\n');
    expect(await fileStorage.getMetadata('notes.md')).toBeNull();

    await vfs.mkdir('/empty', 0o755);
    await vfs.rename('/empty', '/moved');
    expect((await vfs.getattr('/moved')).type).toBe('dir');
    await expect(vfs.getattr('/empty')).rejects.toBeTruthy();
  });

  it('rejects operations the flat store cannot represent', async () => {
    await expect(vfs.symlink()).rejects.toMatchObject({ code: 'EOPNOTSUPP' });
    await expect(vfs.link()).rejects.toMatchObject({ code: 'EPERM' });
    await expect(vfs.readlink()).rejects.toMatchObject({ code: 'EINVAL' });
  });

  it('reports missing paths and non-directories as errno codes', async () => {
    await expect(vfs.open('/missing', flags())).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(vfs.readdir('/notes.md')).rejects.toBeTruthy();
  });

  it('reports a statfs the guest can size', async () => {
    expect(await vfs.statfs()).toMatchObject({ bsize: 4096, namelen: 255 });
  });

  it('marks mutations dirty for the host cache invalidation', async () => {
    expect(vfs.consumeDirty()).toBe(false);
    const handle = (await vfs.open('/notes.md', flags({ write: true }))) as Required<
      Awaited<ReturnType<UnkernelVfs['open']>>
    >;
    await handle.write(0, new TextEncoder().encode('x'));
    await handle.close();
    expect(vfs.consumeDirty()).toBe(true);
    expect(vfs.consumeDirty()).toBe(false);
  });
});
