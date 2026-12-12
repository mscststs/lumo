/**
 * @vitest-environment jsdom
 *
 * What a user attachment is, on both ends of its life.
 *
 * An attached image is one file in the shared library: the transcript keeps a
 * `lumo-file:` path, the projection reads the bytes back at request time, and the
 * prompt always names the path — so the model can `file_read` it again, and so an
 * image it is not shown (no vision, over budget, file gone) is still addressable.
 *
 * Two contracts are asserted, in the two places they can silently break:
 *
 * 1. the projection's outcome for an attachment — bytes plus path, path without
 *    bytes, and no path at all for a tool screenshot;
 * 2. the store's reference dispatch — a file reference resolves through the file
 *    library, and a deleted file degrades to nothing rather than throwing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelMessage } from 'ai';
import { solidColorPng } from './helpers/png';

/** The bytes a reader hands back; content is irrelevant, presence is not. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const files = new Map<string, Blob>();

/** The same image as real bytes, for the side that reads a `Blob` back. */
function pngBlob(): Blob {
  const dataUrl = solidColorPng(2, 2, [255, 0, 0], [0, 0, 255]);
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  return new Blob([bytes], { type: 'image/png' });
}

/**
 * A file library that only reads: the attachment's bytes are on the other side of
 * `readFileAsBlob`, which is exactly the boundary the store has to cross.
 */
vi.mock('@/lib/files/storage', async () => {
  const actual = await vi.importActual<typeof import('@/lib/files/storage')>(
    '@/lib/files/storage',
  );
  return {
    ...actual,
    fileStorage: {
      readFileAsBlob: async (name: string) =>
        files.get(actual.normalizeFilePath(name) ?? name) ?? null,
    },
  };
});

const { projectPromptImages } = await import('@/lib/ai/prompt-images');
const { readStoredImage } = await import('@/lib/conversation/store');
const { buildUserMessage } = await import('@/lib/conversation/user-message');

/** A stored user message whose image part is the reference `convertToModelMessages` produces. */
function attachmentMessage(url: string): ModelMessage[] {
  return [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'what is wrong with this layout?' },
        { type: 'file', mediaType: 'image/png', data: { type: 'url', url: new URL(url) } },
      ],
    },
  ] as ModelMessage[];
}

/** A tool result carrying a screenshot reference, the shape the registry produces. */
function screenshotMessage(url: string): ModelMessage[] {
  return [
    {
      role: 'user',
      content: [{ type: 'text', text: 'take a screenshot' }],
    },
    {
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'shot', input: {} }],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'shot',
          output: {
            type: 'content',
            value: [
              { type: 'file', mediaType: 'image/png', data: { type: 'url', url: new URL(url) } },
            ],
          },
        },
      ],
    },
  ] as ModelMessage[];
}

/** Every text part in the prompt, joined — what the model can read as words. */
function textOf(messages: readonly ModelMessage[]): string {
  const texts: string[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'text') texts.push(part.text);
      if (part.type === 'tool-result' && part.output.type === 'content') {
        for (const entry of part.output.value) {
          if (entry.type === 'text') texts.push(entry.text);
        }
      }
    }
  }
  return texts.join('\n');
}

const REF = 'lumo-file:/tmp/attach-1758000000000-1.png';

beforeEach(() => {
  files.clear();
});

describe('projecting a user attachment', () => {
  it('sends the bytes and names the path they came from', async () => {
    const projected = await projectPromptImages({
      messages: attachmentMessage(REF),
      capability: { vision: true, ocr: false },
      placement: 'tool-result',
      source: { read: async () => ({ data: PNG, mimeType: 'image/png' }) },
    });

    expect(JSON.stringify(projected)).toContain(PNG);
    // The model can now re-open it — `file_read /tmp/attach-…png` is a call it
    // can make, not something the transcript merely displayed.
    expect(textOf(projected)).toContain('[image: /tmp/attach-1758000000000-1.png]');
    expect(JSON.stringify(projected)).not.toContain('lumo-file:');
  });

  it('keeps the path and drops the bytes for a model that cannot see', async () => {
    const projected = await projectPromptImages({
      messages: attachmentMessage(REF),
      capability: { vision: false, ocr: false },
      placement: 'tool-result',
      source: { read: async () => ({ data: PNG, mimeType: 'image/png' }) },
    });

    expect(JSON.stringify(projected)).not.toContain(PNG);
    expect(textOf(projected)).toContain('does not support vision');
    expect(textOf(projected)).toContain('[image: /tmp/attach-1758000000000-1.png]');
  });

  it('still names the path when the file behind it is gone', async () => {
    const projected = await projectPromptImages({
      messages: attachmentMessage(REF),
      capability: { vision: true, ocr: false },
      placement: 'tool-result',
      source: { read: async () => null },
    });

    expect(JSON.stringify(projected)).not.toContain(PNG);
    expect(textOf(projected)).toContain('its bytes are not available');
    expect(textOf(projected)).toContain('[image: /tmp/attach-1758000000000-1.png]');
  });

  it('adds no path for a tool screenshot, whose path was the call argument', async () => {
    const projected = await projectPromptImages({
      messages: screenshotMessage('lumo-blob:conv:msg:c1:0'),
      capability: { vision: true, ocr: false },
      placement: 'tool-result',
      source: { read: async () => ({ data: PNG, mimeType: 'image/png' }) },
    });

    expect(JSON.stringify(projected)).toContain(PNG);
    expect(textOf(projected)).not.toContain('[image: ');
  });
});

describe('a sent message', () => {
  it('carries the path, not a second copy of the bytes', () => {
    const message = buildUserMessage({
      id: 'm1',
      text: 'what is wrong with this layout?',
      images: [REF],
      textAttachments: [],
      timestamp: 1,
    });

    const file = message.parts?.find((part) => part.type === 'file');
    expect(file).toMatchObject({ mediaType: 'image/png', url: REF });
    // The invariant: the record holds the reference. A data URL here is exactly
    // the duplicate copy this layout exists to avoid.
    expect(JSON.stringify(message)).not.toContain('base64');
  });
});

describe('reading an image reference', () => {
  it('resolves a file reference through the library', async () => {
    files.set('tmp/attach-1758000000000-1.png', pngBlob());

    const payload = await readStoredImage(REF);

    expect(payload?.mimeType).toBe('image/png');
  });

  it('answers null for a file that was deleted, so the turn degrades to text', async () => {
    await expect(readStoredImage(REF)).resolves.toBeNull();
  });
});
