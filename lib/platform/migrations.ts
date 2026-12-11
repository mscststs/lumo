/**
 * One-time data migrations, gated by a stored version.
 *
 * ## Why a version instead of "just run it again"
 *
 * Each migration used to run on **every** service-worker start, because the
 * worker is re-created after ~30 s idle and nothing recorded that the work was
 * already done. That is cheap per call and wrong as a policy: a migration can
 * never be deleted while it is the thing that makes every start correct, so the
 * set could only grow.
 *
 * A stamp in `chrome.storage.local` changes the question. The pass reads one
 * number, and either there is nothing to do or the pending migrations run once.
 * That is also what makes a retirement policy enforceable:
 *
 * > A migration may be deleted once its version is more than three releases
 * > behind `MIGRATION_VERSION`. Bump `MIGRATION_VERSION` when adding one, and
 * > drop the oldest entries in the same commit that retires them.
 *
 * ## What belongs here, and what does not
 *
 * Here: repairs of *this install's* stored state — a key that used to hold the
 * chat history, a layout stored as a count. They may write, and they may never
 * run again once stamped.
 *
 * Not here: normalisers that run on read (`storage-schema.ts`,
 * `mcp/settings.ts`, `system-prompt.ts`). A configuration bundle exported by any
 * build can be imported at any time, so those are the *import* contract rather
 * than a step in an install's upgrade path — version-gating them by the local
 * install's stamp would silently change what an old backup does.
 *
 * ## Failure policy
 *
 * A migration that throws does not abort the others, and the stamp is not
 * written: the next start retries the whole set. Every migration is idempotent,
 * which is what makes that safe.
 */

import { storageGet, storageSet } from '@/lib/platform/runtime-storage';
import { dropLegacyConversationsKey, migrateLegacyPanelCount } from '@/lib/platform/storage';

/**
 * Current data version.
 *
 * Bump when a migration is added. Version `0` means "never migrated": a fresh
 * profile and a profile upgraded from a build that predates this file look the
 * same, and both need every migration — every one is a no-op on empty storage.
 */
const MIGRATION_VERSION = 1;

interface Migration {
  /** Runs when the stored version is lower than this. */
  version: number;
  /** Names the migration in the log, so a failure is attributable. */
  name: string;
  run: () => Promise<void>;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    // Chat history moved to IndexedDB in 1.0.5. The abandoned `local` key has to
    // be deleted rather than ignored: `chrome.storage` enforces its 10 MB budget
    // across the whole area, so a large stale value starves every other write
    // (saving a provider or a model choice included).
    name: 'drop-legacy-conversations',
    run: dropLegacyConversationsKey,
  },
  {
    version: 1,
    // Split view stored a panel *count* until 1.0.8; position is now stored
    // outright. The count maps to `defaultOrder`, which reproduces the
    // arrangement the old code rendered, so an upgrade does not look like a
    // forgotten layout.
    name: 'panel-count-to-order',
    run: migrateLegacyPanelCount,
  },
];

/** The version this profile has been migrated to; `0` when unknown. */
async function readVersion(): Promise<number> {
  try {
    const stored = await storageGet('local', 'migrationVersion');
    const value = stored.migrationVersion;
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    // An unreadable record is "unknown", which retries the set: every migration
    // is idempotent, so a repeat costs one storage round trip and nothing else.
    return 0;
  }
}

async function writeVersion(version: number): Promise<void> {
  await storageSet('local', { migrationVersion: version });
}

/**
 * Run every migration this profile has not had yet.
 *
 * Called once from the background entrypoint, before any extension page reads
 * the state a migration repairs. Never rejects: a failure is logged and left
 * unstamped so the next start retries it.
 */
export async function runMigrations(): Promise<void> {
  const current = await readVersion();
  if (current >= MIGRATION_VERSION) return;

  let failed = false;
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    try {
      await migration.run();
    } catch (error) {
      failed = true;
      console.error(`[Lumo] Storage migration "${migration.name}" failed:`, error);
    }
  }

  if (failed) return;
  try {
    await writeVersion(MIGRATION_VERSION);
  } catch (error) {
    // The migrations are idempotent, so re-running them next start is correct.
    console.error('[Lumo] Failed to record the storage migration version:', error);
  }
}
