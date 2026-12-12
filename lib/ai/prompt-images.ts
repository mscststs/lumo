/**
 * The one place an image is prepared for a model prompt: **policy only**.
 *
 * Everything that reaches `streamText` goes through {@link projectPromptImages},
 * and every rule is derived from two facts passed in — {@link ImageCapability}
 * (what the model can consume) and {@link ToolImagePlacement} (what the protocol
 * can carry).
 *
 * | vision | placement                | image inside a tool result        |
 * |--------|--------------------------|-----------------------------------|
 * | yes    | `tool-result`            | kept, re-typed from its bytes     |
 * | yes    | `following-user-message` | removed; one user message per run |
 * | no     | either                   | replaced in place by text         |
 *
 * The judgement order is fixed and worth reading top-down:
 *
 * 1. **scope** — an image outside the retention window becomes one line of text
 *    and costs nothing else (no decode, no resize, no OCR),
 * 2. **budget** — an image over the byte budget or the edge limit is scaled, or
 *    degrades to text,
 * 3. **capability** — what survives is kept, described, or replaced,
 * 4. **protocol** — what is kept either stays in the tool result or moves into a
 *    user message after it.
 *
 * Scope first is not cosmetic: the stored transcript re-derives every historical
 * tool image on every turn, so a model that cannot see would otherwise have every
 * old screenshot described again, forever.
 *
 * One rule sits outside that table: a **user attachment** is a file, and the
 * prompt always names its path (`[image: /tmp/attach-…png]`) — next to the pixels
 * when they are sent, appended to whatever text replaces them when they are not.
 * Every decision above may change what the model sees; none of them may make the
 * file unreachable.
 *
 * The mechanics of finding and rewriting images live in
 * `./prompt-image-surgery`; this module never touches an array.
 */

import type { ModelMessage } from 'ai';
import { parseFileRef } from '@/lib/platform/file-ref';
import type {
  ImageCapability,
  ImageDescription,
  ImagePayload,
} from './image-capability';
import {
  fitsInline,
  measureImage,
  type ImageResizer,
  type ResizedImage,
} from './image-resize';
import {
  applyImageOutcomes,
  resolveSlots,
  scanPromptImages,
  type ImageOutcome,
  type ImagePlan,
  type PromptImageSource,
  type ResolvedImage,
} from './prompt-image-surgery';
import type { ToolImagePlacement } from './wire-profile';

export type { PromptImageSource } from './prompt-image-surgery';

/** Placeholder when OCR is off or unconfigured. */
const IMAGE_UNSUPPORTED =
  '[This image cannot be displayed: the current model does not support vision]';

/** Placeholder when OCR is configured but the description call failed. */
const IMAGE_OCR_UNAVAILABLE = '[Image recognition unavailable]';

/** Placeholder for a tool image older than the retention window. */
const IMAGE_EARLIER = '[An earlier image is omitted from the prompt]';

/** Completed turns whose tool images stay in the prompt. */
const DEFAULT_HISTORY_TURNS = 1;

/** Longest edge an oversized image is scaled to before being sent. */
const DEFAULT_MAX_EDGE = 2000;

/**
 * Largest image inlined into one request, in decoded bytes.
 *
 * Anthropic rejects an image over 5 MB of base64, which is ~3.9 MB decoded, so
 * this stays under the strictest provider we target while leaving room for the
 * rest of the payload. An image over it is scaled down; if it still cannot fit,
 * it degrades to text rather than failing the whole request.
 */
const DEFAULT_MAX_INLINE_BYTES = 3_500_000;

/** Everything a projection needs besides the messages themselves. */
export interface ImageProjectionContext {
  capability: ImageCapability;
  placement: ToolImagePlacement;
  /** Resolves stored references; absent leaves them as text. */
  source?: PromptImageSource;
  /** Describes images when the model cannot see them (OCR). */
  describe?: ImageDescription;
  /** Completed turns whose tool images are kept. Defaults to 1. */
  historyTurns?: number;
  /** Largest image inlined into the request, in decoded bytes. */
  maxInlineBytes?: number;
  /** Longest edge an oversized image is scaled to. */
  maxEdge?: number;
  /** Shrinks an image that does not fit; absent leaves it to the text fallback. */
  resize?: ImageResizer;
}

interface ProjectPromptImagesOptions extends ImageProjectionContext {
  messages: ModelMessage[];
  signal?: AbortSignal;
  /**
   * Whether the retention window applies.
   *
   * It runs **exactly once per prompt lineage**: on the turn's first projection
   * (the stored history) or on a durable rebuild (a fresh history projection).
   * Every later pass in the same turn passes `false` — the prompt only grows at
   * the end, and re-deriving the boundary from a growing array would move it
   * (a steered message would evict the previous turn's images).
   * A queued user message and a resumed checkpoint are also `false`: nothing in
   * them is "earlier".
   */
  applyHistoryWindow?: boolean;
}

