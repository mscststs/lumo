/**
 * What a turn can do with an image, decided in one place.
 *
 * Three facts used to be re-derived at every call site: whether the model
 * decodes images (`model.isVision`), whether OCR can translate them, and which
 * tools are worth advertising because of either. Each had its own default —
 * `isVision` was `true` in the AI layer, `false` in the UI, and `VISION_ONLY_TOOLS`
 * was a hardcoded name set in a third place — so a stored model that predates the
 * flag was a *vision* model to the request and a *text* model to the settings
 * screen at the same time.
 *
 * This module owns the whole vocabulary:
 *
 *  - `vision` / `ocr` — the capability pair a turn resolves once,
 *  - `ImageDescription` — how a non-vision turn turns bytes into text,
 *  - `filterToolsByImageCapability` — the tool-surface rule, driven by what each
 *    tool *declares* it returns (`metadata.outputs`) instead of a name list.
 *
 * It stays pure: capability resolution lives in `./image-support`, the
 * projection in `./prompt-images`.
 */

import type { AnyTool } from '@/lib/mcp/types';
import type { ModelConfig } from '@/types';

/** What a turn can consume. Resolved once per turn, then passed explicitly. */
export interface ImageCapability {
  /** The model decodes image bytes itself. */
  readonly vision: boolean;
  /** A vision model is configured for OCR, so bytes can become text. */
  readonly ocr: boolean;
}

/** One decodable image, ready to be inlined or described. */
export interface ImagePayload {
  /** Base64 payload, already unwrapped from any data URL. */
  readonly data: string;
  readonly mimeType: string;
}

/** Turns images into text for a model that cannot see them. */
export type ImageDescription = (
  images: readonly ImagePayload[],
  signal?: AbortSignal,
) => Promise<readonly string[]>;

/**
 * Whether the model natively sees images.
 *
 * `=== true` rather than a truthy read on purpose: a model stored before the
 * flag existed has no value, and the answer for it must match the settings
 * screen (unchecked = false) and the safe assumption (do not send bytes a model
 * may not decode). Nothing materialises the field, so old records keep their
 * identity and are never rewritten just by being read.
 */
export function visionEnabled(model: Pick<ModelConfig, 'isVision'>): boolean {
  return model.isVision === true;
}

/** Whether a turn can consume image output at all (natively or through OCR). */
export function canConsumeImages({ vision, ocr }: ImageCapability): boolean {
  return vision || ocr;
}

/**
 * What a tool declares its successful results may contain.
 *
 * Declared once, on the tool itself (`tool({ metadata: { outputs } })`), so the
 * flat tool list and the shell's `mcp` surface read the same statement.
 * `imageOnly` is the part that shapes the tool surface: an image is that tool's
 * whole answer, so without a way to consume one the call cannot succeed.
 */
interface DeclaredOutputs {
  text?: boolean;
  images?: boolean;
  imageOnly?: boolean;
}

function declaredOutputs(tool: unknown): DeclaredOutputs | undefined {
  const metadata = (tool as { metadata?: unknown } | null)?.metadata;
  if (!metadata || typeof metadata !== 'object') return undefined;
  const outputs = (metadata as { outputs?: unknown }).outputs;
  if (!outputs || typeof outputs !== 'object') return undefined;
  return outputs as DeclaredOutputs;
}

/**
 * Drop tools whose only answer is an image this turn cannot read.
 *
 * Returning the same object when nothing is dropped keeps the caller's identity
 * stable; the one production caller builds the list once per request anyway.
 */
export function filterToolsByImageCapability<T extends AnyTool>(
  tools: Record<string, T>,
  capability: ImageCapability,
): Record<string, T> {
  if (canConsumeImages(capability)) return tools;

  const filtered: Record<string, T> = {};
  for (const [name, tool] of Object.entries(tools)) {
    if (declaredOutputs(tool)?.imageOnly !== true) filtered[name] = tool;
  }
  return Object.keys(filtered).length === Object.keys(tools).length ? tools : filtered;
}
