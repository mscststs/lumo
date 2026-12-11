/**
 * Localization gate.
 *
 * `scripts/i18n/check.mjs` (interface bundles) and `scripts/i18n/docs-check.mjs`
 * (the manual) already hold the whole locale contract: key parity with English,
 * no empty strings, placeholder parity, CLDR plural categories, manual shape,
 * translated prose, executable-identical code samples. A test file that
 * re-derived any of that was checking the same fact twice, so the checkers
 * themselves are the gate.
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');

function check(script: string, passes: string): void {
  // `execFileSync` throws on a non-zero exit, so a violation surfaces here with
  // the checker's own list of failures.
  const output = execFileSync(process.execPath, [`scripts/i18n/${script}`], {
    cwd: root,
    encoding: 'utf8',
  });
  expect(output).toContain(passes);
}

describe('localization contract', () => {
  it('keeps every interface bundle in sync with English', () => {
    check('check.mjs', 'i18n check passed');
  });

  it('keeps the manual complete and translated', () => {
    check('docs-check.mjs', 'i18n docs check passed');
  });
});
