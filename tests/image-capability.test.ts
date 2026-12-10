import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AnyTool } from '@/lib/mcp/types';
import type { ModelConfig, OcrSettings, ProviderConfig } from '@/types';
import {
  canConsumeImages,
  filterToolsByImageCapability,
  visionEnabled,
  type ImageCapability,
} from '@/lib/ai/image-capability';
import { toolImagePlacement } from '@/lib/ai/wire-profile';
import { isOcrAvailable, resolveImageSupport } from '@/lib/ai/image-support';
import { storage } from '@/lib/platform/storage';

/**
 * The capability layer is where "can this model read an image" stopped being
 * three different answers. These tests pin the two things that used to disagree:
 * a missing `isVision` is *false* (not "probably true"), and the tool-surface
 * rule is driven by what the tool declares, not by a hardcoded name list.
 */

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getOcrSettings: vi.fn(async () => ocrSettings),
    getProviders: vi.fn(async () => providers),
  },
}));

let ocrSettings: OcrSettings;
let providers: ProviderConfig[];

const VISION: ImageCapability = { vision: true, ocr: false };
const BLIND: ImageCapability = { vision: false, ocr: false };
const OCR: ImageCapability = { vision: false, ocr: true };

const provider = (models: ProviderConfig['models'] = []): ProviderConfig => ({
  id: 'p1',
  name: 'P1',
  type: 'openai-chat',
  apiKey: 'k',
  models,
});

function model(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { id: 'm1', modelId: 'm1', displayName: 'M1', isVision: true, ...overrides };
}

describe('visionEnabled', () => {
  it('reads a stored true as vision', () => {
    expect(visionEnabled({ isVision: true })).toBe(true);
  });

  it('treats a missing flag as no vision, matching the settings screen', () => {
    // Records written before the field existed carry no value; two answers for
    // one record is what made a text-only gateway receive image bytes.
    expect(visionEnabled({} as Pick<ModelConfig, 'isVision'>)).toBe(false);
  });
});

describe('canConsumeImages', () => {
  it('is true when either the model or OCR can translate an image', () => {
    expect(canConsumeImages(VISION)).toBe(true);
    expect(canConsumeImages(OCR)).toBe(true);
    expect(canConsumeImages(BLIND)).toBe(false);
  });
});

describe('filterToolsByImageCapability', () => {
  const declare = (outputs?: Record<string, unknown>): AnyTool =>
    ({ description: 'x', inputSchema: {}, ...(outputs ? { metadata: { outputs } } : {}) }) as never;

  const tools = {
    page_read: declare({ text: true }),
    page_screenshot: declare({ text: true, images: true, imageOnly: true }),
    file_read: declare({ text: true, images: true }),
    undeclared: declare(),
  };

  it('keeps every tool when the turn can consume images', () => {
    expect(filterToolsByImageCapability(tools, VISION)).toBe(tools);
    expect(filterToolsByImageCapability(tools, OCR)).toBe(tools);
  });

  it('hides only the tools whose answer is an image', () => {
    const filtered = filterToolsByImageCapability(tools, BLIND);
    expect(Object.keys(filtered).sort()).toEqual(['file_read', 'page_read', 'undeclared']);
  });

  it('returns the same object when nothing had to be hidden', () => {
    const textOnly = { page_read: declare({ text: true }) };
    expect(filterToolsByImageCapability(textOnly, BLIND)).toBe(textOnly);
  });
});

describe('toolImagePlacement', () => {
  it('moves images out of tool results only for chat completions', () => {
    expect(toolImagePlacement('openai-chat')).toBe('following-user-message');
  });

  it('keeps them in the tool result for the protocols that support it', () => {
    expect(toolImagePlacement('openai-responses')).toBe('tool-result');
    expect(toolImagePlacement('anthropic')).toBe('tool-result');
    expect(toolImagePlacement('google')).toBe('tool-result');
  });
});

describe('resolveImageSupport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ocrSettings = { enabled: false, providerId: '', modelId: '', prompt: '' };
    providers = [];
  });

  it('reports no vision and no OCR for a legacy model with OCR off', async () => {
    const support = await resolveImageSupport({} as Pick<ModelConfig, 'isVision'>);
    expect(support.capability).toEqual(BLIND);
    expect(support.describe).toBeUndefined();
  });

  it('keeps the model vision flag even when OCR is unusable', async () => {
    ocrSettings = { ...ocrSettings, enabled: true, providerId: 'p1', modelId: 'm1' };
    providers = [provider([])];
    const support = await resolveImageSupport({ isVision: true });
    expect(support.capability).toEqual(VISION);
    expect(support.describe).toBeUndefined();
  });

  it('provides a describer when OCR resolves', async () => {
    ocrSettings = { ...ocrSettings, enabled: true, providerId: 'p1', modelId: 'm1' };
    providers = [provider([model({ isVision: true })])];
    const support = await resolveImageSupport({ isVision: false });

    expect(support.capability).toEqual({ vision: false, ocr: true });
    expect(typeof support.describe).toBe('function');
  });

  it('degrades to no OCR when settings cannot be read', async () => {
    vi.mocked(storage.getOcrSettings).mockRejectedValueOnce(new Error('boom'));
    const support = await resolveImageSupport({ isVision: true });
    expect(support.capability).toEqual({ vision: true, ocr: false });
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

  it('is false when the configured provider or model no longer exists', async () => {
    ocrSettings = { ...ocrSettings, enabled: true, providerId: 'missing', modelId: 'm1' };
    providers = [provider([model()])];
    await expect(isOcrAvailable()).resolves.toBe(false);
  });

  it('is true when OCR is enabled and the provider/model resolve', async () => {
    ocrSettings = { ...ocrSettings, enabled: true, providerId: 'p1', modelId: 'm1' };
    providers = [provider([model()])];
    await expect(isOcrAvailable()).resolves.toBe(true);
  });

  it('is false when reading settings throws', async () => {
    vi.mocked(storage.getOcrSettings).mockRejectedValueOnce(new Error('boom'));
    await expect(isOcrAvailable()).resolves.toBe(false);
  });
});
