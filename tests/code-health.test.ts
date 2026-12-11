/**
 * Code-health gates, enforced by the test suite.
 *
 * `scripts/architecture.test.ts` does this for layering; these two are the same
 * shape for the things `tsc` cannot see:
 *
 * - `check-complexity.mjs` — a ratchet on per-function cyclomatic complexity, so a
 *   function may be refactored but not quietly expanded past what it already is.
 * - `check-dead-exports.mjs` — exports nothing imports. `tsc` treats an exported
 *   symbol as used by definition, so a refactor that stops importing one leaves it
 *   behind with no warning.
 * - `check-tests.mjs` — the suite's own budget. Case count, lines per file and the
 *   expensive shortcuts (hand-rolled `chrome` stubs, source text read from a test)
 *   may shrink but never grow.
 *
 * Both record their current state in `scripts/*-baseline.json` and fail only when
 * that state *grows*, which is what makes them safe to add to a repo that already
 * has deliberate offenders (tool tables, chat panels).
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');

function run(script: string, ...args: string[]): string {
  // `execFileSync` throws on a non-zero exit, so a violation surfaces here with the
  // script's own explanation instead of a bare assertion failure.
  return execFileSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
}

describe('code health', () => {
  it('keeps function complexity inside the recorded baseline', () => {
    const output = run('scripts/check-complexity.mjs');
    expect(output).toContain('none above the baseline');
  });

  it('introduces no new exports that nothing imports', () => {
    const output = run('scripts/check-dead-exports.mjs');
    expect(output).toContain('no new unnecessary exports');
  });

  it('keeps the test suite inside its recorded budget', () => {
    const output = run('scripts/check-tests.mjs');
    expect(output).toContain('test budget holds');
  });
});
