/**
 * The bridge between the Linux guest's 9p mount and Lumo's file library.
 *
 * The library (IndexedDB, `fileStorage`) is a whole-file store with async
 * methods and no inodes. A POSIX file system needs open handles with random
 * access, cheap attributes and stable identity, so the adapter:
 *
 *  - buffers an opened file in memory and writes it back on close/fsync (a
 *    script's `echo > f; cat f` sees its own write immediately),
 *  - derives a stable inode from the path (renames change it, which only costs a
 *    cache miss),
 *  - reports POSIX-shaped modes (0644/0755) and the mount root as the library
 *    root, so `/notes.md` in the guest is `notes.md` in the library,
 *  - answers symlink/link with `EOPNOTSUPP`/`EPERM` rather than pretending: the
 *    flat store cannot represent them, exactly like the just-bash VFS.
 *
 * Cross-writer visibility is not this class's job: the host drops the guest's
 * page cache (and 9p attribute cache) whenever the library changed, before the
 * next script and after a host command writes. Caching the bytes here would
 * reintroduce the staleness that drop exists to remove.
 */

import { isVirtualVfsPath, type LumoFileSystem } from '../vfs';

export interface GuestFsAttributes {
  type: 'file' | 'dir' | 'symlink';
  mode?: number;
  size?: number;
  uid?: number;
  gid?: number;
  mtimeMs?: number;
  ctimeMs?: number;
  ino?: number;
}

export interface GuestDirEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink';
  ino?: number;
}

export interface GuestOpenFlags {
  read: boolean;
  write: boolean;
  truncate: boolean;
  append: boolean;
}

export interface GuestFileHandle {
  read(offset: number, length: number): Promise<Uint8Array>;
  write?(offset: number, data: Uint8Array): Promise<number>;
  getattr?(): Promise<GuestFsAttributes>;
  setattr?(attr: { size?: number; mode?: number; mtimeMs?: number }): Promise<void>;
  fsync?(): Promise<void>;
  close?(): Promise<void>;
}

const FILE_MODE = 0o644;
const DIR_MODE = 0o755;
const BLOCK_SIZE = 4096;
/** A fixed, generous view of the quota; the browser enforces the real one. */
const VIRTUAL_BLOCKS = 262_144;

function fsError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

function enoent(path: string): Error {
  return fsError('ENOENT', `ENOENT: no such file or directory, open '${path}'`);
}

function hashPath(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) || 1;
}

export class UnkernelVfs {
  private fs: LumoFileSystem;
  /** Set by any mutation; the host uses it to invalidate the guest's caches. */
  private dirty = false;

  constructor(fs: LumoFileSystem) {
    this.fs = fs;
  }

  /** Swap in the per-execution file system (see the conversation-id note). */
  setFileSystem(fs: LumoFileSystem): void {
    this.fs = fs;
    this.dirty = false;
  }

  current(): LumoFileSystem {
    return this.fs;
  }

  touch(): void {
    this.dirty = true;
  }

  consumeDirty(): boolean {
    const was = this.dirty;
    this.dirty = false;
    return was;
  }

  private ino(path: string): number {
    return hashPath(path);
  }

  async getattr(path: string): Promise<GuestFsAttributes> {
    if (isVirtualVfsPath(path)) throw enoent(path);
    const stat = await this.fs.stat(path);
    return {
      type: stat.isDirectory ? 'dir' : 'file',
      mode: stat.mode,
      // 9p derives `st_blocks` from the size; a directory with size 0 makes
      // `du` report 0 for every library directory. POSIX filesystems report a
      // block-sized directory, which is what tools expect.
      size: stat.isDirectory ? 4096 : stat.size,
      mtimeMs: stat.mtime.getTime(),
      ctimeMs: stat.mtime.getTime(),
      ino: this.ino(path),
    };
  }

  async readdir(path: string): Promise<GuestDirEntry[]> {
    if (isVirtualVfsPath(path)) throw enoent(path);
    const entries = (await this.fs.readdirWithFileTypes(path)) as Array<{
      name: string;
      isFile: boolean;
      isDirectory: boolean;
      isSymbolicLink: boolean;
    }>;
    return entries
      .map((entry): GuestDirEntry => ({
        name: entry.name,
        type: entry.isDirectory ? 'dir' : entry.isSymbolicLink ? 'symlink' : 'file',
        ino: this.ino(`${path.replace(/\/$/, '')}/${entry.name}`),
      }))
      // The guest has its own /dev, /etc and /proc; the mount must not expose the
      // just-bash shell's synthetic copies as user files.
      .filter((entry) => !isVirtualVfsPath(`${path.replace(/\/$/, '')}/${entry.name}`));
  }

