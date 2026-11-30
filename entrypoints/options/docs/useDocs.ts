import { useTranslation } from 'react-i18next';
import { getDocsBundle } from './locale';
import type { DocsBundle } from './types';

/**
 * The manual for the active language.
 *
 * Synchronous on purpose: the options entrypoint registers the docs loader as a
 * language preloader, so `applyLanguage` has already put this bundle in memory
 * before i18next announces the language change. A shipped language therefore
 * never paints English first — which is the bug this replaced.
 *
 * `useTranslation` is used only for its re-render on `languageChanged`; the
 * project's `TranslationSchema` stays interface-only.
 */
export function useDocs(): DocsBundle {
  const { i18n } = useTranslation();
  return getDocsBundle(i18n?.resolvedLanguage ?? i18n?.language);
}
