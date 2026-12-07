/**
 * Image Projection — the one place images are prepared for a model.
 *
 * Two directions, one contract: after projection, every `file` part in the
 * prompt is a payload the provider can actually decode under the media type it
 * claims.
 *
 * - `normalizeImagesForVision` (vision models): keep images, but re-derive each
 *   type from its bytes and drop payloads that are not images. Without it a
 *   stored `shot.png` that is really a tool error body reaches the provider as
 *   `image/png` and comes back as `400102: The image or video format is not
 *   supported`.
 * - `projectImagesForNonVision` (everything else): replace images with OCR text
 *   or a placeholder, so no `image/*` part is sent at all.
 *
 * This is the single enforcement point: regardless of where the image
 * originated (user upload, history replay, tool output), all paths converge
 * here before `streamText` is called.
 */

import type { ModelMessage } from 'ai';
import { ocrImages, type OcrRequest } from '@/lib/ai/ocr';
import { storage } from '@/lib/platform/storage';
import { base64FromBytes } from '@/lib/shared/encoding';
import {
  isRemoteImageUrl,
  normalizeImagePayload,
  unusableImageText,
  type NormalizedImagePayload,
} from '@/lib/shared/image-payload';
import type { OcrSettings, ProviderConfig, ModelConfig } from '@/types';

/** Placeholder when OCR is off or unconfigured. */
const IMAGE_UNSUPPORTED_PLACEHOLDER = '[This image cannot be displayed: the current model does not support vision]';

/** Placeholder when OCR fails entirely (settings misconfigured). */
const IMAGE_OCR_UNAVAILABLE = '[Image recognition unavailable]';

/** Placeholder for a payload that is not an image the provider can decode. */
const IMAGE_UNDECODABLE = '[Image omitted: the stored payload is not a decodable image]';

/**
 * Describes an image found in the model messages, with its location so it can
 * be replaced in-place.
 */
interface FoundImage {
  /** Index into the messages array */
  messageIndex: number;
  /** Index into the content array of that message */
  partIndex: number;
  /** Base64 data (decoded from data URL or raw) */
  data: string;
  /** MIME type */
  mimeType: string;
}

/**
 * Extract an image payload from a file part's data field, whatever shape the
 * SDK produced.
 *
 * The AI SDK accepts four representations — a bare base64 string, a data URL
 * string, a `{ type: 'url', url }` wrapper, and raw bytes — and converts
 * between them depending on the provider. Reading only the wrapped form would
 * silently exempt exactly the prompts that carry a data URL as a plain string,
 * which is the shape `convertToModelMessages` emits for a UI `file` part.
 */
function extractBase64FromFilePart(part: Record<string, unknown>): { data: string; mimeType: string } | null {
  const mediaType = part.mediaType as string | undefined;
  if (!mediaType?.startsWith('image/')) return null;

  const fileData = part.data as
    | string
    | URL
    | Uint8Array
    | ArrayBuffer
    | { type?: string; data?: unknown; url?: unknown }
    | undefined;

  // Shape: the payload itself (base64 or a data URL).
  if (typeof fileData === 'string') return { data: fileData, mimeType: mediaType };

  // Shape: raw bytes.
  if (fileData instanceof Uint8Array) {
    return { data: base64FromBytes(fileData), mimeType: mediaType };
  }
  if (fileData instanceof ArrayBuffer) {
    return { data: base64FromBytes(new Uint8Array(fileData)), mimeType: mediaType };
  }

  // Shape: a URL instance (data: or remote).
  if (fileData instanceof URL) return { data: fileData.href, mimeType: mediaType };

  // Shape: { type: 'data', data: base64String }
  if (fileData?.type === 'data' && typeof fileData.data === 'string') {
    return { data: fileData.data, mimeType: mediaType };
  }

  // Shape: { type: 'url', url: URL | string }
  if (fileData?.type === 'url') {
    const url = fileData.url;
    if (url instanceof URL) return { data: url.href, mimeType: mediaType };
    if (typeof url === 'string') return { data: url, mimeType: mediaType };
  }

  return null;
}

/**
 * Scan model messages for all image file parts.
 */
function findImages(messages: ModelMessage[]): FoundImage[] {
  const images: FoundImage[] = [];

  for (let mi = 0; mi < messages.length; mi++) {
    const msg = messages[mi]!;
    const content = msg.content;
    if (!Array.isArray(content)) continue;

    for (let pi = 0; pi < content.length; pi++) {
      const part = content[pi] as Record<string, unknown>;
      if (part.type !== 'file') continue;

      const extracted = extractBase64FromFilePart(part);
      if (extracted) {
        images.push({ messageIndex: mi, partIndex: pi, ...extracted });
      }
    }
  }

  return images;
}

/**
 * Replace image file parts in model messages with text parts.
 * Returns a new array (does not mutate the input).
 */
