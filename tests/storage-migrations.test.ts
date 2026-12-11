/**
 * The version-gated migration pass.
 *
 * Three properties matter and none of them is visible from a single run:
 * a fresh profile runs everything once, a profile that already carries the stamp
 * does no work at all, and a migration that throws is retried rather than
 * recorded as done.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const runs = vi.hoisted(() => [] as string[]);
const fail = vi.hoisted(() => ({ current: false }));

vi.mock('@/lib/platform/storage', () => ({
  dropLegacyConversationsKey: async () => {
    runs.push('drop-legacy-conversations');
  },
  migrateLegacyPanelCount: async () => {
    runs.push('panel-count-to-order');
    if (fail.current) throw new Error('migration exploded');
  },
}));

const { runMigrations } = await import('@/lib/platform/migrations');

let store: Record<string, unknown> = {};
let failWrites = false;

beforeEach(() => {
  runs.length = 0;
  fail.current = false;
  failWrites = false;
  store = {};
  const g = globalThis as unknown as { chrome: unknown };
  g.chrome = {
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const key of list) if (key in store) out[key] = store[key];
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          if (failWrites) throw new Error('quota exceeded');
          Object.assign(store, items);
        },
        remove: async () => {},
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  };
});

describe('runMigrations', () => {
  it('runs every migration once on a fresh profile and records the version', async () => {
    await runMigrations();
    expect(runs).toEqual(['drop-legacy-conversations', 'panel-count-to-order']);
    expect(store.migrationVersion).toBe(1);
  });

  it('does nothing when the stored version is already current', async () => {
    store.migrationVersion = 1;
    await runMigrations();
    expect(runs).toEqual([]);
    expect(store.migrationVersion).toBe(1);
  });

  it('leaves the stamp unwritten when one migration fails, so the next start retries', async () => {
    fail.current = true;
    await runMigrations();
    expect(runs).toEqual(['drop-legacy-conversations', 'panel-count-to-order']);
    expect(store.migrationVersion).toBeUndefined();
  });

  it('still retries after a failed stamp write instead of rejecting', async () => {
    failWrites = true;
    await expect(runMigrations()).resolves.toBeUndefined();
    expect(store.migrationVersion).toBeUndefined();
  });

  it('treats an unreadable stamp as "never migrated"', async () => {
    // The read helper maps anything that is not a positive number to 0.
    store.migrationVersion = 'not a number';
    await runMigrations();
    expect(runs).toHaveLength(2);
    expect(store.migrationVersion).toBe(1);
  });
});
