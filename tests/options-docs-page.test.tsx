// @vitest-environment jsdom
/**
 * The manual is a hash sub-view, so the behaviour worth pinning is navigation:
 * the contents page, a deep link from a setting's question mark, back/forward,
 * and the two language bundles. Layout is not asserted — that belongs to the
 * visual review, and a DOM snapshot would fail for reasons unrelated to intent.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CATALOG_PROVIDERS } from '@/lib/mcp/extension-catalog';

const language = vi.hoisted(() => ({ value: 'en' }));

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

afterEach(() => {
  cleanup();
  language.value = 'en';
  window.location.hash = '';
});

describe('manual page', () => {
  it('lists every article on the contents page', () => {
    window.location.hash = '#docs';
    render(<DocsPage />);

    screen.getByRole('heading', { name: 'Manual' });

    // Derived from the bundle that ships: an article the nav forgets, or a row
    // that opens the wrong id, fails without the article list existing twice.
    const links = screen.getAllByRole('link');
    for (const article of getDocsBundle('en').articles) {
      const link = links.find((node) => node.getAttribute('href') === `#docs/${article.id}`);
      expect(link, `no contents row for ${article.id}`).toBeDefined();
      expect(link!.textContent).toContain(article.title);
    }
  });

  it('groups the second part of a guide under it, without a card per article', () => {
    window.location.hash = '#docs';
    render(<DocsPage />);

    const overview = screen.getByRole('link', { name: /Let Lumo call capabilities/ });
    const partTwo = screen.getByRole('link', { name: /The wire contract behind/ });
    const standalone = screen.getByRole('link', { name: /One shell instead of dozens/ });

    // The part is nested in a list that belongs to the overview's own block.
    expect(partTwo.closest('ul')?.contains(overview)).toBe(false);
    expect(partTwo.closest('ul')?.parentElement).toBe(overview.parentElement);

    // An article with no group keeps its own block.
    expect(standalone.closest('ul')?.parentElement).not.toBe(overview.parentElement);

    // The visible "Contents" label is gone; the string is still the nav's name.
    expect(screen.queryByRole('heading', { name: 'Contents' })).toBeNull();
    screen.getByRole('navigation', { name: 'Contents' });
  });

  it('opens a deep-linked article and follows in-page hash navigation', () => {
    window.location.hash = '#docs/programmatic-tools';
    render(<DocsPage />);

    screen.getByRole('heading', { name: 'Programmatic tools' });
    // Breadcrumb back to the contents.
    expect(screen.getByRole('link', { name: 'Manual' }).getAttribute('href')).toBe('#docs');

    setHash('#docs/extension-service');
    screen.getByRole('heading', { name: 'Extension service' });
    expect(screen.queryByRole('heading', { name: 'Programmatic tools' })).toBeNull();
  });

  it('falls back to the contents page for an unknown article', () => {
    window.location.hash = '#docs/not-an-article';
    render(<DocsPage />);

    screen.getByRole('heading', { name: 'Manual' });
    screen.getByRole('link', { name: /Programmatic tools/ });
  });

  it('reads Chinese for any zh locale and English otherwise', async () => {
    // The options entrypoint preloads the active manual before the first frame;
    // a direct component test has to do that one step itself.
    await loadDocsBundle('zh-CN');

    language.value = 'zh-CN';
    window.location.hash = '#docs';
    render(<DocsPage />);
    screen.getByRole('heading', { name: '手册' });
    cleanup();

    language.value = 'ja';
    window.location.hash = '#docs';
    render(<DocsPage />);
    screen.getByRole('heading', { name: 'Manual' });
  });

  it('renders catalog provider links from the catalog, never hard-coded ids', () => {
    window.location.hash = '#docs/extension-service';
    render(<DocsPage />);

    const provider = CATALOG_PROVIDERS.find((entry) => entry.key === 'lumo-userscripts')!;
    const chrome = provider.listings.find((listing) => listing.store === 'chrome')!;
    const edge = provider.listings.find((listing) => listing.store === 'edge')!;
    const local = provider.listings.find((listing) => listing.store === 'local');

    const chromeLink = screen.getByRole('link', { name: 'Install — Chrome Web Store' });
    const edgeLink = screen.getByRole('link', { name: 'Install — Edge Add-ons' });
    expect(chromeLink.getAttribute('href')).toContain(chrome.id);
    expect(edgeLink.getAttribute('href')).toContain(edge.id);

    // A development build's listing only exists on the machine that built it.
    if (local) {
      expect(document.querySelector(`a[href*="${local.id}"]`)).toBeNull();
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

    setHash('#docs/extension-service');
    expect(scrollTo).toHaveBeenCalledWith({ top: 0 });

    main.remove();
  });
});
