/**
 * End-to-end behaviour of the file editing tools, through the real tool
 * `execute` functions.
 *
 * `file-edit.test.ts` covers the matching engine in isolation. What matters here
 * is the property at the *storage boundary*: a failed edit must leave the stored
 * file byte-identical and must not report success. A batch that half-applied, or
 * an error that came back as `{ success: true }`, would corrupt a user's file
 * without either side noticing.
 *
 * `fileStorage` is stubbed with an in-memory map rather than driven through
 * `fake-indexeddb`, whose structured clone drops `Blob` identity (the same
 * caveat recorded in `checkpoint-storage.test.ts`) — `readFileAsText` cannot
 * survive the round-trip there, and IndexedDB is not what these tests are about.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const files = new Map<string, string>();

vi.mock('@/lib/files/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/files/storage')>();
  return {
    ...actual,
    fileStorage: {
      readFileAsText: async (name: string) => files.get(name) ?? null,
      exists: async (name: string) => files.has(name),
      deleteFile: async (name: string) => void files.delete(name),
      getMetadata: async (name: string) =>
        files.has(name)
          ? { name, mimeType: actual.inferMimeType(name), size: files.get(name)!.length, createdAt: 1, updatedAt: 1 }
          : undefined,
      writeFile: async (name: string, content: string) => {
        files.set(name, content);
        return {
          name,
          mimeType: actual.inferMimeType(name),
          size: content.length,
          createdAt: 1,
          updatedAt: 2,
        };
      },
    },
  };
});

const { FileMcpServer } = await import('@/lib/mcp/servers/file');
const server = new FileMcpServer();

function toolFn(name: string) {
  const tool = server.getAITools()[name] as {
    execute: (args: unknown, context?: unknown) => Promise<Record<string, unknown>>;
  };
  if (!tool) throw new Error(`No such tool: ${name}`);
  return (args: Record<string, unknown>) => tool.execute(args, {});
}

const fileRead = toolFn('file_read');
const fileEdit = toolFn('file_edit');

const lines = (...l: string[]) => l.join('\n');
const SOURCE = lines('header', 'import a', 'import b', '', 'function foo() {', '  return 1;', '}');
const stored = () => files.get('demo.ts');

beforeEach(() => {
  vi.stubGlobal('chrome', { runtime: { getURL: (p: string) => `chrome-extension://test${p}` } });
  files.clear();
  files.set('demo.ts', SOURCE);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('file_edit', () => {
  it('applies an anchored replacement', async () => {
    const result = await fileEdit({
      name: 'demo.ts',
      edits: [{ oldText: '  return 1;', newText: '  return 2;' }],
    });
    expect(result).toMatchObject({ success: true, editsApplied: 1 });
    expect(stored()).toBe(SOURCE.replace('return 1;', 'return 2;'));
  });

  it('applies several edits in one call', async () => {
    const result = await fileEdit({
      name: 'demo.ts',
      edits: [
        { oldText: 'import a', newText: 'import alpha' },
        { oldText: '  return 1;', newText: '  return 2;' },
      ],
    });
    expect(result).toMatchObject({ success: true, editsApplied: 2 });
    expect(stored()).toContain('import alpha');
    expect(stored()).toContain('return 2;');
  });

  it('leaves the file untouched when any edit in the batch fails', async () => {
    const result = await fileEdit({
      name: 'demo.ts',
      edits: [
        { oldText: 'import a', newText: 'import alpha' },
        { oldText: 'THIS TEXT IS NOT IN THE FILE', newText: 'x' },
      ],
    });
    expect(result.success).toBeUndefined();
    expect(result.error).toMatch(/edit\[1\]/);
    // The first edit must not have been persisted.
    expect(stored()).toBe(SOURCE);
  });

  it('refuses an ambiguous anchor rather than editing an arbitrary occurrence', async () => {
    files.set('demo.ts', lines('dup', 'mid', 'dup'));
    const result = await fileEdit({ name: 'demo.ts', edits: [{ oldText: 'dup', newText: 'X' }] });
    expect(result.error).toMatch(/ambiguous/i);
    expect(stored()).toBe(lines('dup', 'mid', 'dup'));
  });

  it('reports a missing file instead of creating one', async () => {
    const result = await fileEdit({ name: 'nope.ts', edits: [{ oldText: 'a', newText: 'b' }] });
    expect(result.error).toMatch(/not found/i);
    expect(files.has('nope.ts')).toBe(false);
  });

  it('deletes matched text when newText is empty', async () => {
    const result = await fileEdit({
      name: 'demo.ts',
      edits: [{ oldText: lines('import b', ''), newText: '' }],
    });
    expect(result).toMatchObject({ success: true });
    expect(stored()).not.toContain('import b');
  });

  it('notes when a match required whitespace normalization', async () => {
    files.set('demo.ts', lines('class A {', '    run() {', '        go();', '    }', '}'));
    const result = await fileEdit({
      name: 'demo.ts',
      // Anchor copied with the shared indent stripped, as models routinely do.
      edits: [
        { oldText: lines('run() {', '    go();', '}'), newText: lines('run() {', '    stop();', '}') },
      ],
    });
    expect(result).toMatchObject({ success: true });
    expect(result.note).toMatch(/normaliz/i);
    expect(stored()).toBe(lines('class A {', '    run() {', '        stop();', '    }', '}'));
  });

  it('returns a preview URL for a previewable file', async () => {
    const result = await fileEdit({
      name: 'demo.ts',
      edits: [{ oldText: '  return 1;', newText: '  return 2;' }],
    });
    expect(result.previewUrl).toBe('chrome-extension://test/preview.html?file=demo.ts');
  });
});

describe('file_read', () => {
  it('reports truncation so the model can page instead of assuming it read everything', async () => {
    files.set('demo.ts', 'x'.repeat(100));
    const result = await fileRead({ name: 'demo.ts', maxChars: 40 });
    expect(result.content).toBe('x'.repeat(40));
    expect(result.limit).toMatchObject({ totalChars: 100, returnedChars: 40, truncated: true });
  });

  it('pages with offset', async () => {
    files.set('demo.ts', 'abcdefghij');
    const result = await fileRead({ name: 'demo.ts', offset: 5 });
    expect(result.content).toBe('fghij');
    expect(result.limit).toMatchObject({ truncated: false });
  });

  it('reports a missing file', async () => {
    expect((await fileRead({ name: 'nope.ts' })).error).toMatch(/not found/i);
  });
});
