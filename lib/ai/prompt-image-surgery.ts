/**
 * Model-message surgery for images: find them, canonicalise them, rewrite them.
 *
 * This module owns the mechanics — where an image sits in an AI SDK
 * `ModelMessage`, how to read its payload, how to put a replacement back — and
 * nothing else. It has no opinion about whether an image *should* be kept: that
 * is `./prompt-images`, which decides an outcome per slot and hands it back here
 * to be applied. Keeping the two apart is what lets the policy be read as a
 * table (a few dozen lines) instead of being interleaved with array rewriting.
 *
 * The single scan is deliberate. Every projection runs over the whole prompt on
 * every step, so the pass that finds images also normalises the one legacy shape
 * that cannot carry them (a `json` tool output — see `canonicalToolOutput`).
 */

import type {
  FilePart,
  ModelMessage,
  TextPart,
  ToolResultPart,
  UserModelMessage,
} from 'ai';
import { base64FromBytes } from '@/lib/shared/encoding';
import {
  isImageMediaType,
  isRemoteImageUrl,
  normalizeImagePayload,
  unusableImageText,
  type NormalizedImagePayload,
} from '@/lib/shared/image-payload';
import type { ImagePayload } from './image-capability';

/** Placeholder for a payload that is neither decodable nor a resolvable reference. */
const IMAGE_UNAVAILABLE = '[Image omitted: its bytes are not available]';

/** Tool-results text when the tool's only content moved into a user message. */
const IMAGE_ATTACHED = '(see the attached image)';

/** The lead-in text of the synthetic user message. */
const INJECTED_IMAGES_INTRO =
  'The assistant used a tool that returned the following image(s). Use them for your response:';

/**
 * Reads image payloads that are references rather than inline bytes.
 *
 * Injected by the caller, so this module never imports storage and the scheme
 * (`lumo-blob:`) stays the store's business. `read` answers `null` for anything
 * it does not recognise, including a reference whose bytes are gone.
 */
export interface PromptImageSource {
  read(payload: string): Promise<NormalizedImagePayload | null>;
}

/** One image found in the prompt, with the coordinates needed to rewrite it. */
interface ImageSlot {
  messageIndex: number;
  /** Index of the part holding the image: a user content part or a tool-result. */
  partIndex: number;
  /** Index inside a tool result's `content` array; `null` for user file parts. */
  itemIndex: number | null;
  /** Whether the image sits inside a tool result (subject to placement and window). */
  inToolResult: boolean;
  /** Raw payload: base64, a data URL, a remote URL, or a reference. */
  payload: string;
  declaredMimeType: string;
}

/** A slot after its payload was decoded, resolved or written off. */
export type ResolvedImage =
  | { kind: 'image'; slot: ImageSlot; image: NormalizedImagePayload }
  | { kind: 'remote'; slot: ImageSlot; payload: string }
  | { kind: 'text'; slot: ImageSlot; text: string };

/** What one slot becomes in the rebuilt prompt. */
export type ImageOutcome =
  | { kind: 'keep' }
  | { kind: 'text'; text: string }
  | {
      kind: 'file';
      image: ImagePayload;
      /** Whether the image moves into a user message after the tool run. */
      inject: boolean;
      /** A fact the model needs to read the image: it was scaled or re-encoded. */
      note?: string;
    };

/** One slot with the outcome the policy chose for it. */
export interface ImagePlan {
  slot: ImageSlot;
  outcome: ImageOutcome;
}

/** A tool result's output, as `ai` types it (it does not re-export the name). */
type ToolResultOutput = ToolResultPart['output'];

/** A tool result's content entry. */
type ToolContentEntry = Extract<ToolResultOutput, { type: 'content' }>['value'][number];

// ---------------------------------------------------------------------------
// Payload extraction
// ---------------------------------------------------------------------------

/** The payload a `file` part carries, whatever shape the SDK produced. */
function filePayload(data: unknown): string | null {
  if (typeof data === 'string') return data;
  if (data instanceof URL) return data.href;
  if (data instanceof Uint8Array) return base64FromBytes(data);
  if (data instanceof ArrayBuffer) return base64FromBytes(new Uint8Array(data));
  if (!data || typeof data !== 'object') return null;
  const tagged = data as { type?: unknown; data?: unknown; url?: unknown };
  if (tagged.type === 'data') return filePayload(tagged.data);
  if (tagged.type === 'url') return filePayload(tagged.url);
  return null;
}

