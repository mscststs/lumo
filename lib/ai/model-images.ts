/**
 * Image payloads inside the model prompt: detection, sanitising, extraction and
 * the synthetic user message that re-injects them.
 *
 * Split out of `chat.ts` because these are pure transformations over wire
 * messages — the loop, the prompt sizer and history compaction all need them, and
 * none of them needs the streaming machinery.
 */

import { isToolUIPart, type ModelMessage } from 'ai';
import type { ChatMessagePart } from '@/types';
import { compactifyImageData } from '@/lib/prompt/size';

/** Placeholder used when image payloads are stripped from the model prompt. */
const IMAGE_OMITTED = '[image data omitted for model context]';


/** Detect whether a tool result output carries image content. */
export function toolResultOutputHasImage(output: { type?: string; value?: unknown }): boolean {
  if (output.type === 'content') {
    return (output.value as Array<{ type?: string; mediaType?: string }>).some(
      (part) => part.type === 'file' && part.mediaType?.startsWith('image'),
    );
  }
  const raw = output.value;
  if (raw == null) return false;
  if (typeof raw === 'string') return raw.includes('data:image/');
  if (typeof raw === 'object') {
    const content = (raw as { content?: unknown }).content;
    if (Array.isArray(content)) {
      return content.some((part) => {
        const p = part as { type?: string; data?: unknown; text?: string };
        return (
          p.type === 'image' ||
          (typeof p.text === 'string' && p.text.includes('data:image/'))
        );
      });
    }
    return JSON.stringify(raw).includes('data:image/');
  }
  return false;
}

/**
 * Strip image payloads from a tool result output so the model prompt never
 * carries giant base64 blobs. Text content (e.g. a screenshot caption) is kept.
 */
export function sanitizeToolOutput<T extends { type?: string; value?: unknown }>(output: T): T {
  if (!toolResultOutputHasImage(output)) return output;

  if (output.type === 'content') {
    const textParts = (output.value as Array<{ type?: string; text?: string }>).filter(
      (part) => part.type === 'text' && typeof part.text === 'string',
    );
    if (textParts.length > 0) {
      return { ...output, value: textParts } as T;
    }
    return { ...output, type: 'text', value: IMAGE_OMITTED } as T;
  }

  if (output.type === 'json') {
    const value = output.value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const content = (value as { content?: Array<{ type?: string; text?: string }> }).content;
      if (Array.isArray(content)) {
        const textContent = content
          .filter((part) => part.type === 'text' && typeof part.text === 'string')
          .map((part) => compactifyImageData(part.text as string))
          .filter((text) => text.length > 0);
        return {
          ...output,
          value: {
            ...(value as object),
            content:
              textContent.length > 0
                ? textContent.map((text) => ({ type: 'text', text }))
                : [{ type: 'text', text: IMAGE_OMITTED }],
          },
        } as T;
      }
    }
    return { ...output, value: compactifyImageData(JSON.stringify(value)) } as T;
  }

  if (typeof output.value === 'string') {
    return { ...output, value: compactifyImageData(output.value) } as T;
  }
  return { ...output, value: IMAGE_OMITTED } as T;
}

/**
 * Apply `sanitizeToolOutput` to every tool result in a set of model messages.
 * Used both for replayed history and for each freshly executed step.
 */
export function sanitizeToolResultImages(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((message) => {
    if (message.role !== 'tool' || !Array.isArray(message.content)) return message;
    let changed = false;
    const content = message.content.map((part) => {
      if (part.type !== 'tool-result') return part;
      const output = sanitizeToolOutput(part.output);
      if (output === part.output) return part;
      changed = true;
      return { ...part, output } as (typeof message.content)[number];
    });
    return changed ? { ...message, content } : message;
  });
}

/** Collect image content parts from the tool-result parts of a UI part list. */
export function extractImagesFromParts(parts: ChatMessagePart[]): Array<{ data: string; mimeType: string }> {
  const images: Array<{ data: string; mimeType: string }> = [];
  for (const part of parts) {
    if (!isToolUIPart(part)) continue;
    const output = (part as { output?: unknown }).output;
    if (!output || typeof output !== 'object') continue;

    // AI SDK wraps tool outputs in one of several shapes depending on whether
    // `toModelOutput` exists on the tool and whether the raw result was a string:
    //
    // 1. Direct: { content: [{ type: 'image', data, mimeType }, ...] }
    //    (Legacy / direct assignment in unit tests)
    //
    // 2. JSON-wrapped (no toModelOutput): { type: 'json', value: { content: [...] } }
    //    SDK's `createToolModelOutput` wraps non-string results this way.
    //
    // 3. Content-wrapped (with toModelOutput that returns images):
    //    { type: 'content', value: [{ type: 'file', mediaType, data: { type: 'data', data } }, ...] }
    //    Our `mcpToModelOutput` produces this for image-bearing results.

    const typed = output as { type?: string; value?: unknown; content?: unknown };

    // Case 1: direct content array on output
    if (Array.isArray(typed.content)) {
      extractFromContentArray(typed.content, images);
      continue;
    }

    // Case 2: JSON-wrapped — unwrap .value and look for .content inside
    if (typed.type === 'json' && typed.value && typeof typed.value === 'object') {
      const inner = typed.value as { content?: unknown };
      if (Array.isArray(inner.content)) {
        extractFromContentArray(inner.content, images);
      }
      continue;
    }

    // Case 3: content-wrapped by toModelOutput — value is an array of parts
    if (typed.type === 'content' && Array.isArray(typed.value)) {
      for (const item of typed.value) {
        const p = item as { type?: string; mediaType?: string; data?: { type?: string; data?: string } };
        if (p.type === 'file' && p.mediaType?.startsWith('image/') && p.data?.type === 'data' && typeof p.data.data === 'string') {
          images.push({ data: p.data.data, mimeType: p.mediaType });
        }
      }
    }
  }
  return images;
}

/** Extract images from a raw content array (CallToolResult format). */
function extractFromContentArray(
  content: unknown[],
  images: Array<{ data: string; mimeType: string }>,
): void {
  for (const item of content) {
    const p = item as { type?: string; data?: unknown; mimeType?: unknown };
    if (p.type === 'image' && typeof p.data === 'string' && typeof p.mimeType === 'string') {
      images.push({ data: p.data, mimeType: p.mimeType });
    }
  }
}

/**
 * Build the synthetic user message that carries tool-produced images back to
 * the model. Only lives in the in-memory model prompt — it is never persisted
 * to the conversation or surfaced in the UI.
 */
export function buildImageUserMessage(images: Array<{ data: string; mimeType: string }>): ModelMessage {
  return {
    role: 'user',
    content: [
      {
        type: 'text',
        text: 'The assistant used a browser tool that captured the following image(s). Use them for your response:',
      },
      ...images.map(({ data, mimeType }) => ({
        type: 'file' as const,
        mediaType: mimeType,
        data: { type: 'data' as const, data },
      })),
    ],
  };
}