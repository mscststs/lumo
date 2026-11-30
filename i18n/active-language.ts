/**
 * "What language is actually on screen?"
 *
 * `i18next.language` answers "which tag was requested" — and it keeps that tag
 * even when the bundle never arrived, in which case the visible text came from
 * the fallback bundle. `resolvedLanguage` is the first language in the hierarchy
 * that has strings, i.e. the one that produced the text the user is reading.
 *
 * Everything that mirrors the language outside i18next — `<html lang>`, `dir`,
 * the tab title, the picker's own label — must use this, or the document ends up
 * asserting `zh-CN` over English copy.
 *
 * Takes the instance as an argument rather than importing the app singleton, so
 * UI components (and tests) can use it with whatever instance `useTranslation()`
 * handed them.
 */

import type { i18n } from 'i18next';
import { DEFAULT_LOCALE, type LocaleTag } from './locales';

export function activeLanguageTag(instance: i18n): LocaleTag {
  return (instance.resolvedLanguage ?? instance.language ?? DEFAULT_LOCALE) as LocaleTag;
}
