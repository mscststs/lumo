/**
 * Streaming policy for a Markdown message.
 *
 * `MessageResponse` is a renderer; the stateful part of keeping a long stream
 * cheap is planning: throttle the snapshots, freeze complete chunks, and decide
 * when the message is in its long-form path. Keeping that in a hook leaves the
 * component with layout and plugin wiring only, and lets the policy live beside
 * its two dependencies (`incremental-chunks` and `useCoalescedStreamText`)
 * instead of inside `components/ai-elements/message.tsx`.
 */
import { useEffect, useMemo, useRef } from 'react';
import {
  CHUNK_TARGET_CHARS,
  planMarkdownChunks,
  type ChunkCarry,
  type ChunkPlan,
} from '@/lib/markdown/incremental-chunks';
import { useCoalescedStreamText } from './use-coalesced-stream-text';

interface StreamedMarkdown {
  /** The text to draw now — throttled only while a long stream is live. */
  text: string;
  /** Complete prefix chunks; each is rendered once and never re-parsed. */
  frozen: ChunkPlan['frozen'];
  /** The still-growing remainder, re-parsed per frame. */
  tail: string;
  /**
   * The message is past the chunk threshold (or already freezing), so the
   * renderer drops per-word fade spans and streaming code highlighting.
   */
  longForm: boolean;
}

export function useStreamedMarkdown(source: string, isStreaming: boolean): StreamedMarkdown {
  const text = useCoalescedStreamText(source, isStreaming);

  // The carry survives across frames so a frame only scans the text added
  // since the last cut. `planMarkdownChunks` is pure, so a discarded render
  // leaves the ref untouched.
  const carryRef = useRef<ChunkCarry | null>(null);
  const plan = useMemo(() => planMarkdownChunks(text, carryRef.current), [text]);
  useEffect(() => {
    carryRef.current = plan.carry;
  }, [plan]);

  const longForm = plan.frozen.length > 0 || text.length >= CHUNK_TARGET_CHARS;
  return { text, frozen: plan.frozen, tail: plan.tail, longForm };
}
