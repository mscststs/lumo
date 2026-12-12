#!/usr/bin/env node
/**
 * The service worker's import closure may not contain a dynamic import.
 *
 * Chrome rejects `import()` on `ServiceWorkerGlobalScope` outright — "import() is
 * disallowed on ServiceWorkerGlobalScope by the HTML specification", w3c/
 * ServiceWorker#1356 — and it does so at *call* time, which is what makes the
 * failure so quiet: the module graph type-checks, the build succeeds, the worker
 * starts, and only the lazy branch misfires. That is how the right-click menu
 * ended up in English in every language: the worker resolved its labels through
 * `i18n/load-locale.ts`, whose loaders are `() => import('./zh-CN-<hash>.js')`.
 *
 * Nothing in the source can be trusted to prevent this, because the import is
 * legitimate everywhere else (the side panel does exactly this and works). This
 * gate therefore checks the one thing that is true in a build: the files the
 * worker statically imports. Run it after `npm run build`.
 *
 * Usage: `node scripts/check-background-imports.mjs [.output/chrome-mv3]`
 */

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = resolve(process.argv[2] ?? join(ROOT, '.output/chrome-mv3'));
const ENTRY = join(OUT, 'background.js');

if (!existsSync(ENTRY)) {
  console.error(`No ${ENTRY}. Run \`npm run build\` first.`);
  process.exit(1);
}

/**
 * A dynamic `import(` call.
 *
 * `import.meta.*` is not a call and does not match. The lookbehind keeps
 * `obj.import(` — a method named `import` — from being reported; minified code
 * only ever writes `import(` for the real thing.
 */
const DYNAMIC_IMPORT = /(?<![.\w$])import\s*\(/g;

/** Relative module specifiers a minified bundle uses for its own chunks. */
const STATIC_DEPENDENCY = /from\s*"([^"]+)"|(?<![.\w$])import\s*"([^"]+)"/g;

const seen = new Set();
const violations = [];
const queue = [ENTRY];

while (queue.length > 0) {
  const file = queue.pop();
  if (!file || seen.has(file)) continue;
  seen.add(file);
  if (!existsSync(file)) continue;

  const code = readFileSync(file, 'utf8');
  for (const match of code.matchAll(DYNAMIC_IMPORT)) {
    const line = code.slice(0, match.index).split('\n').length;
    violations.push({ file, line, snippet: code.slice(match.index, match.index + 60) });
  }
  for (const match of code.matchAll(STATIC_DEPENDENCY)) {
    const specifier = match[1] ?? match[2];
    if (!specifier.startsWith('.')) continue;
    queue.push(resolve(dirname(file), specifier));
  }
}

if (violations.length > 0) {
  console.error(
    'The service worker imports these files, and they call import() — Chrome rejects\n' +
      'that in a Service Worker (w3c/ServiceWorker#1356), so the call fails at runtime\n' +
      'and whatever it was loading silently never arrives.\n\n' +
      'Load the dependency with a static import instead: what the worker needs must\n' +
      'already be bundled (see `lib/platform/worker-copy.ts` for the pattern, and\n' +
      '`i18n/load-locale.ts` for why a lazily fetched bundle cannot reach the worker).\n',
  );
  for (const { file, line, snippet } of violations) {
    console.error(`  ${file.replace(`${OUT}/`, '')}:${line}  ${snippet.trim()}`);
  }
  process.exit(1);
}

console.log(`background import closure is static: ${seen.size} file(s), no import() calls.`);
