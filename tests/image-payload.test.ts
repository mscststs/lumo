/**
 * The bytes, not the label.
 *
 * Every payload that reaches a provider as an image passes through
 * `normalizeImagePayload`; the incident this module exists for was a
 * `page_screenshot` whose output file was plain text under a `.png` name, which
 * the provider answered with `400102: The image or video format is not
 * supported`. These cases pin the recognition itself, so the three call sites
 * that rely on it cannot drift back to trusting `mimeType`.
 */

import { describe, expect, it } from 'vitest';
import {
  IMAGE_PAYLOAD_OMITTED,
  normalizeImagePayload,
  sniffImageMimeBase64,
  sniffImageMimeBytes,
  unusableImageText,
} from '@/lib/shared/image-payload';
import { base64FromBytes } from '@/lib/shared/encoding';

/** 1x1 PNG. */
const PNG_BYTES = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
);
const PNG_B64 = base64FromBytes(PNG_BYTES);

/** Minimal JFIF header + payload; enough for classification. */
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF_BYTES = new Uint8Array([...Buffer.from('GIF89a'), 0x01, 0x00]);
const WEBP_BYTES = new Uint8Array([...Buffer.from('RIFF'), 0x1a, 0x00, 0x00, 0x00, ...Buffer.from('WEBPVP8 ')]);

describe('sniffImageMimeBytes', () => {
  it('recognises the four provider-decodable formats', () => {
    expect(sniffImageMimeBytes(PNG_BYTES)).toBe('image/png');
    expect(sniffImageMimeBytes(JPEG_BYTES)).toBe('image/jpeg');
    expect(sniffImageMimeBytes(GIF_BYTES)).toBe('image/gif');
    expect(sniffImageMimeBytes(WEBP_BYTES)).toBe('image/webp');
  });

  it('rejects payloads that are not images', () => {
    expect(sniffImageMimeBytes(new Uint8Array())).toBeNull();
    expect(sniffImageMimeBytes(new Uint8Array(Buffer.from('Screenshot captured (png, viewport)')))).toBeNull();
    expect(sniffImageMimeBytes(new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toBeNull();
    expect(sniffImageMimeBytes(new Uint8Array(Buffer.from('{"error":"Element not found"}')))).toBeNull();
    // A four-byte PNG magic is not a PNG.
    expect(sniffImageMimeBytes(new Uint8Array([137, 80, 78, 71]))).toBeNull();
  });

  it('treats JPEG-LS as unsupported even though it starts like a JPEG', () => {
    expect(sniffImageMimeBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xf7]))).toBeNull();
  });
});

describe('sniffImageMimeBase64', () => {
  it('recognises a base64 payload', () => {
    expect(sniffImageMimeBase64(PNG_B64)).toBe('image/png');
    expect(sniffImageMimeBase64(base64FromBytes(JPEG_BYTES))).toBe('image/jpeg');
  });

  it('returns null for text, empty and malformed payloads', () => {
    expect(sniffImageMimeBase64('')).toBeNull();
    expect(sniffImageMimeBase64('not base64 at all!!')).toBeNull();
    expect(sniffImageMimeBase64(base64FromBytes(new Uint8Array(Buffer.from('hello world'))))).toBeNull();
  });

  it('decodes only the prefix, so a huge payload still classifies', () => {
    // 2 MB of filler after a valid PNG header: the sniff must not need it.
    const padded = new Uint8Array(2 * 1024 * 1024);
    padded.set(PNG_BYTES);
    expect(sniffImageMimeBase64(base64FromBytes(padded))).toBe('image/png');
  });
});

describe('normalizeImagePayload', () => {
  it('accepts bare base64 and takes the type from the bytes', () => {
    expect(normalizeImagePayload(PNG_B64)).toEqual({ data: PNG_B64, mimeType: 'image/png' });
  });

  it('unwraps a data URL instead of nesting it', () => {
    // The failure mode: `data:image/png;base64,data:image/png;base64,iVBOR…`
    // decodes to the *text* of a data URL, which is what the provider rejected.
    expect(normalizeImagePayload(`data:image/png;base64,${PNG_B64}`)).toEqual({
      data: PNG_B64,
      mimeType: 'image/png',
    });
  });

  it('trusts the bytes over the declared type', () => {
    expect(normalizeImagePayload(`data:image/png;base64,${base64FromBytes(JPEG_BYTES)}`)).toEqual({
      data: base64FromBytes(JPEG_BYTES),
      mimeType: 'image/jpeg',
    });
  });

  it('refuses text payloads, SVG data URLs and remote URLs', () => {
    expect(normalizeImagePayload(base64FromBytes(new Uint8Array(Buffer.from('Screenshot captured'))))).toBeNull();
    expect(normalizeImagePayload('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>')).toBeNull();
    expect(normalizeImagePayload('https://example.test/shot.png')).toBeNull();
    expect(normalizeImagePayload('')).toBeNull();
    expect(normalizeImagePayload(undefined)).toBeNull();
  });
});

describe('unusableImageText', () => {
  const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';

  it('returns SVG source, base64-wrapped or not', () => {
    expect(unusableImageText(base64FromBytes(new TextEncoder().encode(SVG)), IMAGE_PAYLOAD_OMITTED)).toBe(SVG);
    expect(
      unusableImageText(`data:image/svg+xml;base64,${base64FromBytes(new TextEncoder().encode(SVG))}`, IMAGE_PAYLOAD_OMITTED),
    ).toBe(SVG);
  });

  it('keeps a remote URL instead of flattening it to a placeholder', () => {
    expect(unusableImageText('https://example.test/shot.png', IMAGE_PAYLOAD_OMITTED)).toBe(
      'https://example.test/shot.png',
    );
  });

  it('falls back to the caller placeholder for undecodable bytes', () => {
    expect(unusableImageText(btoa('not an image'), IMAGE_PAYLOAD_OMITTED)).toBe(IMAGE_PAYLOAD_OMITTED);
    expect(unusableImageText(undefined, IMAGE_PAYLOAD_OMITTED)).toBe(IMAGE_PAYLOAD_OMITTED);
  });
});

describe('decodeSvgSource probe', () => {
  it('does not decode a large non-markup payload as SVG', () => {
    // A 2 MB payload whose header is not markup must be rejected from the probe,
    // not after decoding the whole thing on every agent step.
    const big = new Uint8Array(2 * 1024 * 1024);
    big.set([0x89, 0x50, 0x4e, 0x47]);
    expect(unusableImageText(base64FromBytes(big), IMAGE_PAYLOAD_OMITTED)).toBe(IMAGE_PAYLOAD_OMITTED);
  });

  it('still recovers an SVG root that starts after a long prolog', () => {
    const prolog = '<?xml version="1.0" encoding="UTF-8"?>\n' + ' '.repeat(3000);
    const source = `${prolog}<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`;
    expect(unusableImageText(base64FromBytes(new TextEncoder().encode(source)), IMAGE_PAYLOAD_OMITTED)).toBe(
      source,
    );
  });
});
