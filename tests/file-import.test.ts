/**
 * What a file handed to the composer or the file manager becomes.
 *
 * Nothing is refused any more: a stored file is what `file_read`, the preview tab
 * and a programmatic caller reach, and whether the model can *use* it is a
 * read-time question. What is asserted here is the part that fails invisibly:
 *
 * - Chrome reports `.ts` as `video/mp2t` and `.vue` as an empty string, so a
 *   classifier that trusted `File.type` would describe ordinary source files as
 *   video.
 * - `fileStorage.writeFile` is a keyed `put`, so an import that reused a name
 *   would silently replace an agent-generated file of the same name.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Written {
  blob: Blob;
  options?: { conversationId?: string; mimeType?: string };
}

const stored = new Map<string, Written>();

/**
 * Only `exists` and `writeFile` are stubbed, and the two pure helpers come
 * through unchanged: the extension map and the preview categories under test are
 * the real ones, so this test fails if either of them stops covering a case.
 */
vi.mock('@/lib/files/storage', async () => {
  const actual = await vi.importActual<typeof import('@/lib/files/storage')>(
    '@/lib/files/storage',
  );
  return {
    inferMimeType: actual.inferMimeType,
    getPreviewCategory: actual.getPreviewCategory,
    fileStorage: {
      exists: async (name: string) => stored.has(name),
      writeFile: async (name: string, content: Blob, options?: Written['options']) => {
        stored.set(name, { blob: content, options });
        return { name };
      },
    },
  };
});

const { importFiles, isDroppedImage, resolveDroppedMimeType, uniqueFileName } =
  await import('@/lib/conversation/file-import');

/** A dropped file, with the MIME type the browser would have reported. */
function droppedFile(name: string, browserType: string, content = 'x'): File {
  return new File([content], name, { type: browserType });
}

beforeEach(() => {
  stored.clear();
});

describe('resolveDroppedMimeType', () => {
  it('prefers the extension map over the browser, which mistypes source files', () => {
    // The two cases that make `File.type` unusable as the primary source.
    expect(resolveDroppedMimeType(droppedFile('a.ts', 'video/mp2t'))).toBe('text/typescript');
    expect(resolveDroppedMimeType(droppedFile('App.vue', ''))).toBe('text/x-vue');
  });

  it('falls back to the browser for extensions the map does not know', () => {
    expect(resolveDroppedMimeType(droppedFile('server.log', 'text/plain'))).toBe('text/plain');
  });

  it('reports an unknown extension with no browser type as binary', () => {
    expect(resolveDroppedMimeType(droppedFile('data.bin', ''))).toBe('application/octet-stream');
  });
});

describe('isDroppedImage', () => {
  it('is true for an image, by extension or by the browser’s own type', () => {
    expect(isDroppedImage(droppedFile('shot.png', 'image/png', ''))).toBe(true);
    // The extension map has never heard of HEIC; the browser's type is the only
    // signal, and it is what makes the file an inline attachment.
    expect(isDroppedImage(droppedFile('IMG_1.heic', 'image/heic', ''))).toBe(true);
  });

  it('is false for text, code and every other binary', () => {
    expect(isDroppedImage(droppedFile('notes.md', 'text/markdown'))).toBe(false);
    expect(isDroppedImage(droppedFile('a.ts', 'video/mp2t'))).toBe(false);
    expect(isDroppedImage(droppedFile('paper.pdf', 'application/pdf'))).toBe(false);
    expect(isDroppedImage(droppedFile('setup.exe', ''))).toBe(false);
  });
});

describe('uniqueFileName', () => {
  it('leaves a free name alone', async () => {
    expect(await uniqueFileName('report.md')).toBe('report.md');
  });

  it('keeps the folder prefix and the extension when stepping aside', async () => {
    stored.set('notes/report.md', { blob: new Blob() });
    expect(await uniqueFileName('notes/report.md')).toBe('notes/report (1).md');
  });

  it('keeps counting past the first taken suffix', async () => {
    stored.set('report.md', { blob: new Blob() });
    stored.set('report (1).md', { blob: new Blob() });
    expect(await uniqueFileName('report.md')).toBe('report (2).md');
  });

  it('treats a leading dot as the name, not an extension', async () => {
    stored.set('.gitignore', { blob: new Blob() });
    expect(await uniqueFileName('.gitignore')).toBe('.gitignore (1)');
  });
});

describe('importFiles', () => {
  it('stores text files and reports the names it wrote', async () => {
    const written = await importFiles([droppedFile('notes.md', 'text/markdown', 'hello')], {
      conversationId: 'c1',
    });

    expect(written).toEqual(['notes.md']);
    expect(stored.get('notes.md')?.options).toEqual({
      mimeType: 'text/markdown',
      conversationId: 'c1',
    });
  });

  it('omits the conversation when there is none, so the row reads as manual', async () => {
    await importFiles([droppedFile('notes.md', 'text/markdown')]);
    expect(stored.get('notes.md')?.options?.conversationId).toBeUndefined();
  });

  it('stores binaries and images too, under their own types', async () => {
    const written = await importFiles([
      droppedFile('paper.pdf', 'application/pdf'),
      droppedFile('bundle.zip', 'application/zip'),
      droppedFile('shot.png', 'image/png'),
    ]);

    // A refusal here used to be the behaviour: the file vanished, and the model
    // never got the chance to be the one that decides it cannot use it.
    expect(written).toEqual(['paper.pdf', 'bundle.zip', 'shot.png']);
    expect(stored.get('paper.pdf')?.options?.mimeType).toBe('application/pdf');
    expect(stored.get('bundle.zip')?.options?.mimeType).toBe('application/zip');
    expect(stored.get('shot.png')?.options?.mimeType).toBe('image/png');
  });

  it('never overwrites an existing file', async () => {
    stored.set('report.md', { blob: new Blob(['generated']) });

    const written = await importFiles([droppedFile('report.md', 'text/markdown', 'dropped')]);

    expect(written).toEqual(['report (1).md']);
    expect(await stored.get('report.md')!.blob.text()).toBe('generated');
    expect(await stored.get('report (1).md')!.blob.text()).toBe('dropped');
  });

  it('renames within a single drop, not just against storage', async () => {
    // Two files of the same name in one drop: the second must not land on the
    // free name the first was already given.
    const written = await importFiles([
      droppedFile('notes.md', 'text/markdown', 'first'),
      droppedFile('notes.md', 'text/markdown', 'second'),
    ]);

    expect(written).toEqual(['notes.md', 'notes (1).md']);
  });

  it('stores the blob under the resolved type, not the browser mistype', async () => {
    await importFiles([droppedFile('main.ts', 'video/mp2t')]);
    expect(stored.get('main.ts')?.blob.type).toBe('text/typescript');
  });
});