  async open(path: string, flags: GuestOpenFlags): Promise<GuestFileHandle> {
    if (isVirtualVfsPath(path)) throw enoent(path);
    const exists = await this.fs.exists(path);
    if (exists) {
      const stat = await this.fs.stat(path);
      if (stat.isDirectory) {
        throw fsError('EISDIR', `EISDIR: illegal operation on a directory, open '${path}'`);
      }
    } else if (!flags.write) {
      throw enoent(path);
    }

    let data = exists && !flags.truncate ? await this.fs.readFileBuffer(path) : new Uint8Array();
    let pending = flags.truncate || !exists;
    const self = this;

    const flush = async (): Promise<void> => {
      if (!pending) return;
      pending = false;
      self.touch();
      await self.fs.writeFile(path, data);
    };

    return {
      async read(offset, length) {
        return data.slice(offset, offset + length);
      },
      async write(offset, chunk) {
        if (!flags.write) {
          throw fsError('EACCES', `EACCES: permission denied, open '${path}'`);
        }
        const at = flags.append ? data.length : offset;
        const end = at + chunk.length;
        if (end > data.length) {
          const next = new Uint8Array(end);
          next.set(data);
          data = next;
        }
        data.set(chunk, at);
        pending = true;
        return chunk.length;
      },
      async getattr() {
        await flush();
        return self.getattr(path);
      },
      async setattr(attr) {
        if (typeof attr.size === 'number') {
          const next = new Uint8Array(attr.size);
          next.set(data.slice(0, attr.size));
          data = next;
          pending = true;
        }
        await flush();
        if (typeof attr.mode === 'number') {
          self.touch();
          await self.fs.chmod(path, attr.mode);
        }
        if (typeof attr.mtimeMs === 'number') {
          self.touch();
          const date = new Date(attr.mtimeMs);
          await self.fs.utimes(path, date, date);
        }
      },
      async fsync() {
        await flush();
      },
      async close() {
        await flush();
      },
    };
  }

  async create(path: string, mode: number): Promise<GuestFileHandle> {
    if (isVirtualVfsPath(path)) throw enoent(path);
    if (await this.fs.exists(path)) {
      throw fsError('EEXIST', `EEXIST: file already exists, open '${path}'`);
    }
    this.touch();
    await this.fs.writeFile(path, new Uint8Array());
    if (mode) await this.fs.chmod(path, mode);
    return this.open(path, { read: true, write: true, truncate: false, append: false });
  }

  async mkdir(path: string, mode: number): Promise<void> {
    if (isVirtualVfsPath(path)) throw enoent(path);
    if (await this.fs.exists(path)) {
      throw fsError('EEXIST', `EEXIST: file already exists, mkdir '${path}'`);
    }
    this.touch();
    await this.fs.mkdir(path, { recursive: false });
    if (mode) await this.fs.chmod(path, mode);
  }

  async remove(path: string, dir: boolean): Promise<void> {
    if (isVirtualVfsPath(path)) throw enoent(path);
    const exists = await this.fs.exists(path);
    if (!exists) {
      throw fsError('ENOENT', `ENOENT: no such file or directory, unlink '${path}'`);
    }
    const stat = await this.fs.stat(path);
    if (dir && !stat.isDirectory) {
      throw fsError('ENOTDIR', `ENOTDIR: not a directory, rmdir '${path}'`);
    }
    if (!dir && stat.isDirectory) {
      throw fsError('EISDIR', `EISDIR: illegal operation on a directory, unlink '${path}'`);
    }
    this.touch();
    await this.fs.rm(path, { recursive: false, force: false });
  }

  /**
   * Move a file or directory.
   *
   * `LumoFileSystem.mv` moves a directory by moving the files under it; an empty
   * directory has nothing to move and it throws "Nothing found". The fallback
   * creates the destination directory and removes the source record, which is
   * what a POSIX rename does.
   */
  async rename(from: string, to: string): Promise<void> {
    if (isVirtualVfsPath(from) || isVirtualVfsPath(to)) throw enoent(from);
    const stat = await this.fs.stat(from).catch(() => null);
    if (!stat) throw enoent(from);
    try {
      this.touch();
      await this.fs.mv(from, to);
      return;
    } catch (error) {
      if (!stat.isDirectory) throw error;
      const entries = await this.fs.readdir(from);
      if (entries.length > 0) throw error;
      this.touch();
      await this.fs.mkdir(to, { recursive: true });
      await this.fs.rm(from, { recursive: true, force: false });
    }
  }

  async setattr(
    path: string,
    attr: { mode?: number; size?: number; mtimeMs?: number },
  ): Promise<void> {
    if (isVirtualVfsPath(path)) throw enoent(path);
    if (typeof attr.mode === 'number') {
      this.touch();
      await this.fs.chmod(path, attr.mode);
    }
    if (typeof attr.size === 'number') {
      const current = await this.fs.readFileBuffer(path);
      const next = new Uint8Array(attr.size);
      next.set(current.slice(0, attr.size));
      this.touch();
      await this.fs.writeFile(path, next);
    }
    if (typeof attr.mtimeMs === 'number') {
      const date = new Date(attr.mtimeMs);
      this.touch();
      await this.fs.utimes(path, date, date);
    }
  }

  async statfs(): Promise<{
    bsize: number;
    blocks: number;
    bfree: number;
    bavail: number;
    namelen: number;
  }> {
    return {
      bsize: BLOCK_SIZE,
      blocks: VIRTUAL_BLOCKS,
      bfree: VIRTUAL_BLOCKS - 1,
      bavail: VIRTUAL_BLOCKS - 1,
      namelen: 255,
    };
  }

  async symlink(): Promise<never> {
    throw fsError('EOPNOTSUPP', 'EOPNOTSUPP: symlinks are not supported by the Lumo file library');
  }

  async readlink(): Promise<never> {
    throw fsError('EINVAL', 'EINVAL: invalid argument, readlink');
  }

  async link(): Promise<never> {
    throw fsError('EPERM', 'EPERM: hard links are not supported by the Lumo file library');
  }
}
