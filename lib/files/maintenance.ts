/**
 * Housekeeping for the file library: one-time repairs and scratch-file retention.
 *
 * Called from the one pass every context runs exactly once (MCP registration) —
 * not because it has anything to do with MCP, but because that pass is the
 * existing per-context "started" hook. The repair itself used to be smuggled into
 * the shell's VFS refresh path, which meant it ran once per shell command.
 */

import { fileStorage } from './storage';

/** Migrate legacy artefacts, then drop expired scratch files. Never throws. */
export function runFileHousekeeping(): void {
  void fileStorage
    .migrateLegacyShellArtifacts()
    .then(() => fileStorage.pruneTempFiles())
    .catch((error) => console.warn('[lumo] file housekeeping failed:', error));
}
