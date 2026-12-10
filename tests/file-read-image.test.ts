/**
 * `file_read` returns decodable images as image content, and everything else —
 * including SVG, which is text — as text.
 *
 * The distinction matters twice: SVG source is what a model can actually read,
 * and an `image/svg+xml` content part is rejected by the provider APIs.
 *
 * The other half of the contract is the byte check. A `.png` whose content is a
 * tool error message used to be returned as `image/png`, reach the provider as
 * an image payload, and come back as `400102: The image or video format is not
 * supported`. Both the store (which now records the real type) and `file_read`
 * (which re-checks the header) enforce that a path only stays an image path when
 * its bytes decode as one.
 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { FileMcpServer } from '@/lib/mcp/servers/file';
import { normalizeToCallToolResult } from '@/lib/mcp/registry';
import { fileStorage } from '@/lib/files/storage';
import { bytesFromBase64 } from '@/lib/shared/encoding';

/** 1x1 PNG, valid enough for every image decoder. */
const PNG_BYTES = bytesFromBase64(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
);
const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

afterEach(async () => {
  await fileStorage.clearFiles();
});

function fileRead() {
  const tool = new FileMcpServer().getAITools().file_read as unknown as {
    execute: (input: { name: string }) => Promise<unknown>;
  };
  return {
    // The registry is what turns a tool's raw return into the CallToolResult
    // the model and the shell both consume.
    execute: async (input: { name: string }) =>
      normalizeToCallToolResult(await tool.execute(input)),
  };
}

/**
 * Write a metadata/content pair straight into IndexedDB.
 *
 * This is the only way to reproduce a row from before the store reconciled MIME
 * types: `fileStorage.writeFile` now corrects the recorded type, and the read
 * side still has to survive the rows it cannot correct.
 */
async function seedLegacyRow(name: string, bytes: Uint8Array, mimeType: string): Promise<void> {
  // Ensure the database and its stores exist before opening it unversioned.
  await fileStorage.listFiles();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('lumo-files');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const now = Date.now();
  const metadata = { name, mimeType, size: bytes.length, createdAt: now, updatedAt: now };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['files', 'meta'], 'readwrite');
    tx.objectStore('files').put({ name, content: new Blob([bytes as unknown as BlobPart], { type: mimeType }), metadata });
    tx.objectStore('meta').put(metadata);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

describe('file_read image handling', () => {
  it('returns a PNG as an image content part', async () => {
    await fileStorage.writeFile('shot.png', new Blob([PNG_BYTES as unknown as BlobPart], { type: 'image/png' }), {
      mimeType: 'image/png',
    });

    const result = await fileRead().execute({ name: 'shot.png' });
    expect(result.isError).toBe(false);
    // A caption first: it is what survives when the model cannot read the image.
    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toMatchObject({ type: 'text' });
    expect((result.content[0] as unknown as { text: string }).text).toContain('shot.png');
    expect(result.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
  });

  it('reports the real format when a JPEG is stored under a .png name', async () => {
    // `--output` and `cp` both let a caller name a file; the bytes are what the
    // provider decodes, so the part must carry the sniffed type.
    await fileStorage.writeFile('shot.png', new Blob([JPEG_BYTES as unknown as BlobPart], { type: 'image/png' }), {
      mimeType: 'image/png',
    });

    const result = await fileRead().execute({ name: 'shot.png' });
    expect(result.content[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
  });

  it('returns a tool error written under a .png name as text, with the mismatch recorded', async () => {
    // The incident shape: `page_screenshot --output shot.png` failed, and the
    // error body was written to the image path.
    const body = 'Screenshot captured (png, viewport)';
    await fileStorage.writeFile('shot.png', body);

    // The store records the truth, so the mismatch cannot outlive the write.
    expect((await fileStorage.getMetadata('shot.png'))?.mimeType).toBe('text/plain');

    const result = await fileRead().execute({ name: 'shot.png' });
    expect(result.isError).toBe(false);
    expect(result.content[0]).toMatchObject({ type: 'text' });
    expect(result.content[0]!.text).toContain(body);
    expect(JSON.parse(String(result.content[0]!.text))).toMatchObject({
      mimeType: 'text/plain',
      content: body,
    });
  });

  it('refuses binary content recorded as an image', async () => {
    // A legacy row: the record claims PNG, the bytes are binary garbage (not
    // text, not an image). The read side cannot correct the row, so it must
    // refuse it instead of sending it as an image.
    await seedLegacyRow('broken.png', new Uint8Array([0x89, 0x50, 0x4e, 0x00, 0x01, 0x02]), 'image/png');

    const result = await fileRead().execute({ name: 'broken.png' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('not a decodable image');
  });

  it('returns legacy text stored under an image type as text, not as an image', async () => {
    // The incident itself: the error body was written to `.png` before the store
    // reconciled types, and `file_read` sent it to the provider anyway.
    const body = 'Screenshot captured (png, viewport)';
    await seedLegacyRow('legacy.png', new TextEncoder().encode(body), 'image/png');

    const result = await fileRead().execute({ name: 'legacy.png' });
    expect(result.isError).toBe(false);
    expect(result.content[0]).toMatchObject({ type: 'text' });
    expect(JSON.parse(String(result.content[0]!.text))).toMatchObject({
      mimeType: 'text/plain',
      content: body,
    });
    expect(String(result.content[0]!.text)).toContain('Recorded as image/png');
  });

  it('returns SVG source as text rather than an image block', async () => {
    const source = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
    await fileStorage.writeFile('icon.svg', source);

    const result = await fileRead().execute({ name: 'icon.svg' });
    expect(result.isError).toBe(false);
    expect(result.content[0]).toMatchObject({ type: 'text' });
    expect(result.content[0]!.text).toContain('<svg');
  });

  it('keeps the paging shape for text files', async () => {
    await fileStorage.writeFile('notes.txt', 'hello');

    const result = await fileRead().execute({ name: 'notes.txt' });
    expect(result.isError).toBe(false);
    expect(result.content[0]).toMatchObject({ type: 'text' });
    expect(JSON.parse(String(result.content[0]!.text))).toMatchObject({ content: 'hello' });
  });

  it('reports a missing file as an error', async () => {
    const result = await fileRead().execute({ name: 'missing.txt' });
    expect(result.isError).toBe(true);
  });
});
