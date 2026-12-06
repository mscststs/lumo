#!/usr/bin/env node
/**
 * The layering contract, checked instead of described.
 *
 * Every rule here exists because the code already violated it once:
 *
 *  - `lib/*` imported `store/storage` from 11 files, so the "domain" layer could
 *    not be reasoned about without the state layer (fixed by moving storage to
 *    `lib/platform`).
 *  - the MCP barrel participated in its own graph and formed a cycle with
 *    `lib/turn-host` (fixed by splitting the barrel from its wiring).
 *  - `lib/mcp` held the whole file library, so UI code depended on "MCP" to read
 *    a file (fixed by extracting `lib/files`).
 *
 * Run directly (`node scripts/check-deps.mjs`) or via `npm run check:deps`;
 * `tests/architecture.test.ts` runs it as part of `npm test`.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const SOURCE_AREAS = ['lib', 'store', 'components', 'entrypoints', 'types'];
const SKIP = new Set(['node_modules', '.git', '.output', '.wxt', 'public', 'assets']);

/** `import type` / `export type` edges carry no runtime cost; cycles ignore them. */
const TYPE_ONLY = /^\s*(import|export)\s+type\b/;

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry) && !/\.d\.ts$/.test(entry)) out.push(full);
  }
  return out;
}

const files = SOURCE_AREAS.filter((area) => statSync(join(ROOT, area)).isDirectory()).flatMap((area) =>
  walk(join(ROOT, area)),
);

