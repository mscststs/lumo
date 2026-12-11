import { base64FromBytes } from '@/lib/shared/encoding';

/**
 * A PNG whose IHDR declares `width`x`height`, padded to `totalBytes`.
 *
 * The projection reads dimensions from the header and only decodes when a resize
 * is needed, so a fixture that is nothing but a header is enough to exercise the
 * "too many pixels, few enough bytes" case without generating a 16 MB bitmap.
 */
export function pngHeader(width: number, height: number, totalBytes = 64): string {
  const bytes = new Uint8Array(Math.max(24, totalBytes));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR length + type, so the header looks like the real thing to a sniffer.
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return base64FromBytes(bytes);
}
