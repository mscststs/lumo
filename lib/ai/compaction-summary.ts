/**
 * Compaction at the *summary* level: the shapes a between-step request travels in,
 * and the one call that turns stored messages into a checkpoint summary.
 *
 * Split out of `chat.ts`: the loop decides *when* to compact, the store owns the
 * conversation, and this module owns the prompt/usage arithmetic in between.
 */

import { generateText, type LanguageModelUsage, type UIMessage } from 'ai';
import type { ProviderConfig, ModelConfig, ChatMessage, TokenUsageStats } from '@/types';
import { createProvider } from '@/lib/ai/provider-runtime';
import { buildSummaryPrompt, serializeConversationForSummary } from '@/lib/ai/compaction';
import { resolveProviderSessionId } from '@/lib/ai/provider-type';

/**
 * A between-step request to compact the *stored* transcript.
 *
 * The loop knows the prompt is over budget but only the store owns the
 * conversation and its persistence. Returning a projection lets the loop
 * rebuild its prefix while keeping the current turn's wire tail untouched.
 */
export interface StepCompactionRequest {
  /** Step that just completed (0-based). */
  step: number;
  /** Estimated prompt size the next request would send. */
  tokensBefore: number;
}

export interface StepCompactionResult {
  /**
   * The new UI projection: checkpoint first, then kept stored messages. The
   * loop converts it with the same tool set it used for the turn's first
   * request, so tool-call replay stays consistent.
   */
  uiMessages: UIMessage[];
  /** Checkpoint summary when the projection starts with one. */
  priorSummary?: string;
}

export interface GenerateCompactionSummaryOptions {
  provider: ProviderConfig;
  model: ModelConfig;
  messages: ChatMessage[];
  previousSummary?: string;
  customInstructions?: string;
  /** Used to derive a distinct routing session for vendors that require one. */
  conversationId?: string;
  signal?: AbortSignal;
}

/** Map an AI SDK usage record onto lumo's normalized token stats. */
function toTokenUsageStats(usage: LanguageModelUsage | undefined): TokenUsageStats | undefined {
  if (!usage) return undefined;
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  if (input + output === 0) return undefined;
  const cacheRead = usage.inputTokenDetails?.cacheReadTokens ?? 0;
  const cacheWrite = usage.inputTokenDetails?.cacheWriteTokens ?? 0;
  const reasoningTokens = usage.outputTokenDetails?.reasoningTokens ?? 0;
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: usage.totalTokens ?? input + output,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  };
}

/**
 * Summarize a slice of stored messages with the conversation's own model.
 *
 * Used by the pre-send (durable) path. The call is deliberately tool-free: the
 * summarizer must only produce a checkpoint, never act on the page.
 *
 * Vendors such as OpenCode *require* a session header and reject the request
 * outright without one. The summary therefore gets its own session, derived
 * from the conversation but salted so it never collides with the live chat's
 * session — the summary is a different request than the conversation it
 * describes, and sharing the session would tie its routing and prompt-cache
 * affinity to prompts it will never repeat. Mirrors pi's distinct routing id
 * for one-off summaries, while staying routable on OpenCode.
 */
export async function generateCompactionSummary({
  provider,
  model,
  messages,
  previousSummary,
  customInstructions,
  conversationId,
  signal,
}: GenerateCompactionSummaryOptions): Promise<{ text: string; usage?: TokenUsageStats }> {
  const sessionId = await resolveProviderSessionId(
    provider,
    conversationId ? `${conversationId}:compaction` : undefined,
  );
  const { model: aiModel, providerOptions, reasoning } = await createProvider(provider, model, {
    sessionId,
  });
  const { system, prompt } = buildSummaryPrompt(
    serializeConversationForSummary(messages),
    previousSummary,
    customInstructions,
  );
  const result = await generateText({
    model: aiModel,
    system,
    prompt,
    abortSignal: signal,
    ...(providerOptions ? { providerOptions } : {}),
    ...(reasoning ? { reasoning } : {}),
    // The summarizer runs on the conversation's own model, so it honours the
    // same declared output budget as the turn it is compacting.
    ...(model.maxOutputTokens !== undefined
      ? { maxOutputTokens: model.maxOutputTokens }
      : {}),
  });
  const text = result.text.trim();
  if (result.finishReason === 'length') {
    throw new Error('Summarization hit the token cap and the checkpoint would be incomplete');
  }
  if (!text) throw new Error('Summarization returned an empty response');
  return { text, usage: toTokenUsageStats(result.usage) };
}