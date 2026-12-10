/**
 * Prompt-size measurement — the single price list for context accounting.
 *
 * Every surface that needs to know "how big is the prompt" (the composer ring,
 * the pre-send compaction threshold, the between-step wire compaction) goes
 * through this module. They used to be three independent estimators and
 * disagreed by orders of magnitude: a tool result carrying a screenshot was
 * serialised whole, so a single 1.5MB base64 payload read as ~375K tokens while
 * the real prompt carried a ~1.2K-token image — or, once replayed, no image at
 * all.
 *
 * The rule is: **never measure raw image bytes as text.** An image costs
 * {@link IMAGE_CHARS} of text-equivalent budget — the same bound pi uses —
 * wherever it appears:
 *
 * - in a stored message, because a screenshot inside the retention window is
 *   replayed (and one outside it costs the one line of text that replaced it),
 * - in a tool result, for the protocols that carry an image there natively,
 * - in the synthetic user message a chat-completions prompt uses instead.
 *
 * Charging every image was chosen over tracking which ones survive the
 * projection window: the over-estimate is at most one {@link IMAGE_CHARS} per
 * omitted screenshot, while the alternative needs the window boundary shared
 * between the UI message type and the wire type — two different ownerships for
 * one number. Over-estimating compacts a little earlier, which is the direction
 * this module already errs in.
 *
 * Base64 can still hide in shapes we do not model (provider metadata, a data
 * URL embedded in prose), so unknown payloads are serialised with image data
 * replaced by a short marker. Measurement is then bounded by the payload's real
 * text, not by its byte count.
 */

import type { ModelMessage } from 'ai';
import type { ChatMessagePart } from '@/types';
import { isImageMediaType } from '@/lib/shared/image-payload';

/** Conservative chars-per-token ratio shared by every estimator. */
const CHARS_PER_TOKEN = 4;

/** Character cost assumed for one image (≈1200 tokens, matching pi). */
export const IMAGE_CHARS = 4800;

/** Marker that replaces an image payload before its text is measured. */
const IMAGE_PLACEHOLDER = '[image]';

/** Prefix of an inline base64 image URL. */
const IMAGE_DATA_URL_PREFIX = 'data:image/';

/**
 * Convert measured characters to the token budget they consume.
 *
 * Deliberately not CJK-aware: this prices a *prompt* (latin chars/4), which is
 * the conservative budget the context ring and compaction share. Decode output
 * is a different measurement — see `lib/step-metrics.ts`.
 */
export function estimateCharsToTokens(chars: number): number {
  return chars <= 0 ? 0 : Math.ceil(chars / CHARS_PER_TOKEN);
}

/** Replace base64 image data-URLs with a short placeholder. */
export function compactifyImageData(text: string): string {
  if (!text.includes(IMAGE_DATA_URL_PREFIX)) return text;
  return text.replace(/data:image\/[^;,)]+;base64,[A-Za-z0-9+/=]+/g, IMAGE_PLACEHOLDER);
}

// ---------------------------------------------------------------------------
// Payload primitives
// ---------------------------------------------------------------------------

/** Whether a value is an image payload from any of the shapes we have seen. */
function isImagePayload(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const record = value as { type?: unknown; mediaType?: unknown; data?: unknown };
  if (record.type === 'image' && typeof record.data === 'string') return true;
  return record.type === 'file' && isImageMediaType(record.mediaType);
}

/** Text of a payload string, with any embedded image data stripped. */
function measureTextChars(text: string): number {
  return compactifyImageData(text).length;
}

/**
 * Measured size of an arbitrary value, charging image payloads a bounded
 * constant instead of their byte length.
 */
function measureJsonChars(value: unknown): number {
  let images = 0;
  let json: string | undefined;
  try {
    json = JSON.stringify(value, (_key, val: unknown) => {
      if (typeof val === 'string') return compactifyImageData(val);
      if (isImagePayload(val)) {
        images += 1;
        return IMAGE_PLACEHOLDER;
      }
      return val;
    });
  } catch {
    // Circular or otherwise unserialisable: fall back to a gross description so
    // a broken payload cannot make the estimate collapse to zero.
    return String(value).length;
  }
  return (json?.length ?? 0) + images * IMAGE_CHARS;
}

/**
 * Measured size of one content entry, in any of the shapes that reach us:
 * a UI part, a `CallToolResult` content entry, or a wire content part.
 */
