import type { ImageProjectionContext } from '@/lib/ai';

/**
 * The image policy a test gets unless it is specifically about images.
 *
 * A vision model on a chat-completions wire: images stay visible, tool results
 * cannot carry them, and nothing is resized or described. `runAgentLoop`
 * requires a context (a loop without a policy would bypass every image check),
 * so this keeps the 40-odd non-image loop tests reading as "no image policy
 * matters here".
 */
export const visionChatImages: ImageProjectionContext = {
  capability: { vision: true, ocr: false },
  placement: 'following-user-message',
};

/** The same, for a protocol that carries images inside the tool result. */
export const visionNativeImages: ImageProjectionContext = {
  capability: { vision: true, ocr: false },
  placement: 'tool-result',
};
