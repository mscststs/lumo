/**
 * The bytes behind an image payload, decided from the bytes themselves.
 *
 * A MIME type is a *claim*. Every claim in this codebase comes from somewhere
 * that cannot check it: `inferMimeType` reads the extension, a tool result
 * carries whatever its server declared, a historical record keeps whatever was
 * stored at the time. Provider APIs do check it, and their answer is a 400 that
 * reads `The image or video format is not supported` — indistinguishable, in
 * the transcript, from a model that cannot see images at all.
 *
 * So the rule is: anything that is about to be *sent as an image* is decoded
 * far enough to recognise it. `sniffImageMimeBytes` is that decoder, identical
 * in shape to what `file(1)` and the pi agent use, because two implementations
 * of "is this a PNG" would eventually disagree on exactly the malformed payload
 * that matters.
 *
 * The module also owns the three things every caller would otherwise re-derive
 * and disagree about: how a `data:` URL is unwrapped, how a payload that cannot
 * be inlined degrades to text, and what that text should say. One module, so a
 * caller's choice is a call, not a copy.
 *
 * Lives in `lib/shared` on purpose: the file store, the shell's image spill, the
 * MCP registry and the prompt builder all need these answers, and a shared leaf
 * keeps those four domains from depending on each other to ask it.
 *
 * ## Only what a provider decodes
 *
 * The four formats below are the same set `VISION_IMAGE_TYPES` allows into a
 * model prompt. BMP and SVG are deliberately absent: SVG is text and must keep
 * travelling as source, and BMP has no vision entry, so `file_read` already
 * routes it to the text path. A BMP payload arriving on the image path therefore
 * came from a tool that mislabelled it — which is precisely what this module
 * rejects. A payload that sniffs to none of these is not "unknown image": it is
 * not an image this codebase may send.
 *
 * ## APNG
 *
 * An animated PNG is still a PNG: its first frame is a complete, decodable
 * image. Distinguishing it would only turn working screenshots into text, so it
 * sniffs as `image/png`.
 */

import { bytesFromBase64 } from './encoding';

/** The image formats a provider API can be expected to decode inline. */
export type SniffedImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/**
 * How many leading bytes are enough to classify every supported format.
 *
 * PNG needs 8, JPEG 4, GIF 6, WEBP 12 (RIFF header). 64 leaves room for a
 * future container without touching call sites.
 */
export const IMAGE_SNIFF_HEADER_BYTES = 64;

/**
 * Base64 characters that decode to `IMAGE_SNIFF_HEADER_BYTES`, rounded up to a
 * multiple of four so the prefix is itself a legal base64 string.
 */
