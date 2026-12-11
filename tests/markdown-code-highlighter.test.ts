import { describe, expect, it } from 'vitest';
import { createCodeHighlighterPlugin } from '@/lib/markdown/code-highlighter';

const THEMES: ['github-light', 'github-dark'] = ['github-light', 'github-dark'];

describe('markdown code highlighter', () => {
  it('ships a curated language table rather than the full shiki bundle', async () => {
    const plugin = createCodeHighlighterPlugin();
    expect(plugin.name).toBe('shiki');
    expect(plugin.getSupportedLanguages()).toContain('typescript');
    expect(plugin.getSupportedLanguages()).toContain('python');
    // A grammar nobody asks a chat sidebar for: pulling the full bundle in would
    // ship 235 of these.
    expect(plugin.getSupportedLanguages()).not.toContain('emacs-lisp');
  });

  it('accepts the fence labels people actually write', () => {
    const plugin = createCodeHighlighterPlugin();
    expect(plugin.supportsLanguage('ts' as never)).toBe(true);
    expect(plugin.supportsLanguage('bash' as never)).toBe(true);
    expect(plugin.supportsLanguage('yml' as never)).toBe(true);
    expect(plugin.supportsLanguage('fortran' as never)).toBe(false);
  });

  it('defaults to the two themes streamdown renders', () => {
    expect(createCodeHighlighterPlugin().getThemes()).toEqual(THEMES);
  });

  it('returns tokens through the callback instead of blocking the first render', async () => {
    const plugin = createCodeHighlighterPlugin();
    const tokens = await new Promise((resolve) => {
      const immediate = plugin.highlight(
        { code: 'const answer = 42;', language: 'javascript', themes: THEMES },
        resolve,
      );
      // Streamdown renders the plain code, then re-renders from the callback.
      expect(immediate).toBeNull();
    });
    expect(tokens).toMatchObject({ tokens: expect.any(Array) });
  });

  it('loads every grammar it advertises', async () => {
    const plugin = createCodeHighlighterPlugin();
    for (const language of plugin.getSupportedLanguages()) {
      const result = await new Promise((resolve) => {
        plugin.highlight({ code: 'x = 1', language, themes: THEMES }, resolve);
      });
      // A grammar id without a chunk would reject here instead of rendering.
      expect(result, language).toMatchObject({ tokens: expect.any(Array) });
    }
  }, 60_000);

  it('falls back to plain text for a language it does not ship', async () => {
    const plugin = createCodeHighlighterPlugin();
    const result = await new Promise((resolve) => {
      plugin.highlight(
        { code: 'program hello; begin end.', language: 'fortran' as never, themes: THEMES },
        resolve,
      );
    });
    expect(result).toMatchObject({ tokens: expect.any(Array) });
  });
});
