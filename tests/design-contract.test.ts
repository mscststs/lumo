/**
 * Design-contract gate.
 *
 * `scripts/check-design.mjs` holds the rules `tsc`, jsdom and a screenshot all
 * miss — a px font size, a hover-only control, a focus ring the global reset
 * used to eat, a content-script path WXT no longer emits. They are properties of
 * the repository, not behaviours to execute, so they live in a script and this
 * test is what makes them a gate rather than a document: `npm test` fails where
 * `npm run check:design` fails.
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');

describe('design contract', () => {
  it('satisfies every rule in scripts/check-design.mjs', () => {
    // `execFileSync` throws on a non-zero exit, so a violation surfaces here with
    // the script's own `file:line` list instead of a bare assertion failure.
    const output = execFileSync(process.execPath, ['scripts/check-design.mjs'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(output).toContain('design contract holds');
  });
});
