import { isToolUIPart } from '@/lib/conversation/message-parts';
import { useImageRefUrl } from '@/lib/hooks/use-image-ref-url';
import { parseFileRef } from '@/lib/platform/file-ref';
import { MessageResponse } from '@/components/ai-elements/message';
import { Tool } from '@/components/ai-elements/tool';
import { Reasoning } from '@/components/ai-elements/reasoning';
import { partKey, toolPartName, type ToolPart } from '@/lib/conversation/message-parts';
import type { ChatMessagePart } from '@/types';

interface MessagePartListProps {
  parts: ChatMessagePart[];
  /** True while this message is still being streamed. */
  isStreaming?: boolean;
  /** Collapse each reasoning block once it stops streaming. See `UISettings`. */
  autoCollapseReasoning?: boolean;
}

/**
 * Renders message parts in their original order, so text output and tool
 * invocations appear interleaved exactly as the model produced them.
 */
export function MessagePartList({
  parts,
  isStreaming = false,
  autoCollapseReasoning = false,
}: MessagePartListProps) {
  return (
    <>
      {parts.map((part, index) => {
        const key = partKey(part, index);

        if (isToolUIPart(part)) {
          const toolPart = part as ToolPart;
          return (
            <Tool
              key={key}
              part={toolPart}
              name={toolPartName(toolPart)}
              // Not `part.state === 'streaming'` like the text parts below: a
              // tool part has no such state, and its own state cannot tell a
              // call that is still running from one the turn abandoned. Only the
              // turn being live distinguishes the two.
              isStreaming={isStreaming}
            />
          );
        }

        switch (part.type) {
          case 'text':
            // Whitespace-only, not just empty: a provider commonly opens a step
            // with a `"\n"` text delta before it issues a tool call, and the
            // SDK turns that into a real text part. Rendered, it becomes an
            // apparently empty `.sd-message-response` block, and because
            // `MessageContent` is a `gap-1` column that block still contributes
            // a gap above and below — widening the space between two tool calls
            // for no content. `\S` rather than `.trim()` so the check does not
            // copy long streamed strings just to decide whether they are blank.
            if (!/\S/.test(part.text)) return null;
            return (
              <MessageResponse key={key} isStreaming={isStreaming && part.state === 'streaming'}>
                {part.text}
              </MessageResponse>
            );

          case 'reasoning':
            // Same reasoning as the text case above: a blank reasoning part is
            // a spacing artefact, not something to show.
            if (!/\S/.test(part.text)) return null;
            return (
              <Reasoning
                key={key}
                text={part.text}
                isStreaming={isStreaming && part.state === 'streaming'}
                autoCollapse={autoCollapseReasoning}
              />
            );

          case 'file':
            if (!part.mediaType.startsWith('image')) return null;
            return <MessageImage key={key} imageRef={part.url} filename={part.filename} />;

          // `step-start`, sources and data parts carry no sidebar-visible content.
          default:
            return null;
        }
      })}
    </>
  );
}

/**
 * One image part of a message.
 *
 * The part carries a reference — `lumo-file:` for a user attachment (the bytes
 * live in the shared library, which is what lets the model and the shell reach
 * the same file), `lumo-blob:` for a screenshot — or, in a record from before
 * that rule, the payload itself. All three resolve here, so the render path does
 * not care which one it got.
 */
function MessageImage({ imageRef, filename }: { imageRef: string; filename?: string }) {
  const state = useImageRefUrl(imageRef);
  const path = parseFileRef(imageRef);

  if (state.status !== 'ready') {
    // Fixed box: the transcript must not reflow when the bytes arrive, and a
    // file that is gone has to occupy the same slot as one that is loading.
    return <div className="h-20 w-20 rounded bg-muted" title={path ?? filename} />;
  }

  return (
    <img
      src={state.url}
      alt={filename ?? ''}
      title={path ?? filename}
      // Explicit box: the CSS size alone cannot reserve space before the
      // attachment blob decodes, so a 20-image message reflowed the transcript
      // once per image.
      width={80}
      height={80}
      loading="lazy"
      decoding="async"
      className="h-20 w-20 rounded object-cover"
    />
  );
}