function replaceImages(
  messages: ModelMessage[],
  images: FoundImage[],
  replacements: string[],
): ModelMessage[] {
  // Group replacements by message index for efficient batching
  const byMessage = new Map<number, Map<number, string>>();
  for (let i = 0; i < images.length; i++) {
    const img = images[i]!;
    if (!byMessage.has(img.messageIndex)) byMessage.set(img.messageIndex, new Map());
    byMessage.get(img.messageIndex)!.set(img.partIndex, replacements[i]!);
  }

  return messages.map((msg, mi) => {
    const partMap = byMessage.get(mi);
    if (!partMap) return msg;

    const content = msg.content;
    if (!Array.isArray(content)) return msg;

    const newContent = content.map((part, pi) => {
      const replacement = partMap.get(pi);
      if (replacement === undefined) return part;
      return { type: 'text' as const, text: replacement };
    });

    return { ...msg, content: newContent } as ModelMessage;
  });
}

/**
 * Resolve the OCR provider and model from settings + stored providers.
 */
async function resolveOcrModel(
  settings: OcrSettings,
): Promise<{ provider: ProviderConfig; model: ModelConfig } | null> {
  if (!settings.enabled || !settings.providerId || !settings.modelId) return null;
  const providers = await storage.getProviders();
  const provider = providers.find((p) => p.id === settings.providerId);
  if (!provider) return null;
  const model = provider.models.find((m) => m.id === settings.modelId);
  if (!model) return null;
  return { provider, model };
}

/**
 * Project all images out of model messages for a non-vision model.
 *
 * - OCR enabled & configured → images are replaced with their text description.
 * - OCR disabled or unconfigured → images are replaced with a placeholder.
 *
 * This function is idempotent: calling it on already-projected messages does
 * nothing (there are no image parts left to find).
 */
export async function projectImagesForNonVision(
  messages: ModelMessage[],
  signal?: AbortSignal,
): Promise<ModelMessage[]> {
  const images = findImages(messages);
  if (images.length === 0) return messages;

  // Every image owns one slot. A slot is decided up front when the payload
  // cannot be OCR'd (not an image, or a remote URL the model can read as text),
  // and stays `null` when OCR still has to fill it. Keeping the decision in the
  // slot array — rather than in a side map plus a cursor — is what keeps the
  // batch request and the replacement list in step.
  const payloads = images.map((image) => normalizeImagePayload(image.data));
  const slots: Array<string | null> = images.map((image, index) =>
    payloads[index] ? null : unusableImageText(image.data, IMAGE_UNDECODABLE),
  );
  const pending = slots.flatMap((text, index) => (text === null ? [index] : []));

  /** Fill OCR slots with `textFor`; decided slots keep their text. */
  const described = (textFor: (index: number) => string): string[] =>
    slots.map((text, index) => text ?? textFor(index));

  // Load OCR settings
  let ocrSettings: OcrSettings;
  try {
    ocrSettings = await storage.getOcrSettings();
  } catch {
    // Storage failure → use placeholder
    return replaceImages(messages, images, described(() => IMAGE_OCR_UNAVAILABLE));
  }

  if (!ocrSettings.enabled) {
    return replaceImages(messages, images, described(() => IMAGE_UNSUPPORTED_PLACEHOLDER));
  }

  // Resolve the OCR model
  const resolved = await resolveOcrModel(ocrSettings);
  if (!resolved) {
    return replaceImages(messages, images, described(() => IMAGE_OCR_UNAVAILABLE));
  }

  if (pending.length === 0) {
    return replaceImages(messages, images, described(() => IMAGE_UNDECODABLE));
  }

  // Run OCR on the decodable payloads only: one bad image must not fail the
  // whole request.
  const requests: OcrRequest[] = pending.map((index) => ({
    data: payloads[index]!.data,
    mimeType: payloads[index]!.mimeType,
  }));
  const results = await ocrImages(requests, ocrSettings, resolved.provider, resolved.model, signal);

  const bySlot = new Map(
    pending.map((index, order) => [index, results[order]?.text ?? IMAGE_OCR_UNAVAILABLE]),
  );
  return replaceImages(
    messages,
    images,
    described((index) => `[Image description: ${bySlot.get(index) ?? IMAGE_OCR_UNAVAILABLE}]`),
  );
}

/**
 * Make every image part in a vision model's prompt decodable, and give it the
 * media type its bytes actually have.
 *
 * The non-vision path can trust `mediaType` because it removes images entirely.
 * The vision path is the only one that hands image bytes to a provider, and the
 * provider validates them: a part labelled `image/png` whose payload is text, a
 * data URL nested inside a data URL, or a JPEG labelled as PNG is rejected as
 * `400102: The image or video format is not supported` — or, worse, accepted as
 * a different format than the prompt says.
 *
 * Pure and synchronous by design (no OCR, no storage), so it can run on resumed
 * checkpoints without changing what the loop is doing. Idempotent: normalising a
 * normalised prompt returns the same array.
 *
 * Images a tool produced mid-loop enter through `buildImageUserMessage` instead,
 * which applies the same rule at injection time; this one covers history and
 * resumed prompts, which that function never sees.
 */
