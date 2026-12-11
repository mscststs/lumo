#!/usr/bin/env node
/**
 * A test-suite budget, as a ratchet.
 *
 * The suite had grown to 260 files and ~48k lines because nothing ever pushed
 * back: a new case costs one file and ten minutes, while deleting one costs a
 * decision. This is that decision, made once and enforced afterwards — the same
 * shape as `check-complexity.mjs`, and for the same reason (a cap low enough to
 * matter would fail today's deliberately large files, so the check fails on
 * *getting worse* instead).
 *
 * Three things are recorded in `scripts/test-budget.json`:
 *
 * - **totals** — lines, files, cases. Nothing may grow.
 * - **per file** — so a file that doubles in size is a reviewable diff, and a
 *   new file must fit the default ceiling.
 * - **pattern counts** — the shortcuts that made the suite expensive: a
 *   hand-rolled `react-i18next` mock, a hand-rolled `chrome` stub, a source file
 *   read from a test (that is `scripts/check-*.mjs`'s job), and fixed-timer
 *   sleeps. Each may shrink; none may grow.
 *
 * Run `node scripts/check-tests.mjs` (or `npm run check:tests`); `--update`
 * rewrites the baseline, which is how a deliberate addition is recorded.
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const BASELINE_PATH = join(ROOT, 'scripts/test-budget.json');
const TESTS = join(ROOT, 'tests');

/** A new test file has to earn its place; 260 lines is already a large one. */
const NEW_FILE_CEILING = 260;

/** `it.each` bodies are one case per row at runtime, but one construct here. */
const CASE = /^\s*(?:it|test)(?:\.\w+\([^)]*\))?\s*[(`]/gm;

const PATTERNS = {
  'hand-rolled i18n mock': /vi\.mock\('react-i18next',\s*\(\)/g,
  'hand-rolled chrome stub': /vi\.stubGlobal\('chrome'/g,
  'source text read from a test': /readFileSync\(/g,
  'fixed sleep in a test': /\b(?:await sleep|await new Promise\(\(r(?:esolve)?\) => setTimeout)/g,
};

/**
 * `zz-*` files are scratch (see `AGENTS.md`: scratch belongs in `.plan/`, but a
 * stray file in `tests/` is common enough to tolerate). They are reported and
 * skipped so an editor's temporary file cannot fail the gate or inflate the
 * budget.
 */
const entries = readdirSync(TESTS).filter((name) => /\.test\.tsx?$/.test(name));
const scratch = entries.filter((name) => name.startsWith('zz-')).sort();
const files = entries.filter((name) => !name.startsWith('zz-')).sort();

if (scratch.length > 0) {
  console.warn(`skipping ${scratch.length} scratch file(s): ${scratch.join(', ')}`);
}

const current = { totals: { lines: 0, files: files.length, cases: 0 }, files: {}, patterns: {} };

for (const key of Object.keys(PATTERNS)) current.patterns[key] = 0;

for (const name of files) {
  const source = readFileSync(join(TESTS, name), 'utf8');
  const lines = source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
  const cases = (source.match(CASE) ?? []).length;
  current.files[name] = { lines, cases };
  current.totals.lines += lines;
  current.totals.cases += cases;
  for (const [key, pattern] of Object.entries(PATTERNS)) {
    current.patterns[key] += (source.match(pattern) ?? []).length;
  }
}

const update = process.argv.includes('--update');
if (update) {
  writeFileSync(BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`);
  console.log(`test budget recorded: ${current.totals.lines} lines, ${current.totals.cases} cases`);
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
const failures = [];

const grow = (what, was, now) => {
  if (now > was) failures.push(`${what}: ${was} → ${now} (+${now - was})`);
};

grow('test lines', baseline.totals.lines, current.totals.lines);
grow('test files', baseline.totals.files, current.totals.files);
grow('test cases', baseline.totals.cases, current.totals.cases);

for (const [name, now] of Object.entries(current.files)) {
  const was = baseline.files[name];
  if (!was) {
    if (now.lines > NEW_FILE_CEILING) {
      failures.push(`new file over ${NEW_FILE_CEILING} lines: tests/${name} (${now.lines})`);
    }
    continue;
  }
  grow(`tests/${name} lines`, was.lines, now.lines);
}

for (const name of Object.keys(baseline.files)) {
  if (!current.files[name]) delete baseline.files[name];
}

for (const [key, was] of Object.entries(baseline.patterns)) {
  grow(key, was, current.patterns[key] ?? 0);
}

if (failures.length > 0) {
  console.error(`test budget exceeded (${failures.length}):`);
  for (const failure of failures) console.error(`  ✗ ${failure}`);
  console.error('\nShrink the test first, or record a deliberate addition with:');
  console.error('  node scripts/check-tests.mjs --update');
  process.exit(1);
}

const saved = baseline.totals.lines - current.totals.lines;
console.log(
  `test budget holds: ${current.totals.lines} lines / ${current.totals.cases} cases` +
    (saved > 0 ? ` (${saved} lines under budget — lower it with --update)` : ''),
);
