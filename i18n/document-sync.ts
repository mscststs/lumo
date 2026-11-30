/**
 * Mirroring the active language onto the document.
 *
 * Kept out of `i18n/index.ts` because it is the one piece of the i18n setup that
 * touches the DOM: it can be unit-tested with a plain `document`, and the
 * translation lookup stays injected (this module does not import i18next).
 */

import { localeDirection } from './locales';

/**
 * `<meta name="i18n-title" content="options.title">` declares which key names the
 * page in the tab strip. The static `<title>` in the HTML stays as the
 * pre-script/no-JS value; declaring the key in markup rather than branching on
 * the page in code is what keeps this file page-agnostic.
 */
const TITLE_KEY_SELECTOR = 'meta[name="i18n-title"]';

/**
 * Set `<html lang>`/`<html dir>` and, when the page declares one, its title.
 *
 * `tag` must be the language actually rendering — not the one that was
 * requested. i18next keeps `language` on the requested tag even when the bundle
 * never arrived, while `resolvedLanguage` points at the fallback that produced
 * the visible text; a document that says `lang="zh-CN"` over English copy
 * misleads screen readers, translation engines and hyphenation alike.
 */
export function applyDocumentLanguage(tag: string, translate: (key: string) => string): void {
  if (typeof document === 'undefined') return;

  const root = document.documentElement;
  root.lang = tag;
  root.dir = localeDirection(tag);

  const titleKey = document.querySelector(TITLE_KEY_SELECTOR)?.getAttribute('content');
  if (titleKey) document.title = translate(titleKey);
}
