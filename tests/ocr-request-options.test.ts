/**
 * OCR reaches the provider with the model's full request shape.
 *
 * Regression: the OCR call site used to destructure only `model` out of
 * `createProvider`, dropping `providerOptions`. For the Responses protocol that
 * carried `store: false`, so the user's page image was kept server-side and the
 * configured reasoning level and output budget were ignored on that path only.
 */
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';

const generateText = vi.hoisted(() =>
  vi.fn(async (_request: unknown) => ({ text: 'described', usage: undefined, finishReason: 'stop' })),
);
vi.mock('ai', () => ({ generateText }));

const { ocrImages } = await import('@/lib/ai/ocr');
const { DEFAULT_OCR_SETTINGS } = await import('@/lib/ai/ocr-types');
import type { ModelConfig, ProviderConfig } from '@/types';

const MODEL: ModelConfig = {
  id: 'm1',
  modelId: 'o4-mini',
  displayName: 'o4-mini',
  isVision: true,
  maxOutputTokens: 32_000,
  reasoningEffort: 'high',
};

const PROVIDER: ProviderConfig = {
  id: 'p1',
  name: 'Responses',
  type: 'openai-responses',
  apiKey: 'sk-test',
  models: [MODEL],
};

describe('OCR model request', () => {
  it('sends the provider options, reasoning level and output budget the model resolves to', async () => {
    const [result] = await ocrImages(
      [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
      { ...DEFAULT_OCR_SETTINGS, enabled: true, providerId: 'p1', modelId: 'm1' },
      PROVIDER,
      MODEL,
    );

    expect(result?.text).toBe('described');
    const request = generateText.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(request.providerOptions).toEqual({ openai: { store: false } });
    expect(request.reasoning).toBe('high');
    expect(request.maxOutputTokens).toBe(32_000);
  });
});