export function normalizeImagesForVision(messages: ModelMessage[]): ModelMessage[] {
  let changed = false;

  const next = messages.map((message) => {
    if (!Array.isArray(message.content)) return message;

    let messageChanged = false;
    const content = message.content.map((part) => {
      if (part.type !== 'file') return part;

      const extracted = extractBase64FromFilePart(part as unknown as Record<string, unknown>);
      if (!extracted) return part;

      // A remote URL is not a payload: the provider fetches it itself, and its
      // content is not ours to pre-check synchronously. Leave it untouched.
      if (isRemoteImageUrl(extracted.data)) return part;

      const normalized = normalizeImagePayload(extracted.data);
      if (!normalized) {
        messageChanged = true;
        // SVG source and remote URLs stay readable; anything else is a fact the
        // model should not mistake for an image.
        return {
          type: 'text' as const,
          text: unusableImageText(extracted.data, IMAGE_UNDECODABLE),
        };
      }

      // Keep the part when the provider would see exactly these bytes under this
      // type. A data URL that already carries them is left alone so the common
      // path allocates nothing.
      if (normalized.mimeType === extracted.mimeType && normalized.data === extracted.data) {
        return part;
      }
      messageChanged = true;
      return {
        type: 'file' as const,
        mediaType: normalized.mimeType,
        data: { type: 'data' as const, data: normalized.data },
      };
    });

    if (!messageChanged) return message;
    changed = true;
    // `ModelMessage` is a union discriminated by role, and spreading a value
    // whose role was widened loses that discrimination. The content array is
    // still made of the same part types, so the assertion is confined to the
    // object identity TypeScript cannot rebuild here.
    return { ...message, content } as ModelMessage;
  });

  return changed ? next : messages;
}

/**
 * Build a text-only fallback message for tool-produced images when the model
 * cannot see images. Uses the same OCR pipeline as history images.
 */
export async function buildImageFallbackMessage(
  images: Array<{ data: string; mimeType: string }>,
  signal?: AbortSignal,
): Promise<ModelMessage> {
  let ocrSettings: OcrSettings;
  try {
    ocrSettings = await storage.getOcrSettings();
  } catch {
    return {
      role: 'user',
      content: [{ type: 'text', text: IMAGE_OCR_UNAVAILABLE }],
    };
  }

  if (!ocrSettings.enabled) {
    return {
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'The assistant used a browser tool that captured image(s), but the current model does not support vision. The image content is not available.',
        },
      ],
    };
  }

  const resolved = await resolveOcrModel(ocrSettings);
  if (!resolved) {
    return {
      role: 'user',
      content: [{ type: 'text', text: IMAGE_OCR_UNAVAILABLE }],
    };
  }

  // Only decodable payloads can be OCR'd; one bad image must not fail the batch
  // (and must not be described as if it had been read).
  const decodable = images
    .map((image) => normalizeImagePayload(image.data))
    .filter((payload): payload is NormalizedImagePayload => payload !== null);

  if (decodable.length === 0) {
    return { role: 'user', content: [{ type: 'text', text: IMAGE_UNDECODABLE }] };
  }

  const requests: OcrRequest[] = decodable.map((payload) => ({
    data: payload.data,
    mimeType: payload.mimeType,
  }));

  const results = await ocrImages(requests, ocrSettings, resolved.provider, resolved.model, signal);

  const unreadable = images.length - decodable.length;
  return {
    role: 'user',
    content: [
      {
        type: 'text',
        text:
          'The assistant used a browser tool that captured the following image(s). ' +
          'Here are their text descriptions:\n\n' +
          results.map((r, i) => `Image ${i + 1}: ${r.text}`).join('\n\n') +
          (unreadable > 0
            ? `\n\n${unreadable} captured payload(s) were not decodable images and were omitted.`
            : ''),
      },
    ],
  };
}

/**
 * Whether OCR is enabled and fully configured (a resolvable provider + model).
 *
 * When true, a non-vision model can still be handed image-producing tools such
 * as `page_screenshot`: their image output is converted to text by the OCR
 * pipeline before it reaches the model (see `buildImageFallbackMessage`).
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
 * Names of built-in tools that require vision capability to be useful.
 * These are filtered out of the tool set for models that cannot consume their
 * image output (neither natively nor via OCR).
 */
export const VISION_ONLY_TOOLS = new Set(['page_screenshot']);

/**
 * Filter tools by the model's effective ability to consume image output.
 *
 * `canUseVisionTools` is true when the model natively supports vision OR when
 * OCR is available to convert image-bearing tool results to text. When false,
 * vision-only tools are removed from the set.
 */
export function filterToolsByVision<T>(
  tools: Record<string, T>,
  canUseVisionTools: boolean,
): Record<string, T> {
  if (canUseVisionTools) return tools;
  const filtered: Record<string, T> = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (!VISION_ONLY_TOOLS.has(name)) {
      filtered[name] = tool;
    }
  }
  return filtered;
}