// ---------------------------------------------------------------------------
// Budget helpers
// ---------------------------------------------------------------------------

/** Decoded size of a base64 payload, without decoding it. */
function approximateBytes(base64: string): number {
  return Math.floor((base64.length * 3) / 4);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function tooLargeText(image: ImagePayload, limits: SlotLimits): string {
  const size = measureImage(image.data);
  if (size && Math.max(size.width, size.height) > limits.maxEdge) {
    return `[Image omitted: ${size.width}x${size.height} exceeds the ${limits.maxEdge}px edge limit]`;
  }
  return `[Image omitted: ${formatBytes(approximateBytes(image.data))} exceeds the ${formatBytes(limits.maxInlineBytes)} inline limit]`;
}

/**
 * The fact a resize has to leave in the prompt: a scaled screenshot's pixels no
 * longer map onto the page, and a model clicking coordinates would miss.
 */
function resizeNote(source: ImagePayload, resized: ResizedImage): string {
  const reencoded =
    resized.mimeType === source.mimeType ? '' : `, re-encoded as ${resized.mimeType}`;
  return `[Image resized from ${resized.originalWidth}x${resized.originalHeight} to ${resized.width}x${resized.height}${reencoded}]`;
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

interface SlotLimits {
  capability: ImageCapability;
  placement: ToolImagePlacement;
  maxInlineBytes: number;
  maxEdge: number;
  windowStart: number;
}

/** Either a decided outcome, or an image that needs a text description first. */
type SlotDecision =
  | { kind: 'outcome'; outcome: ImageOutcome }
  | { kind: 'describe'; image: ImagePayload };

/**
 * Step 1 + 2: outside the window, or fitted into the byte and edge limits.
 *
 * Returns the payload to continue with plus the note it earned, or the text that
 * replaces it.
 */
async function fitWithinBudget(
  image: ImagePayload,
  limits: SlotLimits,
  resize: ImageResizer | undefined,
): Promise<{ image: ImagePayload; note?: string } | { text: string }> {
  // Both limits are answered from the header, so an image that already fits is
  // never decoded — and a Retina screenshot that only blows the pixel limit is
  // still scaled instead of travelling at 2811x1907.
  if (fitsInline(image, { maxBytes: limits.maxInlineBytes, maxEdge: limits.maxEdge })) {
    return { image };
  }

  const resized = resize
    ? await resize(image, { maxBytes: limits.maxInlineBytes, maxEdge: limits.maxEdge })
    : null;
  if (!resized) return { text: tooLargeText(image, limits) };
  return {
    image: { data: resized.data, mimeType: resized.mimeType },
    note: resizeNote(image, resized),
  };
}

/** The whole policy for one resolved slot. */
async function decideSlot(
  item: ResolvedImage,
  limits: SlotLimits,
  resize: ImageResizer | undefined,
): Promise<SlotDecision> {
  if (item.kind === 'remote') {
    return {
      kind: 'outcome',
      outcome: limits.capability.vision
        ? { kind: 'keep' }
        : { kind: 'text', text: item.payload },
    };
  }
  if (item.kind === 'text') {
    return { kind: 'outcome', outcome: { kind: 'text', text: item.text } };
  }

  // 1. Scope, before budget and capability: decoding, resizing or describing an
  //    image that will not be sent is pure waste, and describing it is how a
  //    non-vision prompt grew without bound.
  if (item.slot.inToolResult && item.slot.messageIndex < limits.windowStart) {
    return { kind: 'outcome', outcome: { kind: 'text', text: IMAGE_EARLIER } };
  }

  // 2. Budget.
  const fitted = await fitWithinBudget(item.image, limits, resize);
  if ('text' in fitted) {
    return { kind: 'outcome', outcome: { kind: 'text', text: fitted.text } };
  }
  const { image, note } = fitted;

  // 3. Capability.
  if (!limits.capability.vision) return { kind: 'describe', image };

  // 4. Protocol.
  const inject = item.slot.inToolResult && limits.placement === 'following-user-message';
  return { kind: 'outcome', outcome: { kind: 'file', image, inject, ...(note ? { note } : {}) } };
}

/** Run the describer, treating a failure as "no text for any image". */
async function describeInBatch(
  describe: ImageDescription,
  images: readonly ImagePayload[],
  signal: AbortSignal | undefined,
): Promise<readonly string[] | null> {
  try {
    return await describe(images, signal);
  } catch {
    return null;
  }
}

/** Classify every slot, describing the ones a non-vision model has to read as text. */
async function classifySlots(
  resolved: readonly ResolvedImage[],
  limits: SlotLimits,
  context: { describe?: ImageDescription; resize?: ImageResizer },
  signal: AbortSignal | undefined,
): Promise<ImageOutcome[]> {
  // Decisions run concurrently (a resize decodes an image), so the pending list
  // carries its own index instead of relying on two arrays staying in step.
  const decisions = await Promise.all(
    resolved.map((item) => decideSlot(item, limits, context.resize)),
  );
  const outcomes = decisions.map((decision) =>
    decision.kind === 'outcome' ? decision.outcome : null,
  );

  const pending = decisions.flatMap((decision, index) =>
    decision.kind === 'describe' ? [{ index, image: decision.image }] : [],
  );
  const texts =
    pending.length > 0 && context.describe
      ? await describeInBatch(
          context.describe,
          pending.map((entry) => entry.image),
          signal,
        )
      : null;

  pending.forEach((entry, order) => {
    const description = texts?.[order];
    outcomes[entry.index] = {
      kind: 'text',
      text:
        description === undefined
          ? context.describe
            ? IMAGE_OCR_UNAVAILABLE
            : IMAGE_UNSUPPORTED
          : `[Image description: ${description}]`,
    };
  });

  return outcomes.map(
    (outcome) =>
      outcome ?? {
        kind: 'text',
        text: context.describe ? IMAGE_OCR_UNAVAILABLE : IMAGE_UNSUPPORTED,
      },
  );
}

/**
 * Where an attachment's bytes really are, as the model should spell it.
 *
 * A user attachment is a file in the shared library, and the transcript keeps a
 * `lumo-file:` pointer instead of a copy of the bytes. The model may therefore
 * be handed the path even when it is *not* handed the image: it can re-read the
 * file with `file_read`, `ls` it, or hand it to any other tool. That is the one
 * fact that must survive every other decision here — scope, budget, capability
 * and protocol all change what the model sees, none of them change where the
 * file is.
 *
 * A tool screenshot (`lumo-blob:`) gets nothing: the path was the model's own
 * input to the tool call, and a legacy inline data URL never had one.
 */
function attachmentLocation(slot: { payload: string }): string | undefined {
  const path = parseFileRef(slot.payload);
  return path === undefined ? undefined : `[image: ${path}]`;
}

/**
 * Add the attachment's path to one outcome.
 *
 * A `file` outcome carries it as a note part (the image block itself cannot
 * hold text); every text outcome appends it on its own line, so an omitted or
 * undescribed image still leaves the model with something it can act on.
 */
function withLocation(outcome: ImageOutcome, location: string | undefined): ImageOutcome {
  if (!location) return outcome;
  if (outcome.kind === 'text') return { kind: 'text', text: `${outcome.text}\n${location}` };
  if (outcome.kind === 'file') {
    return { ...outcome, note: outcome.note ? `${location}\n${outcome.note}` : location };
  }
  // `keep` only survives for an inline payload that needed no rewrite, which a
  // reference never is: resolving one always produces different bytes.
  return outcome;
}

/**
 * Index of the first message whose tool images are still inside the window.
 *
 * Anchored on user messages because that is the only turn boundary a
 * `ModelMessage[]` carries without extra bookkeeping.
 */
function retainedWindowStart(messages: readonly ModelMessage[], turns: number): number {
  if (turns <= 0) return messages.length;
  let seen = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role !== 'user') continue;
    seen += 1;
    if (seen > turns) return index + 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Make every image in the prompt both consumable and deliverable.
 *
 * Returns the same array when nothing had to change, so an ordinary text-only
 * step costs one scan and no allocation.
 */
export async function projectPromptImages({
  messages,
  capability,
  placement,
  source,
  describe,
  historyTurns = DEFAULT_HISTORY_TURNS,
  maxInlineBytes = DEFAULT_MAX_INLINE_BYTES,
  maxEdge = DEFAULT_MAX_EDGE,
  resize,
  applyHistoryWindow = true,
  signal,
}: ProjectPromptImagesOptions): Promise<ModelMessage[]> {
  const { messages: canonical, slots } = scanPromptImages(messages);
  if (slots.length === 0) return canonical;

  const limits: SlotLimits = {
    capability,
    placement,
    maxInlineBytes,
    maxEdge,
    windowStart: applyHistoryWindow ? retainedWindowStart(canonical, historyTurns) : 0,
  };

  const resolved = await resolveSlots(slots, source);
  const outcomes = await classifySlots(resolved, limits, { describe, resize }, signal);
  const plans: ImagePlan[] = slots.map((slot, index) => ({
    slot,
    outcome: withLocation(outcomes[index]!, attachmentLocation(slot)),
  }));
  return applyImageOutcomes(canonical, plans);
}
