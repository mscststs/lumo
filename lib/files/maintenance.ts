/**
 * Housekeeping for the file library: scratch-file retention.
 *
 * Called from the one pass every context runs exactly once (MCP registration) —
 * not because it has anything to do with MCP, but because that pass is the
 * existing per-context "started" hook. The one-time repairs that used to live
 * here have either moved into `lib/platform/migrations.ts` (version-gated, run
 * once) or been retired with the builds that produced the data.
 */

import { fileStorage } from './storage';

/** Drop expired scratch files. Never throws. */
export function runFileHousekeeping(): void {
  void fileStorage
    .pruneTempFiles()
    .catch((error) => console.warn('[lumo] file housekeeping failed:', error));
}
