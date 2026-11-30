import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOCALE_TAGS } from '@/i18n/locales';
import { DOCS_LOCALES } from '@/entrypoints/options/docs/locale';

/**
 * Every language the extension ships must have a manual.
 *
 * `scripts/i18n/docs-check.mjs` is the full contract (structure, translation,
 * code samples). This is the cheap guard that keeps a new locale in
 * `i18n/locales.ts` from silently falling back to English in the options page.
 */
describe('manual locale coverage', () => {
  it('lists exactly the shipped locales, in the same order', () => {
    expect([...DOCS_LOCALES]).toEqual([...LOCALE_TAGS]);
  });

  it('has a readable three-article bundle for every locale', () => {
    for (const tag of LOCALE_TAGS) {
      const path = join(
        process.cwd(),
        'entrypoints/options/docs/locales',
        `${tag}.json`,
      );
      const bundle = JSON.parse(readFileSync(path, 'utf8')) as {
        navLabel?: string;
        articles?: { id?: string; sections?: unknown[] }[];
      };

      expect(bundle.navLabel, tag).toBeTruthy();
      expect(bundle.articles?.length, tag).toBe(3);
      expect(
        bundle.articles?.every((article) => article.id && Array.isArray(article.sections)),
        tag,
      ).toBe(true);
    }
  });
});
