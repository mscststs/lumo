/**
 * Where each wire protocol can carry an image a tool produced.
 *
 * A tool result is not one shape on the wire. Anthropic's `tool_result` blocks
 * and the Responses API's `function_call_output` can carry an image natively
 * (`@ai-sdk/anthropic`: `tool_result` → `{type:'image'}`;
 * `@ai-sdk/open-responses`: `function_call_output` → `input_image`), while a
 * Chat-Completions `tool` message is text-only — the SDK there serialises any
 * `content` output with `JSON.stringify`, which is how a screenshot used to
 * arrive as gigabytes of base64 *text*.
 *
 * So the placement is a property of the protocol, not of the model and not of
 * the loop. `projectPromptImages` reads this one answer and does the rest.
 *
 * Deliberately not modelled yet: gateways that reject a user message directly
 * after a tool message (pi carries a `requiresAssistantAfterToolResult` compat
 * flag for those). No gateway we target has needed it; adding the flag when one
 * does is a one-line change here, not a new dimension everywhere.
 */

import type { ProviderType } from '@/types';

/** Where a tool-produced image enters the prompt. */
export type ToolImagePlacement =
  /** The wire has a native slot: keep the image inside the tool result. */
  | 'tool-result'
  /** The wire has none: move it into a user message that follows the tool results. */
  | 'following-user-message';

/** The placement for one provider protocol. */
export function toolImagePlacement(type: ProviderType): ToolImagePlacement {
  return type === 'openai-chat' ? 'following-user-message' : 'tool-result';
}
