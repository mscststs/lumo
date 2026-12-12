// @vitest-environment jsdom
/**
 * A file arriving from the operating system: dragged in, or picked from the
 * composer's attach button.
 *
 * Both triggers, because they must not disagree: the panel routes them through
 * one function so the answer never depends on how the file got here — stored
 * under the conversation's tag, an image also attached inline, every other type
 * referenced by a chip.
 *
 * What the two surfaces must agree on is asserted here rather than in
 * `file-import.test.ts`, because the interesting part is the wiring: which
 * arrival stores, which conversation it is tagged with, and what the input ends
 * up holding. The type rules themselves are unit-tested separately.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { WindowIdContext } from '@/lib/platform/window-id';
import type { FileMetadata } from '@/lib/files/storage';
import { LUMO_FILE_REF_MIME } from '@/lib/shared/constants';
import { solidColorPng } from './helpers/png';

interface Write {
  name: string;
  conversationId?: string;
  mimeType?: string;
}

/** Every `writeFile` this test's components performed, in order. */
let writes: Write[] = [];

/** What those writes stored, so reads resolve the way they do in the app. */
const stored = new Map<string, Blob>();

/** Whether the selected model claims vision support. */
let isVision = true;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.count == null ? key : `${key}:${opts.count}`,
  }),
}));

/**
 * The real extension map and preview categories, a recording `fileStorage`.
 * Substituting a simplified classifier here would test the test.
 */
vi.mock('@/lib/files/storage', async () => {
  const actual = await vi.importActual<typeof import('@/lib/files/storage')>(
    '@/lib/files/storage',
  );
  return {
    inferMimeType: actual.inferMimeType,
    getPreviewCategory: actual.getPreviewCategory,
    ATTACHMENT_FILE_PREFIX: actual.ATTACHMENT_FILE_PREFIX,
    fileStorage: {
      listFiles: async (): Promise<FileMetadata[]> => [],
      getFilesByConversation: async (): Promise<FileMetadata[]> => [],
      // The store keeps what was written, so a reference can be resolved back:
      // that round trip is what an attachment *is* now, and a mock that always
      // returned `null` would assert the thumbnail never appears.
      readFileAsBlob: async (name: string) => stored.get(actual.normalizeFilePath(name) ?? name) ?? null,
      deleteFile: async () => true,
      exists: async () => false,
      writeFile: async (name: string, content: Blob, options?: Omit<Write, 'name'>) => {
        writes.push({ name, ...options });
        stored.set(name, content);
        return { name };
      },
    },
  };
});

vi.mock('@/lib/conversation/store', () => ({
  listConversationMeta: async () => [],
}));

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getProviders: async () => [
      {
        id: 'p1',
        name: 'P',
        apiKey: 'k',
        baseUrl: 'https://x',
        models: [{ id: 'm1', modelId: 'm1', displayName: 'M1', get isVision() { return isVision; } }],
      },
    ],
    getUISettings: async () => ({ language: 'en', theme: 'light', maxSplitPanels: 1, sendKey: 'enter' }),
    getCommandSettings: async () => ({ enabled: true, userCommands: [], disabledBuiltins: [] }),
    getMentionSettings: async () => ({ enabled: true, tabsEnabled: true, filesEnabled: true }),
    getOcrSettings: async () => ({ enabled: false, providerId: '', modelId: '', prompt: '' }),
  },
}));

/** The conversation the panel is currently on; `null` is "no chat open". */
let currentConversation: { id: string; title: string; messages: [] } | null = null;

vi.mock('@/store/useChatStream', async () =>
  (await import('./helpers/chat-panel')).chatStreamHookMock(() => ({ currentConversation })),
);

vi.mock('@/components/chat/ChatHeader', () => ({ ChatHeader: () => null }));
vi.mock('@/components/chat/ChatMessageList', () => ({ ChatMessageList: () => null }));
vi.mock('@/components/chat/ConversationHistory', () => ({ ConversationHistory: () => null }));

const { FilesPage } = await import('@/entrypoints/options/files/FilesPage');
const { ChatPanel } = await import('@/components/chat/ChatPanel');

/**
 * A `DataTransfer` stand-in: jsdom has no usable implementation.
 *
 * `types` includes `'Files'` whenever files are present, as the real one does —
 * that is the flag both drop targets use to tell an OS drag from an internal one.
 */
function fakeDataTransfer(files: File[] = [], data: Record<string, string> = {}) {
  return {
    effectAllowed: 'none',
    dropEffect: 'none',
    files: files as unknown as FileList,
    types: [...Object.keys(data), ...(files.length > 0 ? ['Files'] : [])],
    setData: (type: string, value: string) => {
      data[type] = value;
    },
    getData: (type: string) => data[type] ?? '',
  };
}

