/**
 * Downscale an image so a provider will accept it.
 *
 * Providers take screenshots up to a byte limit, not a pixel limit: Anthropic
 * rejects an image over 5 MB of base64 outright, which reads as "the model
 * cannot see images" and fails the *whole* request. Resizing is the only answer
 * that keeps the image visible — dropping it to text is the fallback, and it
 * loses exactly the thing the tool was called for.
 *
 * Deliberately browser-native: `createImageBitmap` + `OffscreenCanvas` are in
 * every context a turn can run in (side panel, offscreen host, preview), so no
 * WASM codec is bundled. Where the API is missing (Node tests, an exotic
 * engine), {@link resizeImage} answers `null` and the projection degrades to
 * text — the same behaviour as before this module existed.
 *
 * The decode is the expensive part, so callers must gate on the encoded size
 * first: a payload already inside the budget is never decoded, which is also
 * what makes the projection idempotent (a resized result is under the budget on
 * the next pass).
 *
 * By the same token the pixel size is only known after decoding, so `maxEdge` is
 * applied **when** a resize happens, not as an independent trigger: a 3 MB,
 * 8000-pixel-wide PNG that every provider accepts is left alone. Enforcing the
 * edge unconditionally would mean decoding every screenshot on every turn to
 * enforce a limit no provider rejects.
 */

import { base64FromBytes, bytesFromBase64 } from '@/lib/shared/encoding';

/** What the result has to satisfy. */
export interface ImageResizeLimits {
  /** Decoded byte budget for the encoded result. */
  maxBytes: number;
  /** Longest edge of the result. */
  maxEdge: number;
}

/** An image that was re-encoded, with the dimensions the note needs. */
export interface ResizedImage {
  /** Base64 payload of the encoded result. */
  data: string;
  mimeType: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
}

/** An image payload as the projection holds it. */
interface InputImage {
  data: string;
  mimeType: string;
}

/** The resize contract the projection calls. */
export type ImageResizer = (
  image: InputImage,
  limits: ImageResizeLimits,
) => Promise<ResizedImage | null>;

/** JPEG quality ladder, tried in order until one fits. */
const JPEG_QUALITIES = [0.8, 0.7, 0.55, 0.4];

/**
 * Scale steps applied when even the smallest JPEG at the target edge is too
 * large. The last step is the floor: below it an image is not worth sending.
 */
const SCALE_STEPS = [1, 0.75, 0.55, 0.4, 0.28];

/** Decoded size of a base64 payload, without decoding it. */
function approximateBytes(base64: string): number {
  return Math.floor((base64.length * 3) / 4);
}

/** Whether this runtime can decode and encode images at all. */
function canProcessImages(): boolean {
  return typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined';
}

async function decode(image: InputImage): Promise<ImageBitmap | null> {
  if (!canProcessImages()) return null;
  try {
    const bytes = bytesFromBase64(image.data) as unknown as BlobPart;
    // `from-image` is stated rather than assumed: the default for a Blob source
    // has not been uniform across engines, and a rotated phone photo would
    // otherwise be drawn sideways — the model would read a tilted page.
    return await createImageBitmap(new Blob([bytes], { type: image.mimeType }), {
      imageOrientation: 'from-image',
    });
  } catch {
    return null;
  }
}

async function encodeBase64(blob: Blob): Promise<string> {
  return base64FromBytes(new Uint8Array(await blob.arrayBuffer()));
}

/**
 * Re-encode one scaled frame at the first format that fits.
 *
 * The canvas is filled white first: a JPEG has no alpha, and letting a
 * transparent area fall through would turn it black. Screenshots are opaque, so
 * this only matters for a transparent PNG from an MCP server — and a white
 * background is the honest rendering of "no pixels here".
 */
async function encodeFitting(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  maxBytes: number,
): Promise<{ data: string; mimeType: string } | null> {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.drawImage(bitmap, 0, 0, width, height);

  const candidates: Array<{ type: string; quality?: number }> = [{ type: 'image/png' }];
  for (const quality of JPEG_QUALITIES) candidates.push({ type: 'image/jpeg', quality });

  for (const candidate of candidates) {
    const blob = await canvas.convertToBlob(candidate);
    // `blob.size` is the decoded byte count, which is what the budget counts —
    // so the size check costs nothing and base64 is produced only for the
    // encoding that won.
    if (blob.size > maxBytes) continue;
    return { data: await encodeBase64(blob), mimeType: blob.type };
  }
  return null;
}

/**
 * Fit an oversized image into the byte budget, or answer `null`.
 *
 * Returns `null` without touching the image when it already fits — the caller
 * may call this on every image and pay only a length check.
 */
export async function resizeImage(image: InputImage, limits: ImageResizeLimits): Promise<ResizedImage | null> {
  if (approximateBytes(image.data) <= limits.maxBytes) return null;

  const bitmap = await decode(image);
  if (!bitmap) return null;

  try {
    const originalWidth = bitmap.width;
    const originalHeight = bitmap.height;
    const longest = Math.max(originalWidth, originalHeight);
    if (longest <= 0) return null;
    const targetEdge = Math.min(limits.maxEdge, longest);

    for (const step of SCALE_STEPS) {
      const edge = Math.max(1, Math.round(targetEdge * step));
      if (edge < 64) break;
      const scale = edge / longest;
      const width = Math.max(1, Math.round(originalWidth * scale));
      const height = Math.max(1, Math.round(originalHeight * scale));
      const encoded = await encodeFitting(bitmap, width, height, limits.maxBytes);
      if (encoded) {
        return { ...encoded, originalWidth, originalHeight, width, height };
      }
    }
    return null;
  } finally {
    bitmap.close();
  }
}
