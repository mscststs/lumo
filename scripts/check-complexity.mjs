#!/usr/bin/env node
/**
 * Cyclomatic complexity, as a ratchet instead of a number nobody reads.
 *
 * A cap ("fail above 40") is useless here: the repo already has deliberate
 * offenders — the MCP tool tables really are one big declarative object, the chat
 * panel really does own a lot of UI — so any cap high enough to pass today is high
 * enough to hide tomorrow's mess. What is worth failing on is *getting worse*.
 *
 * So: every function at or above `REPORT_FLOOR` is recorded in
 * `scripts/code-health-baseline.json`, and the check fails when one grows past its
 * recorded value or a new one appears above the floor. `--update` rewrites the
 * baseline, which makes raising it a deliberate, reviewable diff.
 *
 * Counted as Cyclomatic Complexity (McCabe): 1 + decision points (branches, loops,
 * `case`, `catch`, short-circuit operators). Nested functions are measured
 * separately, so a table of tool definitions with small closures scores the
 * closures, not the table.
 *
 * Run directly (`node scripts/check-complexity.mjs`) or via
 * `npm run check:complexity`; `tests/code-health.test.ts` runs it in `npm test`.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const ROOT = resolve(import.meta.dirname, '..');
const BASELINE = join(ROOT, 'scripts/code-health-baseline.json');
const AREAS = ['lib', 'store', 'components', 'entrypoints'];
const SKIP = new Set(['node_modules', '.git', '.output', '.wxt', 'public', 'assets']);

/** Functions below this are noise: they are not what makes a file hard to read. */
const REPORT_FLOOR = 20;

const DECISIONS = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.CatchClause,
]);

const SHORT_CIRCUIT = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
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

/** A `TurnHost.runCommand` label, so a baseline entry survives unrelated moves. */
function labelOf(node, owner) {
  const name = node.name?.getText?.() ?? (node.parent?.name ? '(arrow)' : 'anonymous');
  const base = typeof name === 'string' ? name.replace(/^['"]|['"]$/g, '') : 'anonymous';
  return owner ? `${owner}.${base}` : base;
}

function isFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node)
  );
}

function complexityOf(node) {
  let score = 1;
  const visit = (current) => {
    // Nested functions are scored on their own: a component with small handlers is
    // not a branchy function, and a table of tool definitions is not either.
    if (current !== node && isFunctionLike(current)) return;
    if (DECISIONS.has(current.kind)) score += 1;
    if (
      ts.isBinaryExpression(current) &&
      SHORT_CIRCUIT.has(current.operatorToken.kind)
    ) {
      score += 1;
    }
    ts.forEachChild(current, visit);
  };
  if (node.body) visit(node.body);
  return score;
}

/** file -> Map(label -> { score, line }) */
const scores = new Map();

for (const file of AREAS.flatMap((area) => walk(join(ROOT, area)))) {
  const rel = relative(ROOT, file).replaceAll('\\', '/');
  const source = ts.createSourceFile(
    rel,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.ES2022,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const visit = (node, owner) => {
    const isFunction = isFunctionLike(node);

    if (isFunction) {
      const score = complexityOf(node);
      if (score >= REPORT_FLOOR) {
        const bucket = scores.get(rel) ?? new Map();
        // A label can repeat inside one file (two arrow props); keep the worst.
        const label = labelOf(node, owner);
        const previous = bucket.get(label);
        if (!previous || previous.score < score) {
          bucket.set(label, {
            score,
            line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          });
        }
        scores.set(rel, bucket);
      }
    }

    // Arrow functions passed as values have no name of their own; label them by
    // their nearest named owner so the baseline entry is readable.
    const nextOwner = isFunction
      ? owner
      : ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)
        ? node.name?.getText?.() ?? owner
        : owner;
    ts.forEachChild(node, (child) => visit(child, nextOwner));
  };

  const className = (node) => (ts.isClassDeclaration(node) ? node.name?.getText?.() ?? null : null);
  const visitTop = (node, owner) => {
    if (ts.isClassDeclaration(node)) {
      ts.forEachChild(node, (child) => visitTop(child, className(node) ?? owner));
      return;
    }
    if (ts.isMethodDeclaration(node)) {
      visit(node, owner);
      return;
    }
    visit(node, owner);
  };
  visitTop(source, null);
}

/** Flatten to `file#label -> score`, sorted, which is the baseline's shape. */
const current = new Map();
for (const [file, bucket] of scores) {
  for (const [label, info] of bucket) {
    current.set(`${file}#${label}`, info.score);
  }
}

const update = process.argv.includes('--update');
const baseline = update
  ? {}
  : JSON.parse(readFileSync(BASELINE, 'utf8').replace(/^\s*\/\/.*$/gm, ''));

const regressions = [];
const fresh = [];
for (const [key, score] of current) {
  const allowed = baseline[key];
  if (allowed === undefined) fresh.push({ key, score });
  else if (score > allowed) regressions.push({ key, score, allowed });
}

if (update) {
  const sorted = Object.fromEntries([...current.entries()].sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(BASELINE, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`complexity baseline updated: ${current.size} functions >= ${REPORT_FLOOR}`);
  process.exit(0);
}

const top = [...current.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
console.log('highest complexity (baseline ratchet):');
for (const [key, score] of top) console.log(`  ${String(score).padStart(3)} ${key}`);

const failures = [...regressions, ...fresh];
if (failures.length === 0) {
  console.log(`\nOK: ${current.size} functions >= ${REPORT_FLOOR}, none above the baseline.`);
  process.exit(0);
}

console.error('\ncomplexity grew past the baseline:');
for (const item of regressions) {
  console.error(`  ${item.key}: ${item.allowed} -> ${item.score}`);
}
for (const item of fresh) {
  console.error(`  ${item.key}: new at ${item.score}`);
}
console.error(
  '\nRefactor, or run `node scripts/check-complexity.mjs --update` and commit the baseline ' +
    'change as a deliberate decision.',
);
process.exit(1);
