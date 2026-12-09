#!/usr/bin/env node
/**
 * Exports that nothing imports.
 *
 * `tsc` cannot see these: an exported symbol is never an "unused local", so a
 * refactor that stops using one leaves it in the bundle and in the reader's head.
 * The two this caught when it was written were both dead ends of a migration — a
 * store helper and a key parser that had one caller until it did not.
 *
 * Deliberately conservative: a name counts as used if **any other file** mentions
 * it as an identifier, including tests and entry points, and including a barrel's
 * `export { x } from` (which is how the public surface is spelled). That means no
 * false positives at the price of missing a symbol that is only re-exported, which
 * is exactly the trade a CI gate should make.
 *
 * Ratcheted, like the complexity check: the set that exists today is recorded in
 * `scripts/dead-exports-baseline.json` (they are `export` keywords nobody needed,
 * not broken code), and the gate fails when the set **grows**. Clearing them is a
 * mechanical sweep — dropping the keyword where nothing imports the name — that
 * should be a commit of its own, not a side effect of an unrelated change.
 *
 * Run directly (`node scripts/check-dead-exports.mjs`) or via
 * `npm run check:dead-exports`; `tests/code-health.test.ts` runs it in `npm test`.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const BASELINE = join(ROOT, 'scripts/dead-exports-baseline.json');
/** Modules whose exports are meant to be consumed somewhere. */
const TARGET_AREAS = ['lib', 'store', 'components', 'types'];
/** Everything that may consume them, tests and entry points included. */
const ALL_AREAS = [...TARGET_AREAS, 'entrypoints', 'tests', 'scripts'];
const SKIP = new Set(['node_modules', '.git', '.output', '.wxt', 'public', 'assets']);

/**
 * Exports nothing references, and why that is fine.
 *
 * Keep this short and explained: each entry is a promise that somebody will use
 * it, or that the name is part of a contract read by something the parser cannot
 * see (a manifest, a string-keyed registry).
 */
const ALLOW = new Map([
  [
    'lib/shell/shims/zlib.ts#constants',
    "imported by just-bash's bundle through the `node:zlib` alias in wxt.config.ts",
  ],
]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry) && !/\.d\.ts$/.test(entry)) out.push(full);
  }
  return out;
}

function parse(file) {
  return ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.ES2022,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/** Names a file exports that a consumer could import. */
function exportedNames(source) {
  const names = [];
  for (const statement of source.statements) {
    const exported =
      ts.getCombinedModifierFlags(statement) & ts.ModifierFlags.Export ||
      ts.isExportDeclaration(statement);
    if (!exported) continue;

    if (ts.isExportDeclaration(statement)) {
      // `export { a, b as c } from './x'` — the *local* names are the originals,
      // which are used by definition through this statement.
      if (statement.exportClause && ts.isNamedExports(statement.exportClause)) continue;
      continue; // `export *` re-exports whatever it likes; nothing to check here.
    }
    if (ts.isExportAssignment(statement)) continue; // `export default …`.
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text);
      }
      continue;
    }
    if (statement.name && ts.isIdentifier(statement.name)) names.push(statement.name.text);
  }
  return names;
}

/** Every identifier text the file mentions, however it is used. */
function identifiers(source) {
  const seen = new Set();
  const visit = (node) => {
    if (ts.isIdentifier(node)) seen.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return seen;
}

const allFiles = ALL_AREAS.flatMap((area) => walk(join(ROOT, area)));
const targetFiles = TARGET_AREAS.flatMap((area) => walk(join(ROOT, area)));

/** file -> Set(identifier) */
const mentions = new Map();
for (const file of allFiles) {
  mentions.set(relative(ROOT, file).replaceAll('\\', '/'), identifiers(parse(file)));
}

const dead = [];
for (const file of targetFiles) {
  const rel = relative(ROOT, file).replaceAll('\\', '/');
  const source = parse(file);
  for (const name of exportedNames(source)) {
    const key = `${rel}#${name}`;
    if (ALLOW.has(key)) continue;
    const usedElsewhere = [...mentions].some(
      ([other, names]) => other !== rel && names.has(name),
    );
    if (!usedElsewhere) {
      dead.push({ key, line: source.getLineAndCharacterOfPosition(source.getStart()).line + 1 });
    }
  }
}

const keys = dead.map((item) => item.key).sort();
const update = process.argv.includes('--update');

if (update) {
  writeFileSync(BASELINE, `${JSON.stringify(keys, null, 2)}\n`);
  console.log(`dead-export baseline updated: ${keys.length} known unnecessary exports`);
  process.exit(0);
}

const known = new Set(JSON.parse(readFileSync(BASELINE, 'utf8')));
const added = keys.filter((key) => !known.has(key));
const cleared = [...known].filter((key) => !keys.includes(key));

if (added.length === 0) {
  console.log(
    `OK: no new unnecessary exports (${keys.length} known, ${cleared.length} cleared since the baseline).`,
  );
  process.exit(0);
}

console.error('new exports nothing imports:');
for (const key of added) console.error(`  ${key}`);
console.error(
  '\nUse it, delete it, drop the `export` keyword, or record it deliberately with ' +
    '`node scripts/check-dead-exports.mjs --update`.',
);
process.exit(1);
