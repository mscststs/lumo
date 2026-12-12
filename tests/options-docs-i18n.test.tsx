// @vitest-environment jsdom
/**
 * The manual must follow the same language as the interface, on the first
 * frame — the bug this covers was the manual painting English because its
 * bundle was loaded after `languageChanged` (or not at all).
 *
 * These tests use the real i18n instance and the real preloader wiring, unlike
 * `options-docs-page.test.tsx`, which mocks `react-i18next` to isolate routing.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import i18n, { applyLanguage, registerLanguagePreloader } from '@/i18n';
import { DocsPage } from '@/entrypoints/options/docs/DocsPage';
import { clearDocsCache, getDocsBundle, loadDocsBundle } from '@/entrypoints/options/docs/locale';

registerLanguagePreloader(loadDocsBundle);

afterEach(async () => {
  cleanup();
  window.location.hash = '';
  await applyLanguage('en');
});

describe('manual language preloading', () => {
  it('has the bundle in memory before languageChanged fires', async () => {
    clearDocsCache();

    let seenAtEvent: string | undefined;
    const onChanged = (tag: string) => {
      seenAtEvent = getDocsBundle(tag).navLabel;
    };
    i18n.on('languageChanged', onChanged);

    await applyLanguage('zh-CN');
    i18n.off('languageChanged', onChanged);

    expect(seenAtEvent).toBe('手册');
    expect(getDocsBundle('zh-CN').articles.map((article) => article.title)).toContain(
      '扩展服务',
    );
  });
  it('renders the interface language on the first frame', async () => {
    window.location.hash = '#docs';
    await applyLanguage('zh-CN');
    render(<DocsPage />);

    screen.getByRole('navigation', { name: '目录' });
    screen.getByRole('heading', { level: 1, name: '在浏览器里完成操作' });
    expect(screen.getAllByRole('link', { name: /扩展服务/ }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('heading', { name: 'Manual' })).toBeNull();
  });

  it('preloads a non-Chinese, RTL locale and follows its direction', async () => {
    await applyLanguage('de');
    expect(getDocsBundle('de').navLabel).toBe('Handbuch');

    await applyLanguage('ar');
    expect(getDocsBundle('ar').navLabel).toBe('الدليل');
    expect(document.documentElement.dir).toBe('rtl');

    window.location.hash = '#docs';
    render(<DocsPage />);
    screen.getByRole('navigation', { name: getDocsBundle('ar').indexLabel });
  });

  it('switches the manual when the interface language changes', async () => {
    window.location.hash = '#docs';
    await applyLanguage('zh-CN');
    render(<DocsPage />);
    screen.getByRole('navigation', { name: '目录' });

    await applyLanguage('en');
    screen.getByRole('navigation', { name: 'Contents' });
    expect(screen.queryByRole('navigation', { name: '目录' })).toBeNull();
  });
});