function resolveSpecifier(from, spec) {
  let base;
  if (spec.startsWith('@/')) base = join(ROOT, spec.slice(2));
  else if (spec.startsWith('.')) base = resolve(dirname(from), spec);
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep trying */
    }
  }
  return null;
}

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)[^;]*?from\s+['"]([^'"]+)['"]|(?:^|\n)\s*import\s*\(\s*['"]([^'"]+)['"]/g;

/** file -> edges[{ target, typeOnly, spec }] */
const graph = new Map();
for (const file of files) {
  const source = readFileSync(file, 'utf8');
  const edges = [];
  for (const match of source.matchAll(IMPORT_RE)) {
    const spec = match[1] ?? match[2];
    if (!spec) continue;
    const target = resolveSpecifier(file, spec);
    if (!target) continue;
    const typeOnly = TYPE_ONLY.test(match[0]);
    edges.push({ target, spec, typeOnly });
  }
  graph.set(file, edges);
}

const rel = (file) => relative(ROOT, file).replace(/\\/g, '/');
const areaOf = (file) => {
  const parts = rel(file).split('/');
  if (parts[0] === 'lib') return parts.length > 2 ? `lib/${parts[1]}` : 'lib(root)';
  if (parts[0] === 'entrypoints') return parts.length > 2 ? `entrypoints/${parts[1]}` : 'entrypoints(root)';
  return parts[0];
};

/** Modules that belong to a domain: lib folders with domain behaviour. */
const DOMAINS = new Set([
  'lib/ai',
  'lib/conversation',
  'lib/prompt',
  'lib/mcp',
  'lib/files',
  'lib/shell',
  'lib/tools',
  'lib/skills',
  'lib/page',
  'lib/backup',
  'lib/turn-host',
]);

const violations = [];
const warnings = [];

/** Rule 1: the domain layer never reaches into state, UI or entrypoints. */
const FORBIDDEN_FROM_LIB = new Set(['store', 'components', 'entrypoints', 'types']);
for (const [file, edges] of graph) {
  if (!rel(file).startsWith('lib/')) continue;
  for (const edge of edges) {
    const target = areaOf(edge.target);
    if (FORBIDDEN_FROM_LIB.has(target) && target !== 'types') {
      violations.push([rel(file), `imports ${target} (${rel(edge.target)})`, 'lib must not depend on store/components/entrypoints']);
    }
  }
}

/** Rule 2: state never renders, and UI never owns routes. */
for (const [file, edges] of graph) {
  const from = rel(file);
  const fromArea = areaOf(file);
  if (from.startsWith('store/')) {
    for (const edge of edges) {
      const target = areaOf(edge.target);
      if (target === 'components' || target.startsWith('entrypoints')) {
        violations.push([from, `imports ${rel(edge.target)}`, 'store must not depend on components/entrypoints']);
      }
    }
  }
  if (from.startsWith('components/')) {
    for (const edge of edges) {
      if (areaOf(edge.target).startsWith('entrypoints')) {
        violations.push([from, `imports ${rel(edge.target)}`, 'components must not depend on entrypoints']);
      }
    }
  }
  if (fromArea === 'types') {
    for (const edge of edges) {
      if (!edge.typeOnly && rel(edge.target).startsWith('lib/')) {
        violations.push([from, `runtime-imports ${rel(edge.target)}`, 'types must stay a leaf (type-only imports allowed)']);
      }
    }
  }
}

/**
 * Rule 3: shared is a leaf; platform may only touch a domain's *types*.
 *
 * The exception is the settings schema: it is the one place that knows every
 * domain's persisted shape and defaults, because that is what a storage schema
 * is. Inverting it (each domain registering its own key + normalizer) is the
 * documented next step — see doc/architecture.md — and until then the hub is named
 * here instead of loosening the rule for the whole folder.
 */
const PLATFORM_SETTINGS_HUB = new Set(['lib/platform/storage.ts', 'lib/platform/storage-schema.ts']);
const hubEdges = [];
for (const [file, edges] of graph) {
  const fromArea = areaOf(file);
  for (const edge of edges) {
    const targetArea = areaOf(edge.target);
    if (fromArea === 'lib/shared' && targetArea.startsWith('lib/') && targetArea !== 'lib/shared') {
      violations.push([rel(file), `imports ${rel(edge.target)}`, 'lib/shared must not depend on another layer']);
    }
    if (fromArea !== 'lib/platform' || !DOMAINS.has(targetArea)) continue;
    if (edge.typeOnly) continue;
    if (PLATFORM_SETTINGS_HUB.has(rel(file))) {
      hubEdges.push(`${rel(file)} -> ${rel(edge.target)}`);
      continue;
    }
    violations.push([rel(file), `imports ${rel(edge.target)}`, 'lib/platform must not depend on a domain folder']);
  }
}

/** Rule 4: no runtime cycles. */
let index = 0;
const idx = new Map();
const low = new Map();
const stack = [];
const onStack = new Set();
const components = [];
function strongconnect(v) {
  idx.set(v, index);
  low.set(v, index);
  index += 1;
  stack.push(v);
  onStack.add(v);
  for (const edge of graph.get(v) ?? []) {
    if (edge.typeOnly) continue;
    const w = edge.target;
    if (!idx.has(w)) {
      strongconnect(w);
      low.set(v, Math.min(low.get(v), low.get(w)));
    } else if (onStack.has(w)) {
      low.set(v, Math.min(low.get(v), idx.get(w)));
    }
  }
  if (low.get(v) === idx.get(v)) {
    const component = [];
    let w;
    do {
      w = stack.pop();
      onStack.delete(w);
      component.push(w);
    } while (w !== v);
    if (component.length > 1) components.push(component);
  }
}
for (const file of files) if (!idx.has(file)) strongconnect(file);
for (const component of components) {
  violations.push([
    component.map(rel).join(' ⇄ '),
    'runtime import cycle',
    'break the cycle (a barrel that participates in its own graph is the usual cause)',
  ]);
}

/** Rule 5: a folder's barrel is for consumers outside it. */
for (const [file, edges] of graph) {
  const from = rel(file);
  const folder = from.startsWith('lib/') && from.split('/').length > 2 ? from.split('/').slice(0, 2).join('/') : null;
  if (!folder) continue;
  for (const edge of edges) {
    const target = rel(edge.target);
    const barrel = `${folder}/index.ts`;
    if (target === barrel && from !== barrel) {
      violations.push([from, `imports its own barrel ${target}`, 'import the sibling module directly']);
    }
  }
}

/** Report-only: sibling domains that depend on each other. */
const pairs = new Map();
for (const [file, edges] of graph) {
  const fromArea = areaOf(file);
  for (const edge of edges) {
    const toArea = areaOf(edge.target);
    if (fromArea === toArea || !DOMAINS.has(fromArea) || !DOMAINS.has(toArea)) continue;
    const key = [fromArea, toArea].sort().join(' ⇄ ');
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
  }
}
const mutual = new Set();
{
  const seen = new Set();
  for (const [file, edges] of graph) {
    const fromArea = areaOf(file);
    for (const edge of edges) {
      const toArea = areaOf(edge.target);
      if (!DOMAINS.has(fromArea) || !DOMAINS.has(toArea) || fromArea === toArea) continue;
      seen.add(`${fromArea} -> ${toArea}`);
    }
  }
  for (const key of seen) {
    const [a, b] = key.split(' -> ');
    if (seen.has(`${b} -> ${a}`)) mutual.add([a, b].sort().join(' ⇄ '));
  }
}
for (const key of mutual) warnings.push(`mutual domain dependency: ${key} (${pairs.get(key)} edges)`);

const print = (rows, header) => {
  if (rows.length === 0) return;
  console.log(`\n${header}`);
  for (const row of rows) console.log(`  ${row}`);
};

console.log(`checked ${files.length} modules across ${SOURCE_AREAS.join(', ')}`);
print(
  [...new Set(violations.map(([where, what, why]) => `${where} ${what} — ${why}`))],
  `${violations.length} layering violation(s):`,
);
if (hubEdges.length > 0) {
  warnings.push(`settings-hub edges (documented exception): ${new Set(hubEdges).size}`);
}
print([...new Set(warnings)], 'advisories (not failures):');

if (violations.length > 0) {
  console.error('\nFAIL: the layering contract is broken.');
  process.exit(1);
}
console.log('\nOK: layering contract holds.');
