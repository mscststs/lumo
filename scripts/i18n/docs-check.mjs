#!/usr/bin/env node
/**
 * Docs locale contract checker.
 *
 * The interface bundles have `check.mjs`; this is the same guarantee for the
 * manual. Every tag the extension ships must have a complete bundle with the
 * English bundle's exact shape, every human string translated, and code samples
 * unchanged apart from their comments.
 *
 * Run with `npm run i18n:check` (it runs both checkers). The manual is content,
 * not interface copy: it lives in its own directory so a documentation edit
 * never touches the 55 UI bundles, but "separate file" must not become "silently
 * falls back to English" — that is exactly what this script prevents.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const docsDir = join(root, 'entrypoints/options/docs/locales');
const registryPath = join(root, 'i18n/locales.ts');

const tags = [...readFileSync(registryPath, 'utf8').matchAll(/tag:\s*'([^']+)'/g)].map(
  (match) => match[1],
);

if (tags.length === 0) {
  console.error('docs check failed — no locale tags found in i18n/locales.ts');
  process.exit(1);
}

const read = (tag) => {
  try {
    return JSON.parse(readFileSync(join(docsDir, `${tag}.json`), 'utf8'));
  } catch (error) {
    return { __error: error instanceof Error ? error.message : String(error) };
  }
};

const en = read('en');
if (en.__error) {
  console.error(`docs check failed — en.json: ${en.__error}`);
  process.exit(1);
}

const failures = [];
const isEnglish = (tag) => tag === 'en' || tag.startsWith('en-');

/** Every structural difference, so one run fixes all of them. */
function compare(actual, expected, at, tag) {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      failures.push(`${tag}: ${at} should be an array`);
      return;
    }
    if (actual.length !== expected.length) {
      failures.push(`${tag}: ${at} has ${actual.length} items, expected ${expected.length}`);
      return;
    }
    expected.forEach((child, index) => compare(actual[index], child, `${at}[${index}]`, tag));
    return;
  }

  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
      failures.push(`${tag}: ${at} should be an object`);
      return;
    }
    const expectedKeys = Object.keys(expected).sort();
    const actualKeys = Object.keys(actual).sort();
    for (const key of expectedKeys) {
      if (!(key in actual)) failures.push(`${tag}: ${at}.${key} is missing`);
    }
    for (const key of actualKeys) {
      if (!(key in expected)) failures.push(`${tag}: ${at}.${key} is not in the English bundle`);
    }
    for (const key of expectedKeys) {
      if (key in actual) compare(actual[key], expected[key], `${at}.${key}`, tag);
    }
    return;
  }

  if (typeof expected === 'string') {
    if (typeof actual !== 'string') {
      failures.push(`${tag}: ${at} should be a string`);
      return;
    }
    if (actual.trim() === '') {
      failures.push(`${tag}: ${at} is empty`);
      return;
    }
    // Code samples legitimately contain JSON braces; only prose is checked.
    if (!at.endsWith('.code') && (actual.includes('{{') || actual.includes('}}'))) {
      failures.push(`${tag}: ${at} contains an interpolation marker`);
    }
    for (const match of actual.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const href = match[1];
      if (href.startsWith('#')) {
        if (!/^#docs\/[a-z-]+$/.test(href)) {
          failures.push(`${tag}: ${at} links to an unknown manual target "${href}"`);
        }
      } else if (!href.startsWith('https://')) {
        failures.push(`${tag}: ${at} links to a non-https URL "${href}"`);
      }
    }
  }
}

/** Strings a reader reads as prose; code, URLs and identifiers are exempt. */
function prose(bundle) {
  const out = [];
  for (const article of bundle.articles ?? []) {
    out.push(article.summary ?? '');
    for (const section of article.sections ?? []) {
      for (const block of section.blocks ?? []) {
        if (block.kind === 'paragraph' || block.kind === 'note') out.push(block.text ?? '');
        if (block.kind === 'list') out.push(...(block.items ?? []));
        if (block.kind === 'steps') {
          for (const item of block.items ?? []) out.push(item.title ?? '', item.detail ?? '');
        }
        if (block.kind === 'provider') {
          out.push(...(block.capabilities ?? []), block.note ?? '');
        }
      }
    }
  }
  return out.filter((text) => text.length > 0);
}

/** Command lines only: comments and sample descriptions are translated. */
function executables(bundle) {
  const out = [];
  for (const article of bundle.articles ?? []) {
    for (const section of article.sections ?? []) {
      for (const block of section.blocks ?? []) {
        if (block.kind !== 'code') continue;
        out.push(
          block.code
            .split('\n')
            .filter((line) => !/^\s*(#|\/\/|description:)/.test(line))
            .join('\n')
            .trim(),
        );
      }
    }
  }
  return out;
}

const enProse = new Set(prose(en));
const enCode = executables(en);

for (const tag of tags) {
  const bundle = read(tag);

  if (bundle.__error) {
    failures.push(`${tag}: cannot read or parse docs bundle — ${bundle.__error}`);
    continue;
  }

  compare(bundle, en, 'docs', tag);

  // Grouping is an id, not prose, so it costs no translation — which means the
  // structural check above cannot catch a typo in it. A dangling id would make
  // the contents page silently ungroup the article (`docs/groups.ts` degrades to
  // a standalone entry), so it is rejected here instead.
  const articleIds = new Set((bundle.articles ?? []).map((article) => article.id));
  for (const article of bundle.articles ?? []) {
    if (article.group && !articleIds.has(article.group)) {
      failures.push(
        `${tag}: article "${article.id}" is grouped under unknown article "${article.group}"`,
      );
    }
    if (article.group === article.id) {
      failures.push(`${tag}: article "${article.id}" is grouped under itself`);
    }
  }

  const code = executables(bundle);
  if (code.length === enCode.length) {
    code.forEach((sample, index) => {
      if (sample !== enCode[index]) {
        failures.push(`${tag}: code sample ${index + 1} changed a command or schema`);
      }
    });
  }

  if (!isEnglish(tag)) {
    for (const text of prose(bundle)) {
      if (text.length >= 12 && enProse.has(text)) {
        failures.push(`${tag}: prose left untranslated — "${text.slice(0, 80)}"`);
      }
    }
  }
}

if (failures.length > 0) {
  console.error(`docs check failed (${failures.length}):`);
  for (const failure of failures.slice(0, 200)) console.error(`  ${failure}`);
  if (failures.length > 200) console.error(`  … ${failures.length - 200} more`);
  process.exit(1);
}

console.log(`i18n docs check passed: ${tags.length} locales, ${en.articles.length} articles.`);
