// @vitest-environment jsdom
/**
 * The frontmatter card is the rendered view of a manifest that used to leak into
 * the markdown body as a heading.
 *
 * What matters: the fields a skill actually declares are readable without
 * opening the source, the labels stay the YAML keys the user edits, and a plain
 * markdown file with frontmatter gets the same treatment. The `/skill:` chip is
 * only offered where the skill index would actually route it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('react-i18next', async () => (await import('./helpers/mocks')).i18nMock());

const { FrontmatterCard, isSkillManifest } = await import('@/entrypoints/preview/FrontmatterCard');

const SKILL_PATH = 'skills/ai-sdk/SKILL.md';

const writeText = vi.fn(async () => {});

beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
  writeText.mockClear();
});

afterEach(() => {
  cleanup();
});

function renderCard(data: Record<string, unknown>, path = SKILL_PATH) {
  return render(<FrontmatterCard data={data} path={path} />);
}

describe('isSkillManifest', () => {
  it('recognises the spec path and nothing else', () => {
    expect(isSkillManifest('skills/ai-sdk/SKILL.md')).toBe(true);
    expect(isSkillManifest('skills/ai-sdk/references/SKILL.md')).toBe(true);
    expect(isSkillManifest('notes/SKILL.md')).toBe(false);
    expect(isSkillManifest('skills/ai-sdk/README.md')).toBe(false);
  });
});

describe('FrontmatterCard', () => {
  it('shows the routing fields, license and the command trigger', async () => {
    renderCard({
      name: 'ai-sdk',
      description: 'Build AI features with the AI SDK.',
      license: 'MIT',
    });

    screen.getByText('ai-sdk');
    screen.getByText('Build AI features with the AI SDK.');
    screen.getByText('MIT');

    const command = screen.getByText('/skill:ai-sdk');
    fireEvent.click(command);
    expect(writeText).toHaveBeenCalledWith('/skill:ai-sdk');
  });

  it('keeps the YAML field names as labels', () => {
    renderCard({
      name: 'pdf-tools',
      compatibility: 'Requires poppler',
      'allowed-tools': 'Bash(git:*) Edit',
    });

    screen.getByText('compatibility');
    screen.getByText('Requires poppler');
    screen.getByText('allowed-tools');
    // The spec allows one whitespace-separated string; both tools become chips.
    screen.getByText('Bash(git:*)');
    screen.getByText('Edit');
  });

  it('flags a skill that is hidden from model invocation', () => {
    renderCard({ name: 'quiet', 'disable-model-invocation': true });

    screen.getByTitle('skills.list.hiddenFromModel');
  });

  it('shows arbitrary metadata and unknown keys by the same rules', () => {
    renderCard({
      name: 'notes',
      metadata: { author: 'Ada', version: 2 },
      tags: ['writing', 'draft'],
      title: 'ignored because name wins',
    });

    screen.getByText('metadata');
    screen.getByText('author');
    screen.getByText('Ada');
    screen.getByText('version');
    screen.getByText('tags');
    screen.getByText('writing');
    // `title` is an alias of `name`, not a second field.
    expect(screen.queryByText('ignored because name wins')).toBeNull();
  });

  it('offers no command outside a skill manifest', () => {
    renderCard({ name: 'ai-sdk', description: 'A note.' }, 'notes/ai-sdk.md');

    expect(screen.queryByText('/skill:ai-sdk')).toBeNull();
  });

  it('renders nothing for an empty mapping', () => {
    const { container } = renderCard({});
    expect(container.innerHTML).toBe('');
  });
});
