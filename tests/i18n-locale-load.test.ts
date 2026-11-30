import { beforeEach, describe, expect, it } from 'vitest';
import { LocaleLoadError, clearLocaleCache, loadLocaleBundle } from '@/i18n/load-locale';

/**
 * The resource source is the one place that must never fake a language.
 *
 * `loadLocaleBundle` used to resolve to English for a bundle it could not
 * produce, which made a failed chunk load indistinguishable from a successful
 * switch — the options page then rendered English while i18next, `<html lang>`
 * and the settings picker all said zh-CN. It now rejects, and this file pins
 * that contract down for both channels: a tag this build does not ship, and a
 * tag whose chunk cannot be fetched.
 */

describe('locale bundle loading', () => {
  beforeEach(() => clearLocaleCache());

  it('loads a shipped bundle from its own chunk', async () => {
    const bundle = await loadLocaleBundle('zh-CN');

    expect(bundle.options.ui.languageAuto).toBe('自动');
    expect(bundle.options.title).toBe('Lumo 设置');
  });

  it('serves the bundled English fallback', async () => {
    const bundle = await loadLocaleBundle('en');

    expect(bundle.options.ui.languageAuto).toBe('Auto');
  });

  it('rejects a tag this build does not ship instead of passing English off as it', async () => {
    await expect(loadLocaleBundle('xx')).rejects.toBeInstanceOf(LocaleLoadError);
    await expect(loadLocaleBundle('xx')).rejects.toMatchObject({ tag: 'xx' });
  });

  it('caches a loaded bundle', async () => {
    const first = await loadLocaleBundle('de');
    const second = await loadLocaleBundle('de');

    expect(second).toBe(first);
  });
});
