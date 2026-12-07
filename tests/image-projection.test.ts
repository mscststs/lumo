/**
 * Tool-surface gating for non-vision models.
 *
 * `page_screenshot` is the only vision-only tool. It must stay available when
 * either the model natively sees images or OCR can translate the screenshot to
 * text; otherwise it is removed from the tool set.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  filterToolsByVision,
  isOcrAvailable,
  normalizeImagesForVision,
  VISION_ONLY_TOOLS,
} from '@/lib/ai/image-projection';
import type { ModelMessage } from 'ai';
import { base64FromBytes } from '@/lib/shared/encoding';
import { storage } from '@/lib/platform/storage';
import type { OcrSettings, ProviderConfig } from '@/types';

// `isOcrAvailable` reads through `storage`, mocked below and adjusted per test.
vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getOcrSettings: vi.fn(async () => ocrSettings),
    getProviders: vi.fn(async () => providers),
  },
}));

let ocrSettings: OcrSettings;
let providers: ProviderConfig[];

const p1 = (models: ProviderConfig['models'] = []): ProviderConfig => ({
  id: 'p1',
  name: 'P1',
  type: 'openai-chat',
  apiKey: 'k',
  models,
});

describe('filterToolsByVision', () => {
  const tools = {
    page_read: { description: 'read' },
    page_screenshot: { description: 'screenshot' },
    page_click: { description: 'click' },
  };

  it('keeps every tool when the model can consume images', () => {
    expect(filterToolsByVision(tools, true)).toEqual(tools);
  });

  it('drops vision-only tools when the model cannot consume images', () => {
    const filtered = filterToolsByVision(tools, false);
    expect(Object.keys(filtered)).toEqual(['page_read', 'page_click']);
    expect(filtered).not.toHaveProperty('page_screenshot');
  });

  it('only ever treats page_screenshot as vision-only', () => {
    expect([...VISION_ONLY_TOOLS]).toEqual(['page_screenshot']);
  });
});

describe('isOcrAvailable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ocrSettings = { enabled: false, providerId: '', modelId: '', prompt: '' };
    providers = [];
  });

  it('is false when OCR is disabled', async () => {
    await expect(isOcrAvailable()).resolves.toBe(false);
  });

  it('is false when OCR is enabled but no model is configured', async () => {
    ocrSettings = { ...ocrSettings, enabled: true, providerId: 'p1', modelId: 'm1' };
    await expect(isOcrAvailable()).resolves.toBe(false);
  });

  it('is false when the configured provider or model no longer exists', async () => {
    ocrSettings = { ...ocrSettings, enabled: true, providerId: 'missing', modelId: 'm1' };
    providers = [p1([{ id: 'm1', modelId: 'm1', displayName: 'M1', isVision: true }])];
    await expect(isOcrAvailable()).resolves.toBe(false);
  });

  it('is true when OCR is enabled and the provider/model resolve', async () => {
    ocrSettings = { ...ocrSettings, enabled: true, providerId: 'p1', modelId: 'm1' };
    providers = [p1([{ id: 'm1', modelId: 'm1', displayName: 'M1', isVision: true }])];
    await expect(isOcrAvailable()).resolves.toBe(true);
  });

  it('is false when reading settings throws', async () => {
    vi.mocked(storage.getOcrSettings).mockRejectedValueOnce(new Error('boom'));
    await expect(isOcrAvailable()).resolves.toBe(false);
  });
});

/**
 * The vision path keeps images, so it is the one path where a wrong `mediaType`
 * or a non-image payload reaches the provider. That is the `400102` incident:
 * a `.png` whose bytes were a tool error body.
 */
describe('normalizeImagesForVision', () => {
  const PNG_B64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const JPEG_B64 = base64FromBytes(
    new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
  );
  const PNG_DATA_URL = `data:image/png;base64,${PNG_B64}`;

  const userWith = (parts: unknown[]) =>
    ({ role: 'user', content: parts }) as unknown as ModelMessage;

  it('leaves a correct image part untouched and returns the same array', () => {
    const messages = [
      userWith([{ type: 'file', mediaType: 'image/png', data: { type: 'data', data: PNG_B64 } }]),
    ];
    expect(normalizeImagesForVision(messages)).toBe(messages);
  });

  it('takes the media type from the bytes when the part lies', () => {
    const messages = [
      userWith([{ type: 'file', mediaType: 'image/png', data: { type: 'data', data: JPEG_B64 } }]),
    ];

    expect(normalizeImagesForVision(messages)).toEqual([
      userWith([{ type: 'file', mediaType: 'image/jpeg', data: { type: 'data', data: JPEG_B64 } }]),
    ]);
  });

  it('unwraps a data URL carried as a plain string', () => {
    const messages = [userWith([{ type: 'file', mediaType: 'image/png', data: PNG_DATA_URL }])];

    expect(normalizeImagesForVision(messages)).toEqual([
      userWith([{ type: 'file', mediaType: 'image/png', data: { type: 'data', data: PNG_B64 } }]),
    ]);
  });

  it('accepts raw bytes as a valid image payload', () => {
    // The SDK base64-encodes byte payloads itself, so a correct part built from
    // bytes is left alone — the point here is that it is not mistaken for a
    // non-image and replaced with the placeholder.
    const bytes = Uint8Array.from(atob(PNG_B64), (char) => char.charCodeAt(0));
    const messages = [userWith([{ type: 'file', mediaType: 'image/png', data: bytes }])];

    expect(normalizeImagesForVision(messages)).toBe(messages);
  });

  it('replaces a non-image payload with a fact instead of sending it', () => {
    const messages = [
      userWith([
        { type: 'file', mediaType: 'image/png', data: btoa('Screenshot captured (png)') },
        { type: 'text', text: 'what is this?' },
      ]),
    ];

    expect(normalizeImagesForVision(messages)).toEqual([
      userWith([
        { type: 'text', text: '[Image omitted: the stored payload is not a decodable image]' },
        { type: 'text', text: 'what is this?' },
      ]),
    ]);
  });

  it('leaves a remote image URL to the provider', () => {
    const messages = [
      userWith([{ type: 'file', mediaType: 'image/png', data: 'https://example.test/shot.png' }]),
    ];
    expect(normalizeImagesForVision(messages)).toBe(messages);
  });

  it('ignores messages without images', () => {
    const messages = [userWith([{ type: 'text', text: 'hi' }])];
    expect(normalizeImagesForVision(messages)).toBe(messages);
  });
});
