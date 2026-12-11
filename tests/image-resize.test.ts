import { describe, it, expect, afterEach, vi } from 'vitest';
import { base64FromBytes } from '@/lib/shared/encoding';
import { measureImage, resizeImage, type ImageResizeLimits } from '@/lib/ai/image-resize';
import { pngHeader } from './helpers/image-header';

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

describe('measureImage', () => {
  /** A JPEG: SOF0 after one 16-byte APP0 segment, as a camera writes it. */
  function jpegHeader(width: number, height: number): string {
    const bytes = new Uint8Array(40);
    let at = 0;
    const push = (...values: number[]) => {
      for (const value of values) bytes[at++] = value;
    };
    push(0xff, 0xd8);
    push(0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00);
    push(0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00);
    push(0xff, 0xc0, 0x00, 0x11, 0x08);
    push((height >> 8) & 0xff, height & 0xff);
    push((width >> 8) & 0xff, width & 0xff);
    push(0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01);
    return base64FromBytes(bytes.subarray(0, at));
  }

  it('reads PNG dimensions from IHDR', () => {
    expect(measureImage(pngHeader(2811, 1907))).toEqual({ width: 2811, height: 1907 });
    expect(measureImage(RED_PNG)).toEqual({ width: 1, height: 1 });
  });

  it('walks JPEG segments to the frame header', () => {
    expect(measureImage(jpegHeader(1920, 1080))).toEqual({ width: 1920, height: 1080 });
  });

  it('reads WebP VP8X canvas and GIF logical screen sizes', () => {
    const webp = new Uint8Array(30);
    webp.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    webp.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    webp.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
    const packed = (value: number, at: number) => {
      webp[at] = value & 0xff;
      webp[at + 1] = (value >> 8) & 0xff;
      webp[at + 2] = (value >> 16) & 0xff;
    };
    packed(1999, 24);
    packed(999, 27);
    expect(measureImage(base64FromBytes(webp))).toEqual({ width: 2000, height: 1000 });

    const gif = new Uint8Array(10);
    gif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // GIF89a
    gif[6] = 0x20;
    gif[7] = 0x03; // 800 LE
    gif[8] = 0x58;
    gif[9] = 0x02; // 600 LE
    expect(measureImage(base64FromBytes(gif))).toEqual({ width: 800, height: 600 });
  });

  it('answers null for a payload it cannot read', () => {
    expect(measureImage(bytesPayload(64))).toBeNull();
    expect(measureImage(RED_PNG.slice(0, 8))).toBeNull();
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

  it('scales when only the edge is over the limit', async () => {
    const { canvases } = stubImageStack({ width: 2811, height: 1907, sizes: () => 1000 });

    const resized = await resizeImage(
      { data: pngHeader(2811, 1907, 400_000), mimeType: 'image/png' },
      { maxBytes: 3_500_000, maxEdge: 2000 },
    );

    expect(resized).toMatchObject({ width: 2000, height: 1357 });
    expect(canvases[0]).toEqual({ width: 2000, height: 1357 });
  });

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
