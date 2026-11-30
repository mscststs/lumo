import { describe, expect, it } from 'vitest';
import { CATALOG_PROVIDERS } from '@/lib/mcp/extension-catalog';
import en from '@/entrypoints/options/docs/locales/en.json';
import zh from '@/entrypoints/options/docs/locales/zh-CN.json';
import type { DocBlock, DocsBundle } from '@/entrypoints/options/docs/types';
import { DOC_IDS, isDocId } from '@/entrypoints/options/docs/types';

const docsEn = en as DocsBundle;
const docsZh = zh as DocsBundle;

/**
 * The manual ships in two languages, and a translated page that has drifted —
 * a missing table row, one capability fewer, a related link that no longer
 * exists — is invisible until a reader notices. These checks compare structure,
 * not prose: wording is allowed to differ, shape is not.
 */

function blockShape(block: DocBlock): unknown {
  switch (block.kind) {
    case 'paragraph':
    case 'note':
      return {
        kind: block.kind,
        tone: block.kind === 'note' ? block.tone : undefined,
        hasTitle: block.kind === 'note' ? Boolean(block.title) : undefined,
      };
    case 'list':
      return { kind: block.kind, ordered: Boolean(block.ordered), items: block.items.length };
    case 'steps':
      return {
        kind: block.kind,
        items: block.items.map((item) => Boolean(item.detail)),
      };
    case 'code':
      return { kind: block.kind, hasCaption: Boolean(block.caption) };
    case 'table':
      return {
        kind: block.kind,
        columns: block.head.length,
        rows: block.rows.map((row) => row.length),
      };
    case 'provider':
      return {
        kind: block.kind,
        providerKey: block.providerKey,
        capabilities: block.capabilities.length,
        hasNote: Boolean(block.note),
        repoUrl: block.repoUrl,
      };
  }
}

function articleShape(bundle: DocsBundle) {
  return bundle.articles.map((article) => ({
    id: article.id,
    related: article.related ?? [],
    sections: article.sections.map((section) => ({
      hasHeading: Boolean(section.heading),
      blocks: section.blocks.map(blockShape),
    })),
  }));
}

/** Every string a reader can see, including captions and table cells. */
function strings(bundle: DocsBundle): string[] {
  const out = [bundle.navLabel, bundle.title, bundle.description, bundle.indexLabel, bundle.backLabel, bundle.relatedLabel, bundle.capabilitiesLabel, bundle.installLabel, bundle.storeChrome, bundle.storeEdge, bundle.sourceLabel];

  for (const article of bundle.articles) {
    out.push(article.title, article.summary);
    for (const section of article.sections) {
      if (section.heading) out.push(section.heading);
      for (const block of section.blocks) {
        switch (block.kind) {
          case 'paragraph':
            out.push(block.text);
            break;
          case 'code':
            // Code samples may legitimately contain `{{`/`}}` (JSON, shell);
            // only prose is at risk if the manual ever moves into i18next.
            out.push(block.caption ?? '');
            break;
          case 'list':
            out.push(...block.items);
            break;
          case 'steps':
            out.push(...block.items.flatMap((item) => [item.title, item.detail ?? '']));
            break;
          case 'table':
            out.push(...block.head, ...block.rows.flat());
            break;
          case 'note':
            out.push(block.title ?? '', block.text);
            break;
          case 'provider':
            out.push(...block.capabilities, block.note ?? '');
            break;
        }
      }
    }
  }

  return out.filter((value) => value.length > 0);
}

describe('manual content contract', () => {
  it('covers every declared article in both languages, once', () => {
    for (const bundle of [docsEn, docsZh]) {
      expect(bundle.articles.map((article) => article.id)).toEqual([...DOC_IDS]);
    }
  });

  it('keeps the Chinese translation structurally identical to English', () => {
    expect(articleShape(docsZh)).toEqual(articleShape(docsEn));
  });

  it('only links to existing articles or external https pages', () => {
    for (const bundle of [docsEn, docsZh]) {
      for (const article of bundle.articles) {
        expect((article.related ?? []).every(isDocId)).toBe(true);
        for (const section of article.sections) {
          for (const block of section.blocks) {
            const texts =
              block.kind === 'paragraph' || block.kind === 'note'
                ? [block.text]
                : block.kind === 'list'
                  ? block.items
                  : block.kind === 'steps'
                    ? block.items.map((item) => item.detail ?? '')
                    : [];
            for (const text of texts) {
              for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
                const href = match[1]!;
                if (href.startsWith('#')) {
                  expect(isDocId(href.replace('#docs/', ''))).toBe(true);
                } else {
                  expect(href.startsWith('https://')).toBe(true);
                }
              }
            }
          }
        }
      }
    }
  });

  it('names a real catalog provider with a store listing on each store', () => {
    for (const bundle of [docsEn, docsZh]) {
      for (const article of bundle.articles) {
        for (const section of article.sections) {
          for (const block of section.blocks) {
            if (block.kind !== 'provider') continue;
            const provider = CATALOG_PROVIDERS.find((entry) => entry.key === block.providerKey);
            expect(provider, block.providerKey).toBeTruthy();
            expect(provider!.listings.some((listing) => listing.store === 'chrome')).toBe(true);
            expect(provider!.listings.some((listing) => listing.store === 'edge')).toBe(true);
          }
        }
      }
    }
  });

  it('keeps code samples executable-identical across languages', () => {
    // Comments are translated; commands, schemas and JSON are not. Comparing
    // after dropping comment lines catches a command that drifted in one
    // translation without failing on the translated captions.
    const codeBlocks = (bundle: DocsBundle) =>
      bundle.articles
        .flatMap((article) => article.sections.flatMap((section) => section.blocks))
        .flatMap((block) =>
          block.kind === 'code'
            ? [
                block.code
                  .split('\n')
                  .filter((line) => !/^\s*(#|\/\/|description:)/.test(line))
                  .join('\n')
                  .trim(),
              ]
            : [],
        );

    expect(codeBlocks(docsZh)).toEqual(codeBlocks(docsEn));
  });

  it('has no double braces that a future i18next move would interpolate', () => {
    for (const bundle of [docsEn, docsZh]) {
      for (const text of strings(bundle)) {
        expect(text).not.toContain('{{');
        expect(text).not.toContain('}}');
      }
    }
  });

  it('does not leave prose untranslated', () => {
    const prose = (bundle: DocsBundle) =>
      bundle.articles.flatMap((article) => [
        article.title,
        article.summary,
        ...article.sections.flatMap((section) =>
          section.blocks.flatMap((block) => {
            switch (block.kind) {
              case 'paragraph':
              case 'note':
                return [block.text];
              case 'list':
                return block.items;
              case 'steps':
                return block.items.flatMap((item) => [item.title, item.detail ?? '']);
              case 'provider':
                return [...block.capabilities, block.note ?? ''];
              // Tables mix prose with identifiers (`ok`, `enabled`, channel
              // names) that are intentionally identical; code and captions are
              // covered by the structural comparison above.
              default:
                return [];
            }
          }),
        ),
      ]);

    const english = new Set(prose(docsEn));
    expect(prose(docsZh).filter((text) => english.has(text))).toEqual([]);
  });

  it('carries no untranslated placeholder or tooling marker', () => {
    for (const text of strings(docsZh)) {
      expect(text).not.toMatch(/TODO|FIXME|__MSG_|\{\{/);
    }
  });
});