/** The image payload of a content entry, when it is an image file part. */
function imageFilePayload(part: unknown): { payload: string; declaredMimeType: string } | null {
  if (!part || typeof part !== 'object') return null;
  const record = part as { type?: unknown; mediaType?: unknown; data?: unknown };
  if (record.type !== 'file' || !isImageMediaType(record.mediaType)) return null;
  const payload = filePayload(record.data);
  if (payload === null) return null;
  return { payload, declaredMimeType: record.mediaType as string };
}

// ---------------------------------------------------------------------------
// Canonical shape
// ---------------------------------------------------------------------------

/**
 * One `json` output entry as a `content` entry.
 *
 * A tool without `toModelOutput` has its `CallToolResult` wrapped by the SDK as
 * `{type:'json', value:{content:[…]}}`, images included. Those images are not
 * placeable there — a `json` output is stringified verbatim on every protocol —
 * so the shape is canonicalised before the policy runs.
 */
function jsonEntryAsContent(item: unknown): ToolContentEntry {
  const record = item as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown } | null;
  if (record?.type === 'text') {
    return { type: 'text', text: typeof record.text === 'string' ? record.text : '' };
  }
  if (record?.type === 'image') {
    return {
      type: 'file',
      mediaType: typeof record.mimeType === 'string' ? record.mimeType : 'image/png',
      data: { type: 'data', data: filePayload(record.data) ?? '' },
    };
  }
  return { type: 'text', text: JSON.stringify(item) };
}

