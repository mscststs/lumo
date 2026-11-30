/**
 * The application's single i18next instance.
 *
 * Architecture: the bundles live in `i18n/load-locale.ts` (code-split chunks),
 * i18next reaches them through `i18n/backend.ts`, and the DOM mirror lives in
 * `i18n/document-sync.ts`. Nothing here keeps its own copy of "which languages
 * are loaded" — i18next's store is the only source of truth, and
 * `resolvedLanguage` is the only honest answer to "what is on screen".
 *
 * That matters because the previous shape was hand-rolled (`addResourceBundle`
 * plus a `loaded` Set) and it failed silently: a chunk that did not load became
 * "English registered as the zh-CN translation", the page rendered English with
 * `lang="zh-CN"`, and the language picker — which derives its label from
 * `detectLanguage()`, not from i18next — still claimed 简体中文.
 */

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { activeLanguageTag } from './active-language';
import { bundleBackend } from './backend';
import { applyDocumentLanguage } from './document-sync';
import en from './locales/en.json';
import { DEFAULT_LOCALE, resolveLanguage, type LocaleTag } from './locales';

export {
  DEFAULT_LOCALE,
  LOCALE_TAGS,
  detectLanguage,
  localeDirection,
  matchLocale,
  normalizeLanguage,
  resolveLanguage,
  sortLocalesForPicker,
  type LanguagePreference,
  type LocaleDescriptor,
  type LocaleTag,
} from './locales';

i18n.use(bundleBackend).use(initReactI18next).init({
  // English is bundled, not fetched: it is the bundle every other language
  // resolves its missing keys against, and the language the UI degrades to when
  // a chunk cannot be loaded — that path must never depend on a fetch.
  resources: { [DEFAULT_LOCALE]: { translation: en } },
  // Let the backend serve every other language even though `resources` is set.
  partialBundledLanguages: true,
  // Start on the fallback bundle and let `applyLanguage()` do the switching.
  // Starting on the *detected* tag would make i18next claim a language whose
  // bundle is not loaded yet, which is exactly the state that reads as "the UI
  // is in English but everything says zh-CN".
  lng: DEFAULT_LOCALE,
  fallbackLng: DEFAULT_LOCALE,
  // We ship exact tags (`zh-CN`, `pt-BR`), so `zh-CN` must not resolve to `zh`.
  load: 'currentOnly',
  // React renders outside Suspense; returning a key while a bundle is loading
  // would flash raw dots across the UI.
  react: { useSuspense: false },
  interpolation: { escapeValue: false },
});

/**
 * The tag actually rendering (see `i18n/active-language.ts`).
 *
 * `i18n.language` is the tag that was *requested* — i18next keeps it even when
 * the bundle never arrived and the visible text came from the fallback.
 */
function activeTag(): LocaleTag {
  return activeLanguageTag(i18n);
}

/** Keep `<html lang>`/`dir` (and the declared page title) on the rendered language. */
function syncDocument(): void {
  const tag = activeTag();
  applyDocumentLanguage(tag, (key) => String(i18n.t(key, { lng: tag })));
}

i18n.on('languageChanged', syncDocument);
syncDocument();

/**
 * Optional per-page content loader, keyed by the tag being applied.
 *
 * The options page registers the manual's loader here so the docs are in memory
 * before `languageChanged` fires. Keeping it a callback rather than a direct
 * import is what stops the side panel and the service worker from downloading a
 * 20 KB manual they never render.
 *
 * Best effort by contract: content is not the interface, so a loader that
 * rejects costs the manual, never the language switch (see `applyLanguage`).
 */
let languagePreloader: ((tag: LocaleTag) => Promise<unknown>) | null = null;

export function registerLanguagePreloader(
  loader: (tag: LocaleTag) => Promise<unknown>,
): void {
  languagePreloader = loader;
}

export default i18n;

/**
 * Switch to a stored language preference.
 *
 * Takes the value rather than reading storage itself: language and theme live in
 * the same `uiSettings` record, and both are needed before the first paint, so
 * `lib/page-bootstrap.ts` reads that record once and distributes it. Two
 * independent reads on the critical path was the previous shape, and it made the
 * cold-start latency the sum of both round trips.
 *
 * Returns the language that is now rendering: `requested` on success and
 * `DEFAULT_LOCALE` when the bundle could not be loaded. Callers that persist the
 * preference keep the *user's* choice either way — a failed chunk is a transient
 * environment problem, not a reason to rewrite their setting.
 */
export async function applyLanguage(language: unknown): Promise<LocaleTag> {
  const requested = resolveLanguage(language);

  // Content bundles load before the switch: a page that renders on
  // `languageChanged` must never see the previous language's manual. Isolated
  // because content is best effort — a manual that fails to load must not cost
  // the interface its language.
  try {
    await languagePreloader?.(requested);
  } catch (error) {
    console.error(`[Lumo] Failed to preload content for "${requested}":`, error);
  }

  try {
    await i18n.changeLanguage(requested);
  } catch (error) {
    // `changeLanguage` only rejects on a programming error; a missing chunk is
    // reported to the backend and handled by the `resolvedLanguage` check below.
    console.error(`[Lumo] Failed to switch to "${requested}":`, error);
  }

  if (activeTag() === requested) return requested;

  // The bundle never arrived (a stale chunk after a rebuild, a dev server that
  // is down). i18next has already rendered the English fallback while
  // `language` still said `requested`; put the instance back on the truth so the
  // UI, the picker and `<html lang>` agree on what is actually on screen.
  console.error(
    `[Lumo] The "${requested}" language bundle could not be loaded; using "${DEFAULT_LOCALE}".`,
  );
  await i18n.changeLanguage(DEFAULT_LOCALE);
  return DEFAULT_LOCALE as LocaleTag;
}

/** Track language edits made in another context (e.g. the options page). */
export function watchLanguageChanges(): void {
  // Guarded: the same module runs in a unit test and in the Vite dev server,
  // where `chrome.storage` does not exist.
  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (!('uiSettings' in changes)) return;
    const newSettings = changes.uiSettings?.newValue as { language?: unknown } | undefined;
    if (newSettings && 'language' in newSettings) {
      void applyLanguage(newSettings.language);
    }
  });
}
