// @vitest-environment jsdom
/**
 * The manual is a hash sub-view, so the behaviour worth pinning is navigation:
 * the landing page and its contents, a deep link from a setting's question mark,
 * back/forward, and what an edition written before this rewrite still shows.
 * Layout is not asserted — that belongs to the visual review.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CATALOG_PROVIDERS } from '@/lib/mcp/extension-catalog';

const language = vi.hoisted(() => ({ value: 'zh-CN' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: language.value, resolvedLanguage: language.value },
  }),
}));

const { DocsPage } = await import('@/entrypoints/options/docs/DocsPage');
const { loadDocsBundle, getDocsBundle } = await import('@/entrypoints/options/docs/locale');

function setHash(hash: string) {
  window.location.hash = hash;
  fireEvent(window, new HashChangeEvent('hashchange'));
}

beforeAll(async () => {
  // A direct component test has to do the preloading the options entrypoint does.
  await loadDocsBundle('zh-CN');
});

afterEach(() => {
  cleanup();
  language.value = 'zh-CN';
  window.location.hash = '';
});

describe('manual page', () => {
  it('opens with the landing page, then lists every article under a section', () => {
    window.location.hash = '#docs';
    render(<DocsPage />);

    screen.getByRole('heading', { level: 1, name: '在浏览器里完成操作' });
    const contents = within(screen.getByRole('navigation', { name: '目录' }));

    // Derived from the bundle that ships: an article the nav forgets, or a row
    // that opens the wrong id, fails without the article list existing twice.
    const links = contents.getAllByRole('link');
    for (const article of getDocsBundle('zh-CN').articles) {
      const link = links.find((node) => node.getAttribute('href') === `#docs/${article.id}`);
      if (article.landing) {
        expect(link, 'the landing article must not be a row').toBeUndefined();
        continue;
      }
      expect(link, `no contents row for ${article.id}`).toBeDefined();
      expect(link!.textContent).toContain(article.title);
    }

    for (const section of getDocsBundle('zh-CN').sections ?? []) {
      contents.getByRole('heading', { name: section.title });
    }
  });

  it('opens a deep-linked article and follows in-page hash navigation', () => {
    window.location.hash = '#docs/tools';
    render(<DocsPage />);

    screen.getByRole('heading', { name: '接入工具' });
    // Breadcrumb back to the contents.
    expect(screen.getByRole('link', { name: '手册' }).getAttribute('href')).toBe('#docs');

    setHash('#docs/quick-start');
    screen.getByRole('heading', { name: '快速开始' });
    expect(screen.queryByRole('heading', { name: '接入工具' })).toBeNull();
  });

  it('falls back to the contents page for an unknown article', () => {
    window.location.hash = '#docs/not-an-article';
    render(<DocsPage />);

    const contents = within(screen.getByRole('navigation', { name: '目录' }));
    contents.getByRole('link', { name: /接入工具/ });
  });

  it('renders catalog provider links from the catalog, never hard-coded ids', () => {
    window.location.hash = '#docs/extension-service';
    render(<DocsPage />);

    const provider = CATALOG_PROVIDERS.find((entry) => entry.key === 'lumo-userscripts')!;
    const chrome = provider.listings.find((listing) => listing.store === 'chrome')!;
    const edge = provider.listings.find((listing) => listing.store === 'edge')!;
    const local = provider.listings.find((listing) => listing.store === 'local');

    const links = screen.getAllByRole('link');
    expect(links.some((link) => link.getAttribute('href')?.includes(chrome.id))).toBe(true);
    expect(links.some((link) => link.getAttribute('href')?.includes(edge.id))).toBe(true);

    // A development build's listing only exists on the machine that built it.
    if (local) {
      expect(links.some((link) => link.getAttribute('href')?.includes(local.id))).toBe(false);
    }
  });

  it('starts a newly opened article at the top of the options scroller', () => {
    const main = document.createElement('main');
    main.id = 'options-main';
    const scrollTo = vi.fn();
    main.scrollTo = scrollTo as unknown as typeof main.scrollTo;
    document.body.appendChild(main);

    window.location.hash = '#docs';
    render(<DocsPage />);
    scrollTo.mockClear();

    setHash('#docs/tools');
    expect(scrollTo).toHaveBeenCalledWith({ top: 0 });

    main.remove();
  });
});
