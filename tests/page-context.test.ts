import { describe, it, expect } from 'vitest';
import {
  buildPageContextAttachment,
  formatPageContext,
  formatPageContextForModel,
  isPageContextAttachment,
  mergePageContextAttachment,
  pageContextTabId,
  type PageContext,
} from '@/lib/conversation/page-context';
import type { TextAttachment } from '@/types';

const CONTEXT: PageContext = {
  tabId: 42,
  title: 'Example Domain',
  url: 'https://example.com/docs?a=1',
};

describe('formatPageContext', () => {
  it('includes the tab id, title and url', () => {
    const text = formatPageContext(CONTEXT);
    expect(text).toContain('tabId: 42');
    expect(text).toContain('title: Example Domain');
    expect(text).toContain('url: https://example.com/docs?a=1');
  });

  it('stays clean for the UI card: no marker and no tool hint', () => {
    // The `[referenced browser tab]` marker and the tool-calling hint are model
    // only — they must not leak into the transcript's attachment card.
    const text = formatPageContext(CONTEXT);
    expect(text).not.toContain('[referenced browser tab]');
    expect(text).not.toContain('page_*');
    expect(text).not.toContain('Use tabId');
  });
});

describe('formatPageContextForModel', () => {
  it('marks the referenced browser tab and keeps the tool calling convention', () => {
    const text = formatPageContextForModel(CONTEXT);
    expect(text).toContain('[referenced browser tab]');
    expect(text).toContain('tabId: 42');
    expect(text).toMatch(/tabId 42/);
    expect(text).toContain('page_*');
    expect(text).toContain('Use tabId');
  });
});

describe('buildPageContextAttachment', () => {
  it('marks the attachment as page context and carries the given id and label', () => {
    const attachment = buildPageContextAttachment('id-1', CONTEXT, 'Page');
    expect(attachment.id).toBe('id-1');
    expect(attachment.kind).toBe('page-context');
    expect(attachment.label).toBe('Page');
    expect(attachment.mediaType).toBe('text/plain');
    expect(isPageContextAttachment(attachment)).toBe(true);
  });

  it('separates the clean content from the model-facing text', () => {
    const attachment = buildPageContextAttachment('id-1', CONTEXT, 'Page');
    // The card shows clean identity; the marker and hint are model only.
    expect(attachment.content).toBe(formatPageContext(CONTEXT));
    expect(attachment.content).not.toContain('[referenced browser tab]');
    expect(attachment.modelText).toBe(formatPageContextForModel(CONTEXT));
    expect(attachment.modelText).toContain('[referenced browser tab]');
  });

  it('previews the title, which is what fits a narrow sidebar chip', () => {
    expect(buildPageContextAttachment('id-1', CONTEXT, 'Page').preview).toBe('Example Domain');
  });

  it('falls back to the url when the page has no title', () => {
    // Untitled pages (raw files, some SPAs before hydration) must still show
    // something identifiable rather than an empty chip.
    const attachment = buildPageContextAttachment('id-1', { ...CONTEXT, title: '' }, 'Page');
    expect(attachment.preview).toBe(CONTEXT.url);
  });

  it('does not classify ordinary text attachments as page context', () => {
    expect(
      isPageContextAttachment({
        id: 'x',
        mediaType: 'text/plain',
        content: 'hello',
        preview: 'hello',
      }),
    ).toBe(false);
  });
});

describe('pageContextTabId', () => {
  it('reads the tab id back out of the rendered block', () => {
    expect(pageContextTabId(buildPageContextAttachment('id-1', CONTEXT, 'Page'))).toBe(42);
  });

  it('answers for the persisted shape, not just for what this build builds', () => {
    // A draft written by an older build is just the stored record; the tab id
    // has always been the first line, so it must survive a round trip through
    // storage rather than only exist in memory.
    const stored: TextAttachment = {
      id: 'id-1',
      kind: 'page-context',
      mediaType: 'text/plain',
      content: 'tabId: 7\ntitle: Old\nexample\nurl: https://example.com',
      preview: 'Old',
    };
    expect(pageContextTabId(stored)).toBe(7);
  });

  it('answers null for anything that is not a page context', () => {
    const text: TextAttachment = {
      id: 'x',
      mediaType: 'text/plain',
      content: 'tabId: 7',
      preview: 'tabId: 7',
    };
    expect(pageContextTabId(text)).toBeNull();
  });
});

describe('mergePageContextAttachment', () => {
  const other = buildPageContextAttachment('id-2', { ...CONTEXT, tabId: 43 }, 'Page');

  it('appends a page context nobody else names', () => {
    const merged = mergePageContextAttachment([other], buildPageContextAttachment('a', CONTEXT, 'Page'));
    expect(merged.map((item) => item.id)).toEqual(['id-2', 'a']);
  });

  it('replaces the chip for the same tab instead of showing the page twice', () => {
    const older = buildPageContextAttachment('old', CONTEXT, 'Page');
    const newer = buildPageContextAttachment(
      'new',
      { ...CONTEXT, url: 'https://example.com/next' },
      'Page',
    );

    const merged = mergePageContextAttachment([older], newer);

    // One page, one chip: the identity block must not appear twice in a prompt,
    // and the newest read wins because the tab may have navigated since.
    expect(merged).toHaveLength(1);
    expect(merged[0]!.id).toBe('new');
    expect(merged[0]!.content).toContain('/next');
  });

  it('keeps the position of the replaced chip and every other attachment', () => {
    const older = buildPageContextAttachment('old', CONTEXT, 'Page');
    const text: TextAttachment = {
      id: 'text',
      mediaType: 'text/plain',
      content: 'hello',
      preview: 'hello',
    };

    const merged = mergePageContextAttachment([older, text], buildPageContextAttachment('new', CONTEXT, 'Page'));

    expect(merged.map((item) => item.id)).toEqual(['new', 'text']);
  });

  it('appends text attachments without touching page contexts', () => {
    const page = buildPageContextAttachment('page', CONTEXT, 'Page');
    const text: TextAttachment = { id: 't', mediaType: 'text/plain', content: 'x', preview: 'x' };
    expect(mergePageContextAttachment([page], text).map((item) => item.id)).toEqual(['page', 't']);
  });
});
