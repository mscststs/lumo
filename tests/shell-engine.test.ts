/**
 * The engine switch: when each backend is offered and how the tool describes it.
 *
 * The switch must be inert unless both settings opt in *and* the host can run
 * the VM, and the two tool descriptions must not teach the same filesystem:
 * just-bash's `/` is the library, the Linux guest's `/home/lumo` is.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isUnkernelSupported,
  resolveShellEngine,
} from '@/lib/shell/engine';
import { STORAGE_FIELDS } from '@/lib/platform/storage-schema';
import type { UISettings } from '@/types';
import { shellToolDescription } from '@/lib/shell/descriptor';
import { captureJspi, restoreJspi, setJspi } from './helpers/jspi';

const globals = globalThis as unknown as { chrome?: unknown };

// The probe reads a host fact, and hosts disagree: Node 22 has no
// `WebAssembly.Suspending`, Node 24 enables it. Each case therefore starts from
// a declared "cannot run the VM" state and the native answer is restored at the
// end, so the suite means the same thing on both.
beforeAll(captureJspi);
beforeEach(() => setJspi(false));

afterEach(() => {
  delete globals.chrome;
  vi.unstubAllGlobals();
});

afterAll(restoreJspi);

describe('shell engine selection', () => {
  it('is unavailable without the offscreen API or JSPI', () => {
    expect(isUnkernelSupported()).toBe(false);
    globals.chrome = { offscreen: {} };
    expect(isUnkernelSupported()).toBe(false);
    setJspi(true);
    expect(isUnkernelSupported()).toBe(true);
  });

  it('migrates the old unkernelShell boolean, without letting it outlive the choice', () => {
    const normalize = STORAGE_FIELDS.uiSettings.normalize!;
    const base = STORAGE_FIELDS.uiSettings.defaultValue as UISettings;

    // A config written before the field existed has no `shellEngine` at all, so
    // the retired boolean is the only signal and still opts into the VM.
    const { shellEngine: _omitted, ...withoutField } = base as UISettings & { shellEngine?: unknown };
    void _omitted;
    const legacy = { ...withoutField, unkernelShell: true } as unknown as UISettings;
    expect(normalize(legacy).shellEngine).toBe('unkernel');

    // The reported bug: the stale boolean sat next to an explicit `just-bash`
    // (normalisation used to spread `raw`, so every save carried it forward) and
    // won the OR, so the switch reverted on reload.
    const stale = { ...base, shellEngine: 'just-bash', unkernelShell: true } as unknown as UISettings;
    expect(normalize(stale).shellEngine).toBe('just-bash');

    // ...and the retired key is dropped, so a later save cannot resurrect it.
    expect(normalize(stale)).not.toHaveProperty('unkernelShell');
    expect(normalize(legacy)).not.toHaveProperty('unkernelShell');

    expect(normalize({ ...base, shellEngine: 'unkernel' }).shellEngine).toBe('unkernel');
    expect(normalize(base).shellEngine).toBe('just-bash');
  });

  it('needs both settings, and falls back to just-bash', () => {
    globals.chrome = { offscreen: {} };
    setJspi(true);
    expect(resolveShellEngine({})).toBe('just-bash');
    expect(resolveShellEngine({ programmaticTools: true })).toBe('just-bash');
    expect(resolveShellEngine({ shellEngine: 'unkernel' })).toBe('just-bash');
    expect(resolveShellEngine({ programmaticTools: true })).toBe('just-bash');
    expect(resolveShellEngine({ programmaticTools: true, shellEngine: 'unkernel' })).toBe('unkernel');
    expect(resolveShellEngine({ programmaticTools: true, shellEngine: 'just-bash' })).toBe('just-bash');
  });

  it('keeps a switch through a reload even when the retired boolean is still stored', async () => {
    // The reported symptom: choosing just-bash looked applied, then a reload
    // showed unkernel again — the stale `unkernelShell: true` was written back on
    // every save and won the read.
    const base = STORAGE_FIELDS.uiSettings.defaultValue as UISettings;
    const store: Record<string, unknown> = {
      uiSettings: { ...base, shellEngine: 'unkernel', unkernelShell: true },
    };
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: async (key: string) => ({ [key]: store[key] }),
          set: async (values: Record<string, unknown>) => Object.assign(store, values),
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
    });

    const { storage } = await import('@/lib/platform/storage');
    expect((await storage.getUISettings()).shellEngine).toBe('unkernel');

    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, shellEngine: 'just-bash' });

    // Simulates the reload.
    expect((await storage.getUISettings()).shellEngine).toBe('just-bash');
    expect(store.uiSettings).not.toHaveProperty('unkernelShell');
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
