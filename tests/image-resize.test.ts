import { describe, it, expect, afterEach, vi } from 'vitest';
import { base64FromBytes } from '@/lib/shared/encoding';
import { resizeImage, type ImageResizeLimits } from '@/lib/ai/image-resize';

/**
 * The resize path exists because providers enforce a byte limit, not a pixel
 * limit: an image over it fails the whole request. These tests pin the two
 * properties that make it safe to call from the projection — it never decodes an
 * image that already fits, and it degrades to `null` (rather than throwing) when
 * the runtime cannot process images.
 */

const RED_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** A base64 payload of `bytes` decoded size. */
function bytesPayload(bytes: number): string {
  return base64FromBytes(new Uint8Array(bytes));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resizeImage guards', () => {
  it('never decodes an image that already fits', async () => {
    const createImageBitmap = vi.fn();
    vi.stubGlobal('createImageBitmap', createImageBitmap);
    vi.stubGlobal('OffscreenCanvas', class {});

    const image = { data: RED_PNG, mimeType: 'image/png' };
    const limits: ImageResizeLimits = { maxBytes: 1024 * 1024, maxEdge: 2000 };
    await expect(resizeImage(image, limits)).resolves.toBeNull();
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it('answers null where the image APIs are missing', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    const image = { data: bytesPayload(200_000), mimeType: 'image/png' };
    await expect(resizeImage(image, { maxBytes: 1000, maxEdge: 2000 })).resolves.toBeNull();
  });

  it('answers null when the payload cannot be decoded', async () => {
    vi.stubGlobal('createImageBitmap', async () => {
      throw new Error('bad image');
    });
    vi.stubGlobal('OffscreenCanvas', class {});
    const image = { data: bytesPayload(200_000), mimeType: 'image/png' };
    await expect(resizeImage(image, { maxBytes: 1000, maxEdge: 2000 })).resolves.toBeNull();
  });
});

describe('resizeImage output', () => {
  /** Install a fake browser image stack whose encodings have controllable sizes. */
  function stubImageStack({
    width,
    height,
    sizes,
  }: {
    width: number;
    height: number;
    sizes: (type: string, quality: number | undefined) => number;
  }) {
    const canvases: Array<{ width: number; height: number }> = [];
    const closed: number[] = [];

    const decodeOptions: unknown[] = [];
    vi.stubGlobal('createImageBitmap', async (_blob: Blob, options?: unknown) => {
      decodeOptions.push(options);
      return { width, height, close: () => closed.push(1) };
    });
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(
          public width: number,
          public height: number,
        ) {
          canvases.push({ width, height });
        }
        getContext() {
          return { fillStyle: '', fillRect: () => {}, drawImage: () => {} };
        }
        async convertToBlob(options: { type: string; quality?: number }) {
          const size = sizes(options.type, options.quality);
          return new Blob([new Uint8Array(size)], { type: options.type });
        }
      },
    );

    return { canvases, closed, decodeOptions };
  }

  it('asks the decoder to honour EXIF orientation', async () => {
    const { decodeOptions } = stubImageStack({
      width: 100,
      height: 100,
      sizes: () => 10,
    });

    await resizeImage(
      { data: bytesPayload(3_000_000), mimeType: 'image/jpeg' },
      { maxBytes: 1_000_000, maxEdge: 2000 },
    );

    expect(decodeOptions[0]).toEqual({ imageOrientation: 'from-image' });
  });

  it('scales to the edge limit and picks the smallest encoding that fits', async () => {
    const { canvases, closed } = stubImageStack({
      width: 4000,
      height: 3000,
      // PNG never fits; JPEG at the first quality does.
      sizes: (type) => (type === 'image/png' ? 10_000_000 : 400_000),
    });

    const resized = await resizeImage(
      { data: bytesPayload(3_000_000), mimeType: 'image/png' },
      { maxBytes: 1_000_000, maxEdge: 2000 },
    );

    expect(resized).not.toBeNull();
    expect(resized).toMatchObject({
      mimeType: 'image/jpeg',
      originalWidth: 4000,
      originalHeight: 3000,
      width: 2000,
      height: 1500,
    });
    // One frame at the target edge, then the first JPEG quality that fits.
    expect(canvases[0]).toEqual({ width: 2000, height: 1500 });
    // The decoded bitmap is always released.
    expect(closed).toHaveLength(1);
  });

  it('steps the dimensions down when no encoding fits at the target edge', async () => {
    const { canvases } = stubImageStack({
      width: 4000,
      height: 4000,
      // Everything is too big until the canvas is small enough to encode cheaply.
      sizes: (type) => (type === 'image/png' ? 9_000_000 : canvases.at(-1)!.width > 1200 ? 9_000_000 : 500_000),
    });

    const resized = await resizeImage(
      { data: bytesPayload(3_000_000), mimeType: 'image/png' },
      { maxBytes: 1_000_000, maxEdge: 2000 },
    );

    expect(resized).not.toBeNull();
    expect(resized!.width).toBeLessThan(2000);
    expect(resized!.height).toBe(resized!.width);
    expect(canvases.length).toBeGreaterThan(1);
  });

  it('answers null when even the smallest step cannot fit', async () => {
    const { closed } = stubImageStack({
      width: 4000,
      height: 3000,
      sizes: () => 9_000_000,
    });

    const resized = await resizeImage(
      { data: bytesPayload(3_000_000), mimeType: 'image/png' },
      { maxBytes: 1000, maxEdge: 2000 },
    );

    expect(resized).toBeNull();
    expect(closed).toHaveLength(1);
  });
});