function droppedFile(name: string, type: string, content: string | Uint8Array = 'x'): File {
  return new File([content as unknown as BlobPart], name, { type });
}

/**
 * A drop of a *real* PNG.
 *
 * The composer now re-checks image bytes before accepting them (a `.png` whose
 * content is not an image is what a provider rejects), so a fixture containing
 * the letter `x` would exercise the rejection path instead of the accepted one.
 */
function droppedPng(name = 'shot.png'): File {
  const dataUrl = solidColorPng(2, 2, [255, 0, 0], [0, 0, 255]);
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  return droppedFile(name, 'image/png', bytes);
}

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 60));
  });
}

function renderPanel() {
  return render(
    // A panel only exists inside a side panel document, which is where its
    // window id — and therefore its composer draft — comes from.
    <WindowIdContext.Provider value={1}>
      <ChatPanel
        slot={0}
        showSettings
        showSplitButton={false}
        showClose={false}
        occupiedSessionIds={[]}
      />
    </WindowIdContext.Provider>,
  );
}

beforeEach(() => {
  writes = [];
  stored.clear();
  isVision = true;
  currentConversation = { id: 'c1', title: 'T', messages: [] };
  vi.stubGlobal('chrome', {
    runtime: {
      getURL: (p: string) => `chrome-extension://test${p}`,
      openOptionsPage: vi.fn(),
      getContexts: async () => [{ contextType: 'SIDE_PANEL' }],
      sendMessage: vi.fn(),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn(), hasListener: () => false },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      // Window-scoped panel state (conversation pointer, model choice) reads
      // here once the panel knows its window id.
      session: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabs: { query: async () => [], create: async () => {}, update: async () => {} },
    windows: { update: async () => {} },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('side panel receiving files from the OS', () => {
  it('stores a text file against the open conversation and references it', async () => {
    renderPanel();
    await settle();

    const dataTransfer = fakeDataTransfer([droppedFile('notes.md', 'text/markdown')]);
    await act(async () => {
      fireEvent.drop(screen.getByRole('combobox'), { dataTransfer });
    });
    await settle();

    // Tagged with the conversation, which is what puts it in the conversation
    // file list rather than only in the global table.
    expect(writes).toEqual([
      { name: 'notes.md', mimeType: 'text/markdown', conversationId: 'c1' },
    ]);

    // Arrives as a file reference chip — the same shape as a row dragged in from
    // the options page — not as a text attachment holding the raw wrapper.
    screen.getByText('notes.md');
    screen.getByText('sidebar.files.file');
    expect(screen.queryByText('[filename: notes.md]')).toBeNull();
  });

  it('still stores the file when no chat is open, just unattributed', async () => {
    currentConversation = null;
    renderPanel();
    await settle();

    await act(async () => {
      fireEvent.drop(screen.getByRole('combobox'), {
        dataTransfer: fakeDataTransfer([droppedFile('notes.md', 'text/markdown')]),
      });
    });
    await settle();

    // No conversation to attribute it to, so the source column reads
    // "Manual / Unknown" — better than inventing a conversation for a drop.
    expect(writes).toEqual([{ name: 'notes.md', mimeType: 'text/markdown', conversationId: undefined }]);
  });

  it('writes an image once, under a path the model can read', async () => {
    renderPanel();
    await settle();

    await act(async () => {
      fireEvent.drop(screen.getByRole('combobox'), {
        dataTransfer: fakeDataTransfer([droppedPng()]),
      });
    });
    await settle();

    // One copy, in the shared library, at a path both the shell and `file_read`
    // resolve — not a second set of bytes inside the transcript.
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ mimeType: 'image/png', conversationId: 'c1' });
    expect(writes[0]!.name).toMatch(/^tmp\/attach-.+\.png$/);

    // The composer shows the file it wrote: the thumbnail is *resolved from the
    // reference*, which is the round trip an attachment has to make.
    await waitFor(() => expect(document.querySelector('img')?.getAttribute('src')).toMatch(/^blob:/));
    // One file, one row in the composer: the thumbnail is its representation.
    expect(screen.queryByText('sidebar.files.file')).toBeNull();
  });

  it('attaches an image even when the model cannot see it', async () => {
    isVision = false;
    renderPanel();
    await settle();

    await act(async () => {
      fireEvent.drop(screen.getByRole('combobox'), {
        dataTransfer: fakeDataTransfer([droppedPng()]),
      });
    });
    await settle();

    // An upload is not where capability is judged: the prompt projection
    // replaces the image with a placeholder for a text-only model, and refusing
    // at the drop would have thrown the user's file away instead.
    expect(writes).toHaveLength(1);
    expect(writes[0]!.name).toMatch(/^tmp\/attach-/);
    await waitFor(() => expect(document.querySelector('img')).toBeTruthy());
  });

  it('stores a binary and references it instead of refusing it', async () => {
    renderPanel();
    await settle();

    await act(async () => {
      fireEvent.drop(screen.getByRole('combobox'), {
        dataTransfer: fakeDataTransfer([
          droppedFile('bundle.zip', 'application/zip'),
          droppedFile('paper.pdf', 'application/pdf'),
        ]),
      });
    });
    await settle();

    expect(writes).toEqual([
      { name: 'bundle.zip', mimeType: 'application/zip', conversationId: 'c1' },
      { name: 'paper.pdf', mimeType: 'application/pdf', conversationId: 'c1' },
    ]);
    screen.getByText('bundle.zip');
    screen.getByText('paper.pdf');
  });

  it('splits a mixed drop: image inline, text referenced', async () => {
    renderPanel();
    await settle();

    await act(async () => {
      fireEvent.drop(screen.getByRole('combobox'), {
        dataTransfer: fakeDataTransfer([
          droppedPng(),
          droppedFile('notes.md', 'text/markdown'),
        ]),
      });
    });
    await settle();

    // The image becomes a library file and the text file is imported: one write
    // each, and the two are independent (the image's path is timestamped, so it
    // can never collide with an imported name).
    expect(writes.filter((w) => w.name === 'notes.md')).toHaveLength(1);
    expect(writes.filter((w) => w.name.startsWith('tmp/attach-'))).toHaveLength(1);
    await waitFor(() => expect(document.querySelector('img')).toBeTruthy());
    screen.getByText('notes.md');
    expect(screen.queryByText(/tmp\/attach-/)).toBeNull();
  });

  it('does not fall back to text classification for an OS drop', async () => {
    renderPanel();
    await settle();

    // A refused drop must not leave a stray text attachment behind: Chrome puts
    // the file's URL in text/plain for some sources, which would otherwise be
    // attached as if the user had dragged a snippet of page text.
    await act(async () => {
      fireEvent.drop(screen.getByRole('combobox'), {
        dataTransfer: fakeDataTransfer([droppedFile('bundle.zip', 'application/zip')], {
          'text/plain': 'file:///home/user/bundle.zip',
        }),
      });
    });
    await settle();

    expect(screen.queryByText('file:///home/user/bundle.zip')).toBeNull();
  });
});

describe('side panel receiving files from the composer', () => {
  /** The hidden picker the attach button clicks. */
  function picker(container: HTMLElement): HTMLInputElement {
    return container.querySelector<HTMLInputElement>('input[type="file"]')!;
  }

  it('imports what the dialog returned, exactly as a drop would', async () => {
    const { container } = renderPanel();
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'sidebar.attachFiles' }));

    await act(async () => {
      fireEvent.change(picker(container), {
        target: { files: [droppedFile('notes.md', 'text/markdown')] },
      });
    });
    await settle();

    expect(writes).toEqual([
      { name: 'notes.md', mimeType: 'text/markdown', conversationId: 'c1' },
    ]);
    screen.getByText('notes.md');
  });

  it('offers every type, because the reader decides what it can use', async () => {
    const { container } = renderPanel();
    await settle();

    const input = picker(container);
    // The dialog is not narrowed: an upload-time type filter is the judgement
    // this composer deliberately leaves to `file_read` and the prompt.
    expect(input.accept).toBe('');
    expect(input.multiple).toBe(true);
  });

});

describe('options file manager receiving files from the OS', () => {
  it('stores a dropped text file with no conversation attached', async () => {
    const { container } = render(<FilesPage />);
    await settle();

    const surface = container.firstElementChild!;
    await act(async () => {
      fireEvent.drop(surface, {
        dataTransfer: fakeDataTransfer([droppedFile('manual.txt', 'text/plain')]),
      });
    });
    await settle();

    expect(writes).toEqual([
      { name: 'manual.txt', mimeType: 'text/plain', conversationId: undefined },
    ]);
  });

  it('ignores a drag that carries no OS files', async () => {
    const { container } = render(<FilesPage />);
    await settle();

    const surface = container.firstElementChild!;

    // This page is its own drag source — dragging a row across the table must not
    // register as something droppable.
    const rowDrag = fakeDataTransfer([], { [LUMO_FILE_REF_MIME]: 'notes/report.md' });
    await act(async () => {
      fireEvent.dragOver(surface, { dataTransfer: rowDrag });
      fireEvent.drop(surface, { dataTransfer: rowDrag });
    });
    await settle();

    expect(writes).toEqual([]);
  });
});