/** A `json` output whose `CallToolResult` content carries an image, as `content`. */
function canonicalToolOutput(output: ToolResultOutput): ToolResultOutput {
  if (output.type !== 'json') return output;
  const content = (output.value as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return output;
  if (!content.some((item) => (item as { type?: unknown } | null)?.type === 'image')) return output;
  return { type: 'content', value: content.map(jsonEntryAsContent) };
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

function collectFromUserContent(
  content: readonly unknown[],
  messageIndex: number,
  slots: ImageSlot[],
): void {
  content.forEach((part, partIndex) => {
    const image = imageFilePayload(part);
    if (!image) return;
    slots.push({ messageIndex, partIndex, itemIndex: null, inToolResult: false, ...image });
  });
}

function collectFromContentOutput(
  content: readonly ToolContentEntry[],
  messageIndex: number,
  partIndex: number,
  slots: ImageSlot[],
): void {
  content.forEach((item, itemIndex) => {
    const image = imageFilePayload(item);
    if (!image) return;
    slots.push({ messageIndex, partIndex, itemIndex, inToolResult: true, ...image });
  });
}

/** Canonicalise one tool message as it is scanned; returns it unchanged if fine. */
function scanToolMessage(
  message: Extract<ModelMessage, { role: 'tool' }>,
  messageIndex: number,
  slots: ImageSlot[],
): ModelMessage {
  let changed = false;
  const content = message.content.map((part, partIndex) => {
    if (part.type !== 'tool-result') return part;
    const output = canonicalToolOutput(part.output);
    if (output.type === 'content') {
      collectFromContentOutput(output.value, messageIndex, partIndex, slots);
    }
    if (output === part.output) return part;
    changed = true;
    return { ...part, output } as (typeof message.content)[number];
  });
  return changed ? { ...message, content } : message;
}

/** What one pass over the prompt produced. */
interface PromptScan {
  /** The prompt with every image-bearing `json` output canonicalised. */
  messages: ModelMessage[];
  slots: ImageSlot[];
}

/**
 * Find every image in the prompt in one pass, canonicalising as it goes.
 *
 * Returns the original array when nothing needed rewriting, so a text-only step
 * allocates nothing.
 */
export function scanPromptImages(messages: readonly ModelMessage[]): PromptScan {
  const slots: ImageSlot[] = [];
  let changed = false;
  const next = messages.map((message, messageIndex) => {
    const content = message.content;
    if (!Array.isArray(content)) return message;
    if (message.role === 'user') {
      collectFromUserContent(content, messageIndex, slots);
      return message;
    }
    if (message.role !== 'tool') return message;
    const scanned = scanToolMessage(message, messageIndex, slots);
    if (scanned !== message) changed = true;
    return scanned;
  });
  return { messages: changed ? next : (messages as ModelMessage[]), slots };
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

async function resolveSlot(
  slot: ImageSlot,
  readReference: (payload: string) => Promise<NormalizedImagePayload | null>,
): Promise<ResolvedImage> {
  const inline = normalizeImagePayload(slot.payload);
  if (inline) return { kind: 'image', slot, image: inline };
  // A remote URL is not a payload: the provider fetches it itself.
  if (isRemoteImageUrl(slot.payload)) return { kind: 'remote', slot, payload: slot.payload };
  const stored = await readReference(slot.payload);
  if (stored) return { kind: 'image', slot, image: stored };
  return { kind: 'text', slot, text: unusableImageText(slot.payload, IMAGE_UNAVAILABLE) };
}

/** Resolve every slot, reading each distinct reference at most once per pass. */
export async function resolveSlots(
  slots: readonly ImageSlot[],
  source: PromptImageSource | undefined,
): Promise<ResolvedImage[]> {
  const pending = new Map<string, Promise<NormalizedImagePayload | null>>();
  const readReference = (payload: string): Promise<NormalizedImagePayload | null> => {
    const cached = pending.get(payload);
    if (cached) return cached;
    const read = source ? source.read(payload) : Promise.resolve(null);
    pending.set(payload, read);
    return read;
  };
  return Promise.all(slots.map((slot) => resolveSlot(slot, readReference)));
}

// ---------------------------------------------------------------------------
// Rewriting
// ---------------------------------------------------------------------------

/** The replacement parts for one user content part, or the original. */
function rewriteUserPart(plan: ImagePlan, original: unknown): unknown[] {
  const { outcome, slot } = plan;
  if (outcome.kind === 'keep') return [original];
  if (outcome.kind === 'text') return [{ type: 'text', text: outcome.text } satisfies TextPart];
  const note = outcome.note ? [{ type: 'text', text: outcome.note } satisfies TextPart] : [];
  if (outcome.image.mimeType === slot.declaredMimeType && outcome.image.data === slot.payload) {
    return [original, ...note];
  }
  return [
    {
      type: 'file',
      mediaType: outcome.image.mimeType,
      data: { type: 'data', data: outcome.image.data },
    } satisfies FilePart,
    ...note,
  ];
}

function rewriteUserMessage(message: UserModelMessage, plans: readonly ImagePlan[]): ModelMessage {
  const byPart = new Map(plans.map((plan) => [plan.slot.partIndex, plan]));
  let changed = false;
  const content = (message.content as readonly unknown[]).flatMap((part, index) => {
    const plan = byPart.get(index);
    if (!plan) return [part];
    const replacement = rewriteUserPart(plan, part);
    if (replacement.length !== 1 || replacement[0] !== part) changed = true;
    return replacement;
  });
  return changed ? ({ ...message, content } as ModelMessage) : message;
}

/** The replacement content entries of one tool result. */
function rewriteToolContent(
  output: ToolResultOutput,
  plans: readonly ImagePlan[],
): ToolResultOutput {
  if (output.type !== 'content') return output;
  const byItem = new Map(plans.map((plan) => [plan.slot.itemIndex, plan]));
  let changed = false;
  const value: ToolContentEntry[] = [];

  output.value.forEach((item, index) => {
    const plan = byItem.get(index);
    if (!plan || plan.outcome.kind === 'keep') {
      value.push(item);
      return;
    }
    changed = true;
    const outcome = plan.outcome;
    if (outcome.kind === 'text') {
      value.push({ type: 'text', text: outcome.text });
      return;
    }
    // An injected image is carried by the user message that follows the run.
    if (outcome.inject) return;
    const unchanged =
      outcome.image.mimeType === plan.slot.declaredMimeType &&
      outcome.image.data === plan.slot.payload;
    value.push(
      unchanged
        ? item
        : {
            type: 'file',
            mediaType: outcome.image.mimeType,
            data: { type: 'data', data: outcome.image.data },
          },
    );
    if (outcome.note) value.push({ type: 'text', text: outcome.note });
  });

  if (!changed) return output;
  if (value.length === 0) return { type: 'text', value: IMAGE_ATTACHED };
  return { ...output, value };
}

function rewriteToolMessage(
  message: Extract<ModelMessage, { role: 'tool' }>,
  plans: readonly ImagePlan[],
): ModelMessage {
  const byPart = new Map<number, ImagePlan[]>();
  for (const plan of plans) {
    const list = byPart.get(plan.slot.partIndex) ?? [];
    list.push(plan);
    byPart.set(plan.slot.partIndex, list);
  }

  let changed = false;
  const content = message.content.map((part, index) => {
    const partPlans = byPart.get(index);
    if (!partPlans || part.type !== 'tool-result') return part;
    const output = rewriteToolContent((part as ToolResultPart).output, partPlans);
    if (output === (part as ToolResultPart).output) return part;
    changed = true;
    return { ...part, output } as (typeof message.content)[number];
  });

  return changed ? { ...message, content } : message;
}

function rewriteMessage(message: ModelMessage, plans: readonly ImagePlan[] | undefined): ModelMessage {
  if (!plans || plans.length === 0) return message;
  if (message.role === 'user') return rewriteUserMessage(message, plans);
  if (message.role === 'tool') return rewriteToolMessage(message, plans);
  return message;
}

// ---------------------------------------------------------------------------
// Injection
// ---------------------------------------------------------------------------

/** One image moved into a user message, with the fact its resize produced. */
interface InjectedImage {
  image: ImagePayload;
  note?: string;
}

/** The synthetic user message that carries moved images back to the model. */
function buildImageUserMessage(images: readonly InjectedImage[]): ModelMessage {
  return {
    role: 'user',
    content: [
      { type: 'text', text: INJECTED_IMAGES_INTRO },
      ...images.flatMap(({ image, note }) => [
        {
          type: 'file' as const,
          mediaType: image.mimeType,
          data: { type: 'data' as const, data: image.data },
        },
        ...(note ? [{ type: 'text' as const, text: note }] : []),
      ]),
    ],
  };
}

/**
 * Where each synthetic image message goes: after the last message of the tool
 * run that lost the images, so several parallel tool calls of one step share one
 * user message instead of stacking one each.
 */
function injectionsByEndIndex(
  messages: readonly ModelMessage[],
  plans: readonly ImagePlan[],
): Map<number, InjectedImage[]> {
  const byMessage = new Map<number, InjectedImage[]>();
  for (const plan of plans) {
    if (plan.outcome.kind !== 'file' || !plan.outcome.inject) continue;
    const images = byMessage.get(plan.slot.messageIndex) ?? [];
    images.push({
      image: plan.outcome.image,
      ...(plan.outcome.note ? { note: plan.outcome.note } : {}),
    });
    byMessage.set(plan.slot.messageIndex, images);
  }

  const byEnd = new Map<number, InjectedImage[]>();
  for (const [messageIndex, images] of byMessage) {
    let end = messageIndex;
    while (end + 1 < messages.length && messages[end + 1]!.role === 'tool') end += 1;
    byEnd.set(end, [...(byEnd.get(end) ?? []), ...images]);
  }
  return byEnd;
}

/**
 * Apply one outcome per slot and append the synthetic messages they require.
 *
 * Returns the original array when every outcome left its slot untouched, which
 * is what makes a second projection of the same prompt a no-op.
 */
export function applyImageOutcomes(
  messages: readonly ModelMessage[],
  plans: readonly ImagePlan[],
): ModelMessage[] {
  const byMessage = new Map<number, ImagePlan[]>();
  for (const plan of plans) {
    const list = byMessage.get(plan.slot.messageIndex) ?? [];
    list.push(plan);
    byMessage.set(plan.slot.messageIndex, list);
  }
  const injections = injectionsByEndIndex(messages, plans);

  const rebuilt: ModelMessage[] = [];
  let changed = false;
  messages.forEach((message, index) => {
    const rewritten = rewriteMessage(message, byMessage.get(index));
    if (rewritten !== message) changed = true;
    rebuilt.push(rewritten);
    const images = injections.get(index);
    if (images && images.length > 0) {
      rebuilt.push(buildImageUserMessage(images));
      changed = true;
    }
  });
  return changed ? rebuilt : (messages as ModelMessage[]);
}