function measureContentPartChars(part: unknown): number {
  if (typeof part === 'string') {
    return part.startsWith(IMAGE_DATA_URL_PREFIX) ? IMAGE_CHARS : measureTextChars(part);
  }
  if (!part || typeof part !== 'object') return 0;

  const record = part as Record<string, unknown>;
  switch (record.type) {
    case 'text':
      return typeof record.text === 'string' ? measureTextChars(record.text) : 0;
    case 'reasoning':
      return typeof record.text === 'string' ? record.text.length : 0;
    case 'image':
      return IMAGE_CHARS;
    case 'file':
      // An image and an opaque non-image file are both bounded by the same
      // constant: the payload's byte count is never the measurement.
      return IMAGE_CHARS;
    case 'tool-call': {
      const name = typeof record.toolName === 'string' ? record.toolName : '';
      return name.length + measureJsonChars(record.input ?? '');
    }
    case 'tool-result':
      return measureToolOutputChars(record.output);
    default:
      return measureJsonChars(part);
  }
}

function measureContentPartsChars(parts: readonly unknown[]): number {
  let chars = 0;
  for (const part of parts) chars += measureContentPartChars(part);
  return chars;
}

// ---------------------------------------------------------------------------
// Tool output
// ---------------------------------------------------------------------------

/**
 * Measured size of a tool result payload.
 *
 * Recognises the four shapes that reach us: a bare string, a `CallToolResult`
 * (`{ content: [...] }`), the AI SDK's model-output wrappers (`{ type: 'json' |
 * 'content' | 'text', value }`), and anything else as opaque JSON.
 */
export function measureToolOutputChars(output: unknown): number {
  if (output == null) return 0;
  if (typeof output === 'string') {
    return output.startsWith(IMAGE_DATA_URL_PREFIX) ? IMAGE_CHARS : measureTextChars(output);
  }
  if (Array.isArray(output)) return measureContentPartsChars(output);
  if (typeof output !== 'object') return String(output).length;

  const record = output as Record<string, unknown>;
  if (Array.isArray(record.content)) {
    return measureContentPartsChars(record.content);
  }
  if (record.type === 'content' && Array.isArray(record.value)) {
    return measureContentPartsChars(record.value);
  }
  if (record.type === 'json' || record.type === 'error-json') {
    return measureJsonChars(record.value);
  }
  if (
    (record.type === 'text' || record.type === 'error-text') &&
    typeof record.value === 'string'
  ) {
    return measureTextChars(record.value);
  }
  return measureJsonChars(output);
}

// ---------------------------------------------------------------------------
// UI parts (stored message / in-flight reply)
// ---------------------------------------------------------------------------

/** Whether a UI part is a tool invocation (static `tool-*` or `dynamic-tool`). */
function isToolPart(part: ChatMessagePart): boolean {
  return part.type === 'dynamic-tool' || part.type.startsWith('tool-');
}

function toolPartName(part: ChatMessagePart): string {
  if (part.type === 'dynamic-tool') {
    return (part as { toolName?: string }).toolName ?? 'tool';
  }
  return part.type.startsWith('tool-') ? part.type.slice('tool-'.length) : part.type;
}

/** Measured size of one stored/streamed message part. */
function measureUIPartChars(part: ChatMessagePart): number {
  if (part.type === 'text') return measureTextChars(part.text);
  if (part.type === 'reasoning') return part.text.length;
  // A user-supplied image is replayed on every request, so it is always charged.
  if (part.type === 'file') return IMAGE_CHARS;

  if (isToolPart(part)) {
    const record = part as unknown as {
      input?: unknown;
      output?: unknown;
      errorText?: unknown;
    };
    let chars = toolPartName(part).length;
    chars += measureJsonChars(record.input ?? '');
    chars += measureToolOutputChars(record.output);
    if (typeof record.errorText === 'string') {
      chars += measureTextChars(record.errorText);
    }
    return chars;
  }

  return measureJsonChars(part);
}

/** Measured size of an ordered part list. */
export function measureUIPartsChars(parts: readonly ChatMessagePart[]): number {
  let chars = 0;
  for (const part of parts) chars += measureUIPartChars(part);
  return chars;
}

// ---------------------------------------------------------------------------
// Wire messages
// ---------------------------------------------------------------------------

/**
 * Measured size of one wire (`ModelMessage`) message.
 *
 * Every image is charged {@link IMAGE_CHARS}, whether it sits in a user message,
 * in a tool result a native protocol carries, or in the synthetic message a
 * chat-completions prompt uses instead.
 */
export function measureModelMessageChars(message: ModelMessage): number {
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return measureTextChars(content);
  if (!Array.isArray(content)) return measureJsonChars(content ?? '');
  return measureContentPartsChars(content);
}

/** Measured size of an ordered wire message list. */
export function measureModelMessagesChars(messages: readonly ModelMessage[]): number {
  let chars = 0;
  for (const message of messages) chars += measureModelMessageChars(message);
  return chars;
}
