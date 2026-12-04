/**
 * The engine switch: when each backend is offered and how the tool describes it.
 *
 * The switch must be inert unless both settings opt in *and* the host can run
 * the VM, and the two tool descriptions must not teach the same filesystem:
 * just-bash's `/` is the library, the Linux guest's `/home/lumo` is.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  isUnkernelSupported,
  resolveShellEngine,
} from '@/lib/shell/engine';
import { STORAGE_FIELDS } from '@/store/storage-schema';
import type { UISettings } from '@/types';
import { shellToolDescription } from '@/lib/shell/descriptor';

const globals = globalThis as unknown as { chrome?: unknown };

afterEach(() => {
  delete globals.chrome;
  delete (WebAssembly as unknown as { Suspending?: unknown }).Suspending;
});

describe('shell engine selection', () => {
  it('is unavailable without the offscreen API or JSPI', () => {
    expect(isUnkernelSupported()).toBe(false);
    (globalThis as unknown as { chrome: unknown }).chrome = { offscreen: {} };
    expect(isUnkernelSupported()).toBe(false);
    (WebAssembly as unknown as { Suspending: unknown }).Suspending = () => undefined;
    expect(isUnkernelSupported()).toBe(true);
  });

  it('migrates the old unkernelShell boolean to shellEngine', () => {
    const normalize = STORAGE_FIELDS.uiSettings.normalize!;
    const base = STORAGE_FIELDS.uiSettings.defaultValue as UISettings;
    const legacy = { ...base, unkernelShell: true } as unknown as UISettings;
    expect(normalize(legacy).shellEngine).toBe('unkernel');
    expect(normalize({ ...base, shellEngine: 'just-bash' }).shellEngine).toBe('just-bash');
    expect(normalize(base).shellEngine).toBe('just-bash');
  });

  it('needs both settings, and falls back to just-bash', () => {
    (globalThis as unknown as { chrome: unknown }).chrome = { offscreen: {} };
    (WebAssembly as unknown as { Suspending: unknown }).Suspending = () => undefined;
    expect(resolveShellEngine({})).toBe('just-bash');
    expect(resolveShellEngine({ programmaticTools: true })).toBe('just-bash');
    expect(resolveShellEngine({ shellEngine: 'unkernel' })).toBe('just-bash');
    expect(resolveShellEngine({ programmaticTools: true })).toBe('just-bash');
    expect(resolveShellEngine({ programmaticTools: true, shellEngine: 'unkernel' })).toBe('unkernel');
    expect(resolveShellEngine({ programmaticTools: true, shellEngine: 'just-bash' })).toBe('just-bash');
  });

  it('describes the library path of each backend', () => {
    expect(shellToolDescription('just-bash')).toContain('`/notes.md` and `notes.md`');
    const linux = shellToolDescription('unkernel');
    expect(linux).toContain('`$HOME`');
    expect(linux).toContain('/home/lumo');
    expect(linux).toContain('relative to `$HOME`');
    expect(linux).toContain('never prefix');
    expect(linux).toContain('no guest network');
  });
});
