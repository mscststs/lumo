import { describe, expect, it } from 'vitest';
import { CATALOG_PROVIDERS } from '@/lib/mcp/extension-catalog';
import en from '@/entrypoints/options/docs/locales/en.json';
import zh from '@/entrypoints/options/docs/locales/zh-CN.json';
import { DOC_IDS, type DocsBundle } from '@/entrypoints/options/docs/types';

const bundles: DocsBundle[] = [en as DocsBundle, zh as DocsBundle];

/**
 * The two manual rules `scripts/i18n/docs-check.mjs` cannot express.
 *
 * That script compares the manual's bundles to each other: shape, links,
 * untranslated prose, code samples identical apart from comments. It cannot see
 * the TypeScript routing table (`DOC_IDS`) or the extension catalog, so these
 * two crossings stay here — everything else is the script's job and is a gate
 * through `tests/i18n-contract.test.ts`.
 *
 * Only the current edition is held to `DOC_IDS`; an older edition states its
 * age to the reader instead of pretending otherwise.
 */
describe('manual content contract', () => {
  it('covers every declared article in the current edition, once', () => {
    expect(zh.articles.map((article) => article.id)).toEqual([...DOC_IDS]);
  });

  it('names a real catalog provider with a store listing on each store', () => {
    for (const bundle of bundles) {
      for (const article of bundle.articles) {
        for (const section of article.sections) {
          for (const block of section.blocks) {
            if (block.kind !== 'provider') continue;
            const provider = CATALOG_PROVIDERS.find((entry) => entry.key === block.providerKey);
            expect(provider, block.providerKey).toBeTruthy();
            expect(provider!.listings.some((listing) => listing.store === 'chrome')).toBe(true);
            expect(provider!.listings.some((listing) => listing.store === 'edge')).toBe(true);
          }
        }
      }
    }
  });
});
