#!/usr/bin/env node
/**
 * Docs locale contract checker.
 *
 * The interface bundles have `check.mjs`; this is the same guarantee for the
 * manual. Every tag the extension ships must have a bundle, every human string
 * translated, and code samples unchanged apart from their comments.
 *
 * Run with `npm run i18n:check` (it runs both checkers). The manual is content,
 * not interface copy: it lives in its own directory so a documentation edit
 * never touches the 55 UI bundles, but "separate file" must not become "silently
 * falls back to English" — that is exactly what this script prevents.
 *
 * ## Content versions
 *
 * A manual is rewritten edition by edition, and 55 languages cannot switch on
 * the same day. `version` (absent = 1) groups bundles, and each group is
 * compared against a reference **of its own edition**: the English bundle when
 * the group has one, otherwise its first tag. That way a language still on the
 * previous edition stays internally consistent while the new edition is
 * translated, instead of being either blocked or mixed. `DocsPage` states the
 * age in words for the reader.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const docsDir = join(root, 'entrypoints/options/docs/locales');
const registryPath = join(root, 'i18n/locales.ts');

/** The edition the app renders; the same number as `DOCS_CURRENT_VERSION`. */
const CURRENT_VERSION = 2;

/** Structural budgets, so a "manual" cannot grow back into a spec dump. */
const MAX_SECTIONS_PER_ARTICLE = 7;
const MAX_BLOCKS_PER_SECTION = 8;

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

const isEnglish = (tag) => tag === 'en' || tag.startsWith('en-');
const versionOf = (bundle) => (typeof bundle.version === 'number' ? bundle.version : 1);

const bundles = new Map(tags.map((tag) => [tag, read(tag)]));

const failures = [];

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
      if (!(key in expected)) failures.push(`${tag}: ${at}.${key} is not in the reference bundle`);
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
        if (block.kind === 'hero') {
          out.push(block.title ?? '', block.subtitle ?? '');
          out.push(...(block.actions ?? []).map((action) => action.label ?? ''));
        }
        if (block.kind === 'features') {
          for (const item of block.items ?? []) out.push(item.title ?? '', item.text ?? '');
        }
        if (block.kind === 'prompts') {
          for (const item of block.items ?? []) out.push(item.label ?? '', item.text ?? '');
        }
        if (block.kind === 'faq') {
          for (const item of block.items ?? []) out.push(item.question ?? '', item.answer ?? '');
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

/**
 * Rules that only make sense for the edition that ships a landing page and
 * `sections`. Older editions are left to the shape comparison, which already
 * keeps them consistent with their own reference.
 */
function checkEdition(bundle, tag, { hasSections }) {
  const articles = bundle.articles ?? [];
  const ids = articles.map((article) => article.id);

  if (ids.length !== new Set(ids).size) {
    failures.push(`${tag}: duplicate article id in "articles"`);
  }

  const landings = articles.filter((article) => article.landing);
  if (landings.length > 1) {
    failures.push(`${tag}: ${landings.length} articles are marked landing, expected at most 1`);
  }
  if (landings.length === 1 && articles[0] !== landings[0]) {
    failures.push(`${tag}: the landing article must be first in "articles"`);
  }

  for (const article of articles) {
    if ((article.sections ?? []).length > MAX_SECTIONS_PER_ARTICLE) {
      failures.push(
        `${tag}: article "${article.id}" has ${article.sections.length} sections, at most ${MAX_SECTIONS_PER_ARTICLE}`,
      );
    }
    for (const section of article.sections ?? []) {
      if ((section.blocks ?? []).length > MAX_BLOCKS_PER_SECTION) {
        failures.push(
          `${tag}: "${article.id}" / "${section.heading ?? '(untitled)'}" has ${section.blocks.length} blocks, at most ${MAX_BLOCKS_PER_SECTION}`,
        );
      }
    }
  }

  if (!hasSections) return;

  const listed = new Set();
  const sectionIds = new Set();
  for (const section of bundle.sections ?? []) {
    if (sectionIds.has(section.id)) {
      failures.push(`${tag}: duplicate section id "${section.id}"`);
    }
    sectionIds.add(section.id);
    for (const docId of section.docIds ?? []) {
      if (!ids.includes(docId)) {
        failures.push(`${tag}: section "${section.id}" names unknown article "${docId}"`);
      }
      if (listed.has(docId)) {
        failures.push(`${tag}: article "${docId}" is listed in more than one section`);
      }
      listed.add(docId);
    }
  }

  // The contents page silently appends unclaimed articles, and drops a landing
  // article from the list entirely. Both are content bugs, not reader choices.
  for (const article of articles) {
    if (article.landing) {
      if (listed.has(article.id)) {
        failures.push(`${tag}: the landing article "${article.id}" must not be in "sections"`);
      }
      continue;
    }
    if (!listed.has(article.id)) {
      failures.push(`${tag}: article "${article.id}" is in no section of "sections"`);
    }
  }
}

/** Reference bundle for a group: English when present, otherwise the first tag. */
function pickReference(groupTags) {
  return (
    groupTags.find((tag) => tag === 'en') ??
    groupTags.find((tag) => tag === 'en-US') ??
    groupTags.find((tag) => tag === 'en-GB') ??
    [...groupTags].sort()[0]
  );
}

const groups = new Map();
for (const tag of tags) {
  const bundle = bundles.get(tag);
  if (bundle.__error) {
    failures.push(`${tag}: cannot read or parse docs bundle — ${bundle.__error}`);
    continue;
  }
  const version = versionOf(bundle);
  const members = groups.get(version) ?? [];
  members.push(tag);
  groups.set(version, members);
}

let newestEditionSize = 0;
for (const [version, groupTags] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
  const referenceTag = pickReference(groupTags);
  const reference = bundles.get(referenceTag);
  // Only an English reference can tell translation from coincidence: two
  // translations of the same sentence are allowed to look nothing alike, and a
  // group whose reference is not English (the newest edition, while it is being
  // written language by language) has nothing to compare against yet.
  const englishProse = isEnglish(referenceTag) ? new Set(prose(reference)) : null;
  const referenceCode = executables(reference);
  const hasSections = Array.isArray(reference.sections);

  if (version === CURRENT_VERSION) newestEditionSize = groupTags.length;

  for (const tag of groupTags) {
    const bundle = bundles.get(tag);
    compare(bundle, reference, 'docs', tag);
    checkEdition(bundle, tag, { hasSections });

    const code = executables(bundle);
    if (code.length === referenceCode.length) {
      code.forEach((sample, index) => {
        if (sample !== referenceCode[index]) {
          failures.push(`${tag}: code sample ${index + 1} changed a command or schema`);
        }
      });
    }

    if (englishProse && !isEnglish(tag) && tag !== referenceTag) {
      for (const text of prose(bundle)) {
        if (text.length >= 12 && englishProse.has(text)) {
          failures.push(`${tag}: prose left untranslated — "${text.slice(0, 80)}"`);
        }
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

const current = bundles.get('en');
const editions = [...groups.keys()].sort((a, b) => a - b).join('/');
console.log(
  `i18n docs check passed: ${tags.length} locales, editions ${editions}, ` +
    `${newestEditionSize} at v${CURRENT_VERSION}, ${current.articles.length} articles in en.`,
);
