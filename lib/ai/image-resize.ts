/**
 * Downscale an image so a provider will accept it — and so it costs no more than
 * it has to.
 *
 * Two independent limits decide that. **Bytes**: Anthropic rejects an image over
 * 5 MB of base64 outright, which reads as "the model cannot see images" and
 * fails the *whole* request. **Pixels**: the longest edge bounds the vision
 * tokens a frame costs, so a Retina screenshot that compressed small still
 * decodes into a large bill. Resizing is the only answer that keeps the image
 * visible — dropping it to text is the fallback, and it loses exactly the thing
 * the tool was called for.
 *
 * Deliberately browser-native: `createImageBitmap` + `OffscreenCanvas` are in
 * every context a turn can run in (side panel, offscreen host, preview), so no
 * WASM codec is bundled. Where the API is missing (Node tests, an exotic
 * engine), {@link resizeImage} answers `null` and the projection degrades to
 * text — the same behaviour as before this module existed.
 *
 * The decode is the expensive part, so a payload that already fits is never
 * decoded: both gates are answered from the base64 prefix, because every format
 * we inline declares its dimensions in the header. That makes the projection
 * idempotent — a resized result is inside both limits on the next pass — and it
 * keeps a Retina screenshot from travelling at 2811x1907 just because its PNG
 * compressed below the byte budget. Bytes and pixels are independent triggers:
 * a provider decodes the frame, and a 4 MB image at 8000px costs the model four
 * times the vision tokens of the same bytes at 2000px.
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

/** Pixel dimensions read from an image header. */
interface ImageSize {
  width: number;
  height: number;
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

// ---------------------------------------------------------------------------
// Header measurement
// ---------------------------------------------------------------------------

/**
 * How far into a JPEG the marker walk may look for the frame header.
 *
 * A screenshot JPEG carries an EXIF/ICC segment or two before its SOF, so the
 * dimensions rarely sit in the first kilobyte; a quarter megabyte covers every
 * realistic case without decoding the whole payload.
 */
const JPEG_SCAN_BYTES = 256 * 1024;

/** Decoded length of a base64 string, or the prefix that decodes to `byteLength`. */
function base64Prefix(base64: string, byteLength: number): string {
  const chars = Math.ceil((byteLength / 3) * 4);
  if (base64.length <= chars) return base64;
  const aligned = chars - (chars % 4);
  return base64.slice(0, aligned);
}

function u16be(bytes: Uint8Array, at: number): number {
  return (bytes[at]! << 8) | bytes[at + 1]!;
}

function u32be(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0
  );
}

function u16le(bytes: Uint8Array, at: number): number {
  return bytes[at]! | (bytes[at + 1]! << 8);
}

function u24le(bytes: Uint8Array, at: number): number {
  return bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);
}

function matches(bytes: Uint8Array, at: number, ascii: string): boolean {
  for (let index = 0; index < ascii.length; index += 1) {
    if (bytes[at + index] !== ascii.charCodeAt(index)) return false;
  }
  return true;
}

/** Clamp + reject degenerate headers, so a corrupt byte cannot claim 0px. */
function sizeOf(width: number, height: number): ImageSize | null {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function measurePng(bytes: Uint8Array): ImageSize | null {
  // 8-byte signature, then the IHDR length/type, then width and height.
  if (bytes.length < 24) return null;
  if (!matches(bytes, 12, 'IHDR')) return null;
  return sizeOf(u32be(bytes, 16), u32be(bytes, 20));
}

function measureGif(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 10) return null;
  return sizeOf(u16le(bytes, 6), u16le(bytes, 8));
}

function measureWebp(bytes: Uint8Array): ImageSize | null {
  if (matches(bytes, 12, 'VP8X') && bytes.length >= 30) {
    return sizeOf(1 + u24le(bytes, 24), 1 + u24le(bytes, 27));
  }
  if (matches(bytes, 12, 'VP8L') && bytes.length >= 25) {
    // 0x2f, then a 32-bit LE word holding 14-bit (width-1) and (height-1).
    if (bytes[20] !== 0x2f) return null;
    const packed = u16le(bytes, 21) | (bytes[23]! << 16) | (bytes[24]! << 24);
    return sizeOf(1 + (packed & 0x3fff), 1 + ((packed >>> 14) & 0x3fff));
  }
  if (matches(bytes, 12, 'VP8 ') && bytes.length >= 30) {
    // Lossy: a 3-byte start code, then 14-bit dimensions.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return sizeOf(u16le(bytes, 26) & 0x3fff, u16le(bytes, 28) & 0x3fff);
  }
  return null;
}

/** Markers that carry no length field. */
function isStandaloneMarker(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}

/** SOF0..SOF15 minus the DHT/JPG/DAC gaps; each carries the frame size. */
function isFrameMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function measureJpeg(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 3 < bytes.length) {
    if (bytes[at] !== 0xff) {
      at += 1;
      continue;
    }
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (isStandaloneMarker(marker)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = u16be(bytes, at + 2);
    if (length < 2) return null;
    if (isFrameMarker(marker)) return sizeOf(u16be(bytes, at + 7), u16be(bytes, at + 5));
    at += 2 + length;
  }
  return null;
}

/**
 * Pixel dimensions of an inlinable image, read from its header.
 *
 * Answers `null` for an unsupported or truncated payload; callers then keep the
 * image as it is rather than paying a decode to learn nothing.
 */
export function measureImage(data: string): ImageSize | null {
  // Stored payloads are already unwrapped, but a caller may hand over a data URL
  // and a malformed string must degrade to "unknown", never throw out of a turn.
  const base64 = data.startsWith('data:') ? data.slice(data.indexOf(',') + 1) : data;
  try {
    const head = bytesFromBase64(base64Prefix(base64, 32));
    if (head.length >= 24 && head[0] === 0x89 && matches(head, 1, 'PNG')) return measurePng(head);
    if (head.length >= 6 && matches(head, 0, 'GIF8')) return measureGif(head);
    if (head.length >= 16 && matches(head, 0, 'RIFF') && matches(head, 8, 'WEBP')) {
      return measureWebp(head);
    }
    if (head.length >= 2 && head[0] === 0xff && head[1] === 0xd8) {
      return measureJpeg(bytesFromBase64(base64Prefix(base64, JPEG_SCAN_BYTES)));
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Whether an image can travel as it is — inside the byte budget *and* inside the
 * edge limit, with both read from the header so nothing is decoded.
 *
 * The single rule both the projection and {@link resizeImage} consult, which is
 * what makes a second projection a no-op.
 */
export function fitsInline(image: InputImage, limits: ImageResizeLimits): boolean {
  if (approximateBytes(image.data) > limits.maxBytes) return false;
  const size = measureImage(image.data);
  if (!size) return true;
  return Math.max(size.width, size.height) <= limits.maxEdge;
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
  if (fitsInline(image, limits)) return null;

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
