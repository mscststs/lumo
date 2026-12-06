// @vitest-environment jsdom
/**
 * Failures must be honest.
 *
 * The reported bug: the options page rendered English while the language picker
 * read `自动 · 简体中文` and `<html lang>` said `zh-CN`. The cause was a bundle
 * that never loaded being treated as a successful switch. These tests break the
 * loader for exactly one tag and assert that the UI state, the document metadata
 * and the picker's own label all land on the truth instead of the request.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n/load-locale', async () => {
  const actual =
    await vi.importActual<typeof import('@/i18n/load-locale')>('@/i18n/load-locale');
  return {
    ...actual,
    loadLocaleBundle: vi.fn(async (tag: string) => {
      if (tag === 'zh-CN') throw new actual.LocaleLoadError(tag, 'chunk missing');
      return actual.loadLocaleBundle(tag);
    }),
  };
});

import i18n, { applyLanguage } from '@/i18n';
import { activeLanguageTag } from '@/i18n/active-language';

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  await applyLanguage('en');
  consoleError.mockRestore();
  document.querySelector('meta[name="i18n-title"]')?.remove();
  document.title = '';
});

describe('a language bundle that cannot be loaded', () => {
  it('keeps rendering English instead of claiming the requested tag', async () => {
    const applied = await applyLanguage('zh-CN');

    expect(applied).toBe('en');
    // i18next keeps `language` on the requested tag even when its bundle never
    // arrived; `resolvedLanguage` is what actually produced the visible text.
    expect(i18n.language).toBe('en');
    expect(i18n.resolvedLanguage).toBe('en');
    expect(activeLanguageTag(i18n)).toBe('en');
    expect(i18n.t('options.ui.languageAuto')).toBe('Auto');
  });

  it('leaves the document metadata on the language that is rendering', async () => {
    await applyLanguage('zh-CN');

    expect(document.documentElement.lang).toBe('en');
    expect(document.documentElement.dir).toBe('ltr');
  });

  it('still switches once a bundle can be loaded', async () => {
    await applyLanguage('zh-CN');

    expect(await applyLanguage('de')).toBe('de');
    expect(i18n.t('sidebar.settings')).toBe('Einstellungen');
    expect(document.documentElement.lang).toBe('de');
  });
});

describe('a language that loads', () => {
  it('switches the instance, the document and the page title together', async () => {
    const meta = document.createElement('meta');
    meta.name = 'i18n-title';
    meta.content = 'options.title';
    document.head.append(meta);

    expect(await applyLanguage('de')).toBe('de');

    expect(document.documentElement.lang).toBe('de');
    // The declared key is what localises the browser tab; the static
    // `<title>Lumo Settings</title>` in the HTML is only the pre-script value.
    expect(document.title).toBe(i18n.t('options.title'));
    expect(document.title).toBe('Lumo-Einstellungen');
  });
});
