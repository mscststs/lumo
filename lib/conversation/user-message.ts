/**
 * The user half of the conversation: one constructor for the message the
 * composer produced.
 *
 * Both send paths build the same shape — the ordinary send in
 * `store/useChatStream` and a message delivered mid-turn by the agent loop — so
 * they share one definition here. Divergence between the two would be invisible
 * in the UI (both render through the same bubble) and only show up as a prompt
 * the model reads differently, which is the worst place to discover it.
 */

import { serializeAttachmentForModel } from '@/lib/conversation/attachment-serialization';
import { inferMimeType } from '@/lib/files/storage';
import { parseFileRef } from '@/lib/platform/file-ref';
import type { ChatMessage, ChatMessagePart, QueuedUserInput } from '@/types';

/**
 * Media type of one composer image entry.
 *
 * An attachment is a `lumo-file:` reference to a library file, so its type comes
 * from the name the file was written under. A record from before that rule still
 * holds a data URL, which carries its own type; bare base64 defaults to PNG.
 */
function mediaTypeOf(image: string): string {
  const path = parseFileRef(image);
  if (path !== undefined) return inferMimeType(path);
  return /^data:([^;,]+)[;,]/.exec(image)?.[1] ?? 'image/png';
}

/**
 * Ordered parts for a user message: images, then attachment payloads, then the
 * typed text — the order the model should read them in.
 */
export function buildUserParts({
  text,
  images,
  textAttachments,
}: Pick<QueuedUserInput, 'text' | 'images' | 'textAttachments'>): ChatMessagePart[] {
  return [
    ...images.map((image) => ({
      type: 'file' as const,
      mediaType: mediaTypeOf(image),
      url: image,
    })),
    ...textAttachments.map((attachment) => ({
      type: 'text' as const,
      text: serializeAttachmentForModel(attachment),
      state: 'done' as const,
    })),
    ...(text ? [{ type: 'text' as const, text, state: 'done' as const }] : []),
  ];
}

/** The stored `ChatMessage` for a user message, with its attachment metadata. */
export function buildUserMessage(content: QueuedUserInput): ChatMessage {
  return {
    id: content.id,
    role: 'user',
    parts: buildUserParts(content),
    ...(content.textAttachments.length > 0
      ? { textAttachments: content.textAttachments }
      : {}),
    timestamp: content.timestamp,
  };
}
