import en from './locales/en.json';
import type { DocsBundle } from './types';

/**
 * The manual's locale bundles.
 *
 * The content is longer than interface copy and changes on its own schedule, so
 * it lives in its own code-split bundles instead of the 55 `i18n/locales/*.json`
 * files. It is still part of the i18n contract: every shipped tag has a bundle,
 * `scripts/i18n/docs-check.mjs` fails the build when one is missing or has
 * drifted, and the options entrypoint preloads the active one before the first
 * frame (see `registerLanguagePreloader`). There is deliberately no silent
 * English fallback for a shipped language — only for a tag this build does not
 * know, which cannot happen through the settings picker.
 */
export const DOCS_LOCALES = [
  'ar', 'am', 'bg', 'bn', 'ca', 'cs', 'da', 'de', 'el', 'en', 'en-AU', 'en-GB',
  'en-US', 'es', 'es-419', 'et', 'fa', 'fi', 'fil', 'fr', 'gu', 'he', 'hi',
  'hr', 'hu', 'id', 'it', 'ja', 'kn', 'ko', 'lt', 'lv', 'ml', 'mr', 'ms', 'nl',
  'no', 'pl', 'pt-BR', 'pt-PT', 'ro', 'ru', 'sk', 'sl', 'sr', 'sv', 'sw', 'ta',
  'te', 'th', 'tr', 'uk', 'vi', 'zh-CN', 'zh-TW',
] as const;

export type DocsLocale = (typeof DOCS_LOCALES)[number];

const loaders = import.meta.glob<{ default: DocsBundle }>('./locales/*.json');

const cache = new Map<string, DocsBundle>([['en', en as DocsBundle]]);

/**
 * The bundle already in memory, or English.
 *
 * Callers are options-page surfaces that have preloaded their language; the
 * fallback exists for a locale the build does not ship and for component tests,
 * never as the normal path for a shipped language.
 */
export function getDocsBundle(tag: string | undefined): DocsBundle {
  return (tag ? cache.get(tag) : undefined) ?? cache.get('en') ?? (en as DocsBundle);
}

/** Load one language's manual into the cache. Safe to call repeatedly. */
export async function loadDocsBundle(tag: string): Promise<DocsBundle> {
  const cached = cache.get(tag);
  if (cached) return cached;

  const loader = loaders[`./locales/${tag}.json`];
  if (!loader) return getDocsBundle('en');

  try {
    const module = await loader();
    cache.set(tag, module.default);
    return module.default;
  } catch (error) {
    console.error(`[Lumo] Failed to load the manual for "${tag}"`, error);
    return getDocsBundle('en');
  }
}

/** Test helper: forget every bundle except the canonical English one. */
export function clearDocsCache(): void {
  cache.clear();
  cache.set('en', en as DocsBundle);
}
