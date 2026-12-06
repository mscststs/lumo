/**
 * The layering contract, enforced by the test suite.
 *
 * `scripts/check-deps.mjs` holds the rules; this test is what makes them a gate
 * rather than a document. It runs the same script CI runs, so a violation fails
 * `npm test` locally and in the build — the failure the previous architecture had
 * (rules in prose, eleven `lib → store` imports, a barrel cycle) is not
 * reproducible while this test is green.
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');

describe('layering', () => {
  it('satisfies the dependency contract', () => {
    // `execFileSync` throws on a non-zero exit, so a violation surfaces here with
    // the script's own explanation instead of a bare assertion failure.
    const output = execFileSync(process.execPath, ['scripts/check-deps.mjs'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(output).toContain('layering contract holds');
  });

  it('keeps the MCP barrel out of its own graph', () => {
    // The rule that used to be broken: `lib/mcp/index` both exported the module
    // and imported one of its neighbours, which is how the folder acquired a
    // cycle with `lib/turn-host`.
    const output = execFileSync(process.execPath, ['scripts/check-deps.mjs'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(output).not.toContain('imports its own barrel');
  });
});