const HEADER_BASE64_CHARS = Math.ceil(IMAGE_SNIFF_HEADER_BYTES / 3) * 4;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(buffer: Uint8Array, bytes: number[], offset = 0): boolean {
  if (buffer.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buffer[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function startsWithAscii(buffer: Uint8Array, offset: number, text: string): boolean {
  if (buffer.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (buffer[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Classify an image from its leading bytes, or `null` when they are not one of
 * the formats a provider can decode.
 *
 * Pass at least `IMAGE_SNIFF_HEADER_BYTES`; a shorter slice is still classified
 * when the signature fits, which keeps callers honest for tiny payloads.
 */
export function sniffImageMimeBytes(bytes: Uint8Array): SniffedImageMime | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return 'image/png';

  // JFIF/EXIF JPEG. `FF D8 FF F7` is JPEG-LS, which the completion APIs reject
  // while looking like an ordinary JPEG to a two-byte check.
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return bytes[3] === 0xf7 ? null : 'image/jpeg';
  }

  if (startsWithAscii(bytes, 0, 'GIF87a') || startsWithAscii(bytes, 0, 'GIF89a')) return 'image/gif';

  if (startsWithAscii(bytes, 0, 'RIFF') && startsWithAscii(bytes, 8, 'WEBP')) return 'image/webp';

  return null;
}

/**
 * Classify a base64 payload by decoding only its prefix.
 *
 * Decoding the prefix — not the whole screenshot — is what makes it safe to run
 * on every image crossing a boundary, including multi-megabyte ones on every
 * agent step. An invalid prefix throws inside `atob`; that is the same answer as
 * "not an image", not an error worth propagating.
 */
export function sniffImageMimeBase64(data: string): SniffedImageMime | null {
  if (typeof data !== 'string' || data.length === 0) return null;
  const head = data.slice(0, HEADER_BASE64_CHARS);
  try {
    return sniffImageMimeBytes(bytesFromBase64(head));
  } catch {
    return null;
  }
}

/** Placeholder for an `image` part whose bytes are not a decodable image. */
export const IMAGE_PAYLOAD_OMITTED =
  '[image omitted: the payload is not a decodable image]';

/** The IANA top-level segment for images. */
const IMAGE_MEDIA_TYPE_TOP_LEVEL = 'image';

/**
 * Whether a declared media type names an image.
 *
 * Both spellings are legal on a model file part: a full IANA type
 * (`image/png`) or the top-level segment alone (`image`), which the AI SDK
 * resolves from the bytes when it sends the request. A caller that only matched
 * the full form would leave the top-level parts unvalidated — they would still
 * reach the provider, silently skipping every check this module exists for.
 */
export function isImageMediaType(mediaType: unknown): boolean {
  return (
    typeof mediaType === 'string' &&
    (mediaType === IMAGE_MEDIA_TYPE_TOP_LEVEL || mediaType.startsWith(`${IMAGE_MEDIA_TYPE_TOP_LEVEL}/`))
  );
}

/** Whether a payload is a remote URL rather than inline bytes. */
export function isRemoteImageUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

/**
 * Split `data:<mime>[;base64],<payload>` into its header and payload.
 *
 * Both the image path and the SVG path need this, and the comma is the only
 * reliable separator (a base64 payload never contains one). Returning the parts
 * rather than a single string keeps the caller's `;base64` decision explicit.
 */
function unwrapDataUrl(data: string): { header: string; payload: string } | null {
  if (!data.startsWith('data:')) return null;
  const comma = data.indexOf(',');
  if (comma <= 0) return null;
  return { header: data.slice(5, comma), payload: data.slice(comma + 1) };
}

/** An image payload whose declared type matched what its bytes actually are. */
export interface NormalizedImagePayload {
  /** Base64 payload with any data-URL wrapper removed. */
  data: string;
  mimeType: SniffedImageMime;
}

/**
 * Turn whatever a tool or record called an image into bytes the model API can
 * decode, or `null` when it is not one.
 *
 * Three shapes reach this codebase and only one of them is directly usable:
 *
 *  - a bare base64 payload (the MCP convention, and what `page_screenshot`
 *    returns);
 *  - a `data:image/...;base64,...` URL, which some third-party servers and
 *    older tools return. Sending it unmodified nests one data URL inside
 *    another (`data:image/png;base64,data:image/png;base64,...`), which is
 *    exactly the `400102` payload from the incident;
 *  - an `http(s)` URL, which cannot be inlined at all — callers keep the URL as
 *    text rather than inventing image bytes.
 *
 * The returned MIME type always comes from the bytes, never from the caller's
 * declaration: a server that says `image/png` while returning a JPEG is common
 * enough that trusting the label is how the wrong-type payloads started.
 *
 * Only the header is decoded, so a payload that starts like a PNG but is not
 * valid base64 overall answers with a type — `header-valid` is not
 * `payload-valid`. Decoding megabytes on every boundary would cost more than the
 * case it protects, and a payload we encoded ourselves is always valid; a
 * truncated one from a third-party server is rejected by the provider, which is
 * the same answer it would have given anyway.
 */
export function normalizeImagePayload(data: unknown): NormalizedImagePayload | null {
  if (typeof data !== 'string' || data.length === 0) return null;

  const url = unwrapDataUrl(data);
  let payload = data;
  if (url) {
    // Only base64 data URLs carry bytes. `data:image/svg+xml,<svg…>` is text and
    // must keep travelling as text.
    if (!/;base64(?:;|$)/i.test(url.header)) return null;
    payload = url.payload;
  } else if (isRemoteImageUrl(payload)) {
    return null;
  }

  const mimeType = sniffImageMimeBase64(payload);
  if (!mimeType) return null;
  return { data: payload, mimeType };
}

/**
 * Decode an SVG image part back into its source text, or `null` when the payload
 * is not SVG.
 *
 * SVG arrives as an `image/*` part because that is what the MCP result shape
 * allows, but provider APIs reject `image/svg+xml`, and the source is what a
 * model can actually use (it can read markup, it cannot decode it as a raster).
 * Callers therefore turn such a part into a text part instead of dropping it.
 * Private: `unusableImageText` is the one decision point callers use, so the
 * SVG-specific rule cannot drift from the URL/placeholder rule beside it.
 */
/** How much of a payload is decoded before deciding it is not markup. */
const SVG_PROBE_BYTES = 2048;

/**
 * Decode an SVG image part back into its source text, or `null` when the payload
 * is not SVG.
 *
 * The probe decodes a prefix first: this runs on the failure path of every image
 * that could not be inlined, which includes multi-megabyte screenshots, and
 * decoding those in full to discover they are not markup would cost more than the
 * request it protects. A payload that neither contains `<svg` nor starts like a
 * tag cannot be SVG, so only a plausible prefix pays for the full decode.
 */
function decodeSvgSource(data: unknown): string | null {
  if (typeof data !== 'string' || data.length === 0) return null;

  const payload = unwrapDataUrl(data)?.payload ?? data;
  const probeChars = Math.ceil(SVG_PROBE_BYTES / 3) * 4;
  const head = payload.slice(0, probeChars);
  const decoder = new TextDecoder('utf-8');

  try {
    const probe = decoder.decode(bytesFromBase64(head));
    if (!/<svg[\s>]/i.test(probe) && !/^\s*</.test(probe)) return null;

    // A `<svg` root is the only signal that separates SVG source from arbitrary
    // bytes that happened to decode as UTF-8.
    const source = head.length === payload.length ? probe : decoder.decode(bytesFromBase64(payload));
    return /<svg[\s>]/i.test(source) ? source : null;
  } catch {
    return null;
  }
}

/**
 * The readable form of an `image` part that cannot be inlined: SVG source, a
 * remote URL, or the caller's placeholder.
 *
 * Every trust boundary needs this decision (a tool's `image` part, a stored
 * message part, a spilled shell result) and each one used to make it itself —
 * which is how a remote URL stayed text in one path and became a placeholder in
 * another. The placeholder is a parameter because the callers differ in what
 * they can honestly say, not in how they decide.
 */
export function unusableImageText(data: unknown, placeholder: string): string {
  const svg = decodeSvgSource(data);
  if (svg) return svg;
  return isRemoteImageUrl(data) ? data : placeholder;
}
