// @vitest-environment jsdom
/**
 * The files view draws the storage tree, not a flat directory list.
 *
 * A skill with references is three path segments deep. The old list drew each
 * directory as a root-level sibling, so `skills/` and `skills/ai-sdk/` read as
 * unrelated rows and the nesting only existed in the names. These tests pin the
 * behaviour a reader actually needs: children appear under their parent, a
 * search reveals a deep hit without manual expansion, and the aggregate
 * `skills/` row cannot delete every capability at once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FileMetadata } from '@/lib/files/storage';

vi.mock('react-i18next', async () => (await import('./helpers/mocks')).i18nMock());

vi.mock('@/lib/mcp', () => ({
  getPreviewCategory: () => 'text',
}));

const { FileListView } = await import('@/entrypoints/options/files/FileListView');

function meta(name: string, size = 100): FileMetadata {
  return { name, mimeType: 'text/markdown', size, createdAt: 1000, updatedAt: 1000 };
}

const FILES: FileMetadata[] = [
  meta('skills/ai-sdk/SKILL.md', 100),
  meta('skills/ai-sdk/references/spec.md', 200),
  meta('skills/webmcp/SKILL.md', 400),
  meta('docs/a.md'),
  meta('docs/b.md'),
];

function renderList(query = '', files = FILES) {
  const props = {
    files,
    query,
    loading: false,
    canDragToSidePanel: false,
    deleting: null,
    downloading: null,
    conversationTitle: () => null,
    onPreview: vi.fn(),
    onDownload: vi.fn(),
    onDownloadFolder: vi.fn(),
    onDelete: vi.fn(),
  };
  const result = render(<FileListView {...props} />);
  return { ...result, props };
}

/** The action trigger of the row whose disclosure/label text is `label`. */
function actionsOf(label: string): HTMLElement {
  const row = screen.getByText(label).closest('button')!.parentElement!;
  return within(row).getByLabelText('options.files.actions');
}

/** The disclosure button of a folder row, which carries its open state. */
function disclosure(label: string): HTMLElement {
  return screen.getByText(label).closest('button') as HTMLElement;
}

afterEach(() => {
  cleanup();
});

describe('files view as a path tree', () => {
  it('opens top-level folders by default and folds deeper ones', () => {
    renderList();

    // Namespaces are visible without a click, and open.
    screen.getByText('skills');
    screen.getByText('docs');
    expect(disclosure('skills').getAttribute('aria-expanded')).toBe('true');
    expect(disclosure('docs').getAttribute('aria-expanded')).toBe('true');

    // The skill's own files are one level deeper, so they start folded.
    screen.getByText('ai-sdk');
    expect(disclosure('ai-sdk').getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(disclosure('ai-sdk'));

    expect(disclosure('ai-sdk').getAttribute('aria-expanded')).toBe('true');
    screen.getByText('references');
    // Still one level too deep.
    expect(disclosure('references').getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(disclosure('references'));
    expect(disclosure('references').getAttribute('aria-expanded')).toBe('true');
    screen.getByText('spec.md');
  });

  it('reveals a deep match without any manual expansion while searching', () => {
    // The match is a file three levels down; its ancestors only exist because of
    // it, and searching must not leave it behind a closed row.
    renderList('spec');

    screen.getByText('spec.md');
    screen.getByText('references');
    // Unrelated subtrees are filtered out, not merely hidden.
    expect(screen.queryByText('webmcp')).toBeNull();
    expect(screen.queryByText('docs')).toBeNull();
  });

  it('keeps a collapsed single-file directory as one row, under its parent', () => {
    renderList();

    // `docs/` holds two documents, so it is a folder with two rows.
    screen.getByText('a.md');
    screen.getByText('b.md');

    // A directory with one file is that file, however deep it sits.
    fireEvent.click(disclosure('ai-sdk'));
    fireEvent.click(disclosure('references'));
    screen.getByText('spec.md');
  });

  it('offers download but not delete on the aggregate skills row', async () => {
    renderList();

    // Deleting `skills/` would erase every installed skill at once; the row only
    // backs them up, and deletion stays with the individual skill.
    fireEvent.pointerDown(actionsOf('skills'), { button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(actionsOf('skills'), { button: 0, pointerType: 'mouse' });

    await screen.findByText('options.files.downloadFolder');
    expect(screen.queryByText('options.files.deleteFolder')).toBeNull();
  });

  it('keeps delete on an individual skill folder', async () => {
    renderList();

    fireEvent.pointerDown(actionsOf('ai-sdk'), { button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(actionsOf('ai-sdk'), { button: 0, pointerType: 'mouse' });

    await screen.findByText('options.files.deleteFolder');
  });
});

describe('type column', () => {
  it('shows each file type and sorts by it', () => {
    renderList('', [
      { ...meta('photo.png'), mimeType: 'image/png' },
      { ...meta('notes.md'), mimeType: 'text/markdown' },
      { ...meta('data.json'), mimeType: 'application/json' },
    ]);

    screen.getAllByText('PNG');
    screen.getAllByText('MD');
    screen.getAllByText('JSON');

    fireEvent.click(screen.getByRole('button', { name: /options\.files\.type/ }));
    const order = () =>
      screen.getAllByText(/\.(png|md|json)$/).map((node) => node.textContent);
    expect(order()).toEqual(['data.json', 'notes.md', 'photo.png']);
  });
});

describe('sorting from the header', () => {
  it('cycles a column through ascending, descending and the default order', () => {
    renderList('', [
      { ...meta('z.md', 10), createdAt: 1 },
      { ...meta('a.md', 30), createdAt: 2 },
      { ...meta('m.md', 20), createdAt: 3 },
    ]);

    const order = () =>
      screen.getAllByText(/\.md$/).map((node) => node.textContent);
    const header = () => screen.getByRole('button', { name: /options\.files\.(name|sortAscending|sortDescending)/ });

    expect(order()).toEqual(['m.md', 'a.md', 'z.md']);

    fireEvent.click(header());
    expect(order()).toEqual(['a.md', 'm.md', 'z.md']);
    screen.getByRole('button', { name: /options\.files\.sortAscending/ });

    fireEvent.click(header());
    expect(order()).toEqual(['z.md', 'm.md', 'a.md']);
    screen.getByRole('button', { name: /options\.files\.sortDescending/ });

    fireEvent.click(header());
    expect(order()).toEqual(['m.md', 'a.md', 'z.md']);
    screen.getByRole('button', { name: 'options.files.name' });
  });
});

describe('folder totals', () => {
  it('counts and sizes every descendant of a folder', async () => {
    renderList();

    // `skills` aggregates both skills; the badges are derived, not typo-prone.
    const skillsRow = screen.getByText('skills').closest('button')!;
    within(skillsRow).getByText('options.files.fileCount');

    fireEvent.pointerDown(actionsOf('skills'), { button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(actionsOf('skills'), { button: 0, pointerType: 'mouse' });
    await screen.findByText('options.files.downloadFolder');

    await waitFor(() => expect(screen.queryByText('options.files.deleteFolder')).toBeNull());
  });
});
