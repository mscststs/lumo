/**
 * Where OCR settings become a capability and a description function.
 *
 * Split out of `image-projection.ts` because the projection should not read
 * storage: it takes "can this turn describe images, and how" as an argument. This
 * module is the only place that answers that from the user's settings, so the
 * storage read happens once per turn instead of inside every projection step.
 */

import { ocrImages } from '@/lib/ai/ocr';
import { storage } from '@/lib/platform/storage';
import type { ModelConfig, OcrSettings, ProviderConfig } from '@/types';
import {
  type ImageCapability,
  type ImageDescription,
  visionEnabled,
} from './image-capability';

/** A turn's image ability plus the describer that backs it, when OCR is usable. */
export interface ResolvedImageSupport {
  capability: ImageCapability;
  /**
   * Present only when OCR is enabled *and* its provider/model still resolve.
   * A configured-but-missing model is the same answer as OCR off: no describer,
   * so the projection falls back to a placeholder rather than failing a turn.
   */
  describe?: ImageDescription;
}

/** The OCR model a set of settings points at, or `null` when it is unusable. */
async function resolveOcrModel(
  settings: OcrSettings,
): Promise<{ provider: ProviderConfig; model: ModelConfig } | null> {
  const providers = await storage.getProviders();
  const provider = providers.find((candidate) => candidate.id === settings.providerId);
  if (!provider) return null;
  const model = provider.models.find((candidate) => candidate.id === settings.modelId);
  if (!model) return null;
  return { provider, model };
}

/**
 * Whether OCR is enabled and fully configured (a resolvable provider + model).
 *
 * Also the input to the resume fingerprint: OCR availability decides whether
 * image-producing tools are advertised and how images enter the prompt, so a
 * checkpoint taken under one answer must not be replayed under another.
 */
export async function isOcrAvailable(): Promise<boolean> {
  try {
    const settings = await storage.getOcrSettings();
    if (!settings.enabled) return false;
    return (await resolveOcrModel(settings)) !== null;
  } catch {
    return false;
  }
}

/**
 * Resolve one turn's image ability, with the describer when OCR can run.
 *
 * The describer captures the resolved settings and model: a batch of images
 * described mid-turn therefore cannot pick up a settings change halfway through,
 * and the caller does not have to thread them down.
 */
export async function resolveImageSupport(
  model: Pick<ModelConfig, 'isVision'>,
): Promise<ResolvedImageSupport> {
  const vision = visionEnabled(model);
  let settings: OcrSettings;
  try {
    settings = await storage.getOcrSettings();
  } catch {
    return { capability: { vision, ocr: false } };
  }
  if (!settings.enabled) return { capability: { vision, ocr: false } };

  const resolved = await resolveOcrModel(settings);
  if (!resolved) return { capability: { vision, ocr: false } };

  return {
    capability: { vision, ocr: true },
    describe: async (images, signal) => {
      const results = await ocrImages(
        images.map(({ data, mimeType }) => ({ data, mimeType })),
        settings,
        resolved.provider,
        resolved.model,
        signal,
      );
      return results.map((result) => result.text);
    },
  };
}
