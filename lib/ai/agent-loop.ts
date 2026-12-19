/**
 * The agent loop: stream one step, run its tool calls, repeat until done.
 *
 * Split out of `chat.ts` so the streaming entry point (`chatStream`) reads as
 * orchestration instead of a 1,200-line file, and so the loop's options/result
 * types are not entangled with the caller's compaction policy.
 */

import { streamText, readUIMessageStream, isStepCount, convertToModelMessages, type ModelMessage, type ToolSet, type UIMessage } from 'ai';
import type { ChatMessagePart, QueuedUserInput, TokenUsageStats, TokenUsageStep } from '@/types';
import type { StepCompactionRequest, StepCompactionResult } from './compaction-summary';
import { exceedsBudget } from '@/lib/ai/compaction';
import type { CompactionEvent } from '@/lib/ai/compaction';
import { estimateCharsToTokens, measureModelMessagesChars } from '@/lib/prompt/size';
import { compactWireMessages, type WireCompactionConfig } from '@/lib/ai/wire-compaction';
import { modelRequest, type ModelRequest } from '@/lib/ai/provider-runtime';
import { toError } from '@/lib/ai/provider-error';
import { repairToolCall } from '@/lib/ai/tool-call-repair';
import { buildUserParts } from '@/lib/conversation/user-message';
import { buildConversionToolSet } from '@/lib/tools/catalog';
import { DEFAULT_MAX_STEPS, stepAllowed } from '@/lib/settings/max-steps';
import { StepTimingRecorder, type StepMetrics } from '@/lib/ai/step-metrics';
import { gatewayReasoningTransform } from '@/lib/ai/gateway-reasoning';
import { responsesToolInputTransform } from '@/lib/ai/responses-tool-input';
import {
  projectPromptImages,
  type ImageProjectionContext,
} from '@/lib/ai/prompt-images';

/**
 * Why an assistant turn stopped producing steps.
 *
 * The distinction exists because only one of these is the model deciding it is
 * done. The others leave work unfinished, and a caller that cannot tell them
 * apart has to treat a truncated turn as a complete one — which is exactly the
 * failure this type was added to remove: the loop used to fall out of its step
 * cap through the same `return` as a natural finish, so a turn cut off mid-task
 * was saved, rendered and reported as if the model had answered.
 */
export type StopReason =
  /** The model answered without calling tools — its own natural end. */
  | 'finished'
  /** The configured step cap ran out while tool calls were still pending. */
  | 'step-limit'
  /** A provider or stream error ended the run. */
  | 'error'
  /** The user hit stop, or the panel was torn down mid-stream. */
  | 'aborted';

export interface RunAgentLoopOptions extends ModelRequest {
  /**
   * Recover thinking from raw provider chunks (see `lib/gateway-reasoning.ts`).
   *
   * Set for the Chat-Completions shape, where the SDK's parser drops the
   * `reasoning_content` / `reasoning` deltas that compatible gateways stream.
   */
  gatewayReasoning?: boolean;
  /**
   * Recover streamed tool arguments from raw provider chunks.
   *
   * Set for the Responses shape, where `@ai-sdk/open-responses` drops the
   * `response.function_call_arguments.delta` events and emits only the final
   * `tool-call`. See `lib/ai/responses-tool-input.ts`.
   */
  rawToolInput?: boolean;
  tools?: ToolSet;
  system?: string;
  messages: ModelMessage[];
  signal?: AbortSignal;
  /**
   * The image policy this run projects with: capability, wire placement, the
   * reference reader and the describer.
   *
   * Required on purpose. Every request goes through one projection, so a loop
   * without a policy would silently send whatever a tool produced — the failure
   * this whole layer exists to prevent. Tests build one from
   * `tests/helpers/image-context.ts`.
   */
  imageContext: ImageProjectionContext;
  /** Parts already streamed by earlier steps, when resuming a failed run. */
  initialParts?: ChatMessagePart[];
  /** Cap on iterations. `0` (the default) means no cap. See `lib/max-steps.ts`. */
  maxSteps?: number;
  /**
   * Tool declarations used only to convert stored history (never advertised to
   * the model). Defaults to the full descriptor catalogue: the shell advertises
   * four tools but still needs every declaration to replay old results during
   * compaction.
   */
  conversionTools?: ToolSet;
  /**
   * Called on every stream update with the ordered parts of the segment being
   * streamed. A delivered user message closes a segment, so earlier segments
   * are already in the transcript and are not included.
   */
  onUpdate?: (parts: ChatMessagePart[]) => void;
  /** Called when a model stream reports an error. */
  onError?: (error: unknown) => void;
  /**
   * Called once per fully completed step with the exact prompt the *next* step
   * would run with. This is the resume checkpoint: it is emitted after tool
   * results and tool-produced images have been folded into the prompt, so
   * replaying it reproduces the loop state without re-running the step.
   */
  onStepComplete?: (checkpoint: AgentLoopCheckpoint) => void;
  /**
   * Called after each step with the cumulative token usage so far and the
   * number of parts of the *current segment* the anchored prompt now covers.
   * The count is what lets the caller add only the parts streamed *after* the
   * anchor without ever double-counting the step's own output.
   */
  onUsage?: (usage: TokenUsageStats, processedPartCount: number) => void;
  /** Live TTFT/TPS of the streaming step. See {@link ChatStreamOptions.onMetrics}. */
  onMetrics?: (metrics: StepMetrics) => void;
  /** Between-step compaction configuration. Absent leaves the prompt untouched. */
  compaction?: WireCompactionConfig;
  /** Raised while a between-step compaction runs. */
  onCompaction?: (event: CompactionEvent) => void;
  /**
   * Take the user messages composed while this run was streaming. Called at
   * every step boundary the loop continues past — after the step's tool results
   * are in the prompt, before the next request. See `ChatStreamOptions`.
   */
  pullQueuedInput?: () => QueuedUserInput[];
  /** Called once per delivered message, after it joined the prompt. */
  onInputInjected?: (input: QueuedUserInput) => Promise<void> | void;
  /**
   * Durable between-step compaction. The loop asks the caller to fold the
   * stored transcript and hand back the new projection; the current turn's wire
   * messages are preserved as a tail. Absent (or on a resumed run) the loop
   * falls back to the in-memory fold.
   */
  onCompactBeforeStep?: (request: StepCompactionRequest) => Promise<StepCompactionResult | null>;
  /**
   * Volatile per-turn facts (clock, active tab), appended to the newest user
   * message at the tail of every model call.
   *
   * Kept out of the system prompt on purpose: a change at the head of the
   * prompt diverges every token after it, so the whole stored conversation
   * would miss the provider's prefix cache on the next turn. On the tail, the
   * system prompt and all earlier turns stay byte-identical and cacheable.
   */
  runtimeContext?: string;
}

/**
 * Append the volatile context to the newest user message.
 *
 * It is a pure copy: `messages` stays the stored transcript (checkpoints,
 * durable compaction and resume all keep working on the unadorned prompt), and
 * only the request handed to the model carries the extra tail. The context is
 * re-appended on every step, so a rebuilt prefix during a long turn cannot drop
 * it either.
 */
function withRuntimeContext(
  messages: ModelMessage[],
  runtimeContext: string | undefined,
): ModelMessage[] {
  const text = runtimeContext?.trim();
  if (!text) return messages;
  let index = messages.length - 1;
  while (index >= 0 && messages[index]!.role !== 'user') index -= 1;
  const target = messages[index];
  if (!target || target.role !== 'user') return messages;
  const content =
    typeof target.content === 'string'
      ? `${target.content}\n\n${text}`
      : [...target.content, { type: 'text' as const, text }];
  return [
    ...messages.slice(0, index),
    { ...target, content },
    ...messages.slice(index + 1),
  ];
}

/** Outcome of a `runAgentLoop` run: what it produced, and why it stopped. */
export interface AgentLoopResult {
  /** Parts of the last segment only; earlier segments were delivered as messages. */
  parts: ChatMessagePart[];
  /** Never `'aborted'` — an abort unwinds as a thrown error, not a return. */
  stoppedReason: Exclude<StopReason, 'aborted'>;
  /** Cumulative token usage across all steps in this run. */
  usage: TokenUsageStats;
}

/** Snapshot of the agent loop between two steps. */
export interface AgentLoopCheckpoint {
  /** Full model prompt as of the end of the completed step. */
  modelMessages: ModelMessage[];
  /**
   * Parts of the segment that is still open. Segments closed by a delivered
   * user message are already stored, so replaying them would duplicate them.
   */
  parts: ChatMessagePart[];
}

/**
 * Run the tool agent loop step by step.
 *
 * A single `streamText` call (with `stopWhen: isStepCount(1)`) drives one model
 * round-trip; the loop below owns continuation so it can:
 * 1. strip image payloads out of tool results fed back to the model, and
 * 2. re-inject them as a synthetic user message — the only way Chat-Completions
 *    models can "see" tool-produced images. The same uniform path also works
 *    for Anthropic and OpenAI Responses.
 *
 * Owning continuation also means owning the step cap, which is why the outcome
 * is returned rather than just the parts: hitting the cap leaves tool calls
 * pending, and the caller has to be able to say so.
 */
export async function runAgentLoop({
  model,
  providerOptions,
  reasoning,
  gatewayReasoning = false,
  rawToolInput = false,
  tools = {},
  system,
  messages,
  signal,
  imageContext,
  initialParts,
  maxSteps = DEFAULT_MAX_STEPS,
  maxOutputTokens,
  conversionTools = buildConversionToolSet(),
  onUpdate,
  onError,
  onStepComplete,
  onUsage,
  onMetrics,
  compaction,
  onCompaction,
  onCompactBeforeStep,
  pullQueuedInput,
  onInputInjected,
  runtimeContext,
}: RunAgentLoopOptions): Promise<AgentLoopResult> {
  // One request shape for every model call of this run — the stream below and
  // each in-memory fold — assembled by the same helper the other call sites use.
  const request: ModelRequest = modelRequest({ model, providerOptions, reasoning, maxOutputTokens });
  const rawChunkTransforms = [
    ...(gatewayReasoning ? [gatewayReasoningTransform()] : []),
    ...(rawToolInput ? [responsesToolInputTransform()] : []),
  ];
  const hasTools = Object.keys(tools).length > 0;
  const trimmedSystem = system?.trim();
  let modelMessages = messages;
  // First wire message produced by this turn. Everything from here on is the
  // live tail and must survive a projection rebuild; everything before it is
  // the stored prompt the durable callback may replace.
  let turnTailStart = modelMessages.length;
  // A resumed prompt is a snapshot, not a projection: there is no stored
  // boundary to rebuild from. Retries keep the in-memory fold. Disabled for the
  // rest of the run once an in-memory fold has replaced the whole prompt, since
  // the live tail is no longer a separable suffix.
  let durableCompaction = initialParts ? undefined : onCompactBeforeStep;
  // Tracks the summary that supersedes any injected checkpoint as the loop folds
  // more history away, so a second compaction merges instead of restarting.
  let priorSummary = compaction?.priorSummary;
  let summaryMessageCount = compaction?.summaryMessageCount ?? 0;
  // Seeding with the parts already streamed lets a resumed run keep appending
  // instead of restarting the part list, so the UI never loses earlier steps.
  let latestParts: ChatMessagePart[] = initialParts ? [...initialParts] : [];
  // Index in `latestParts` where the *current* assistant segment begins. A
  // delivered user message closes the segment: the parts before it are already
  // in the transcript, so everything reported from here on (stream updates,
  // usage anchors, checkpoints, the final result) is relative to this index.
  // `latestParts` itself stays cumulative because the wire prompt is: a resume
  // snapshot has to be able to replay the whole run.
  let segmentStart = 0;
  /** Parts of the segment still being streamed. */
  const segmentParts = (): ChatMessagePart[] => latestParts.slice(segmentStart);

  // Cumulative token usage across all steps.
  const usageSteps: TokenUsageStep[] = [];
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalReasoning = 0;

  /** Build a cumulative usage snapshot from the running totals. */
  const buildUsage = (): TokenUsageStats => ({
    inputTokens: totalInput,
    outputTokens: totalOutput,
    totalTokens: totalInput + totalOutput,
    ...(totalCacheRead > 0 ? { cacheReadTokens: totalCacheRead } : {}),
    ...(totalCacheWrite > 0 ? { cacheWriteTokens: totalCacheWrite } : {}),
    ...(totalReasoning > 0 ? { reasoningTokens: totalReasoning } : {}),
    steps: [...usageSteps],
  });

  for (let step = 0; stepAllowed(step, maxSteps); step++) {
    // `readUIMessageStream` reports stream errors via `onError` and then closes
    // normally, so flag it and stop instead of spending another model request.
    let errored = false;
    const handleError = (error: unknown) => {
      errored = true;
      onError?.(error);
    };

    const promptMessageCount = modelMessages.length;
    // Owns this step's TTFT origin, live estimate, debounce and throttle. The
    // recorder starts its clock immediately, before the request goes out, and
    // `finish` reads it again once the stream ends — so TTFT sits in the
    // denominator of the step's speed, not beside it.
    const timing = new StepTimingRecorder(step, onMetrics);
    const result = streamText({
      ...request,
      messages: withRuntimeContext(modelMessages, runtimeContext),
      abortSignal: signal,
      ...(trimmedSystem ? { system: trimmedSystem } : {}),
      // A single step per iteration — this loop drives continuation so it can
      // strip/inject images between steps.
      //
      // `repairToolCall` recovers arguments a gateway mangled in transit (see
      // `lib/tool-call-repair.ts`). Without it the SDK turns such a call into a
      // `tool-error`, which spends one of this loop's steps on a call the model
      // meant correctly.
      ...(hasTools ? { tools, stopWhen: isStepCount(1), repairToolCall } : {}),
      // Provider events that the adapter drops but the UI must show:
      // - Chat-Completions reasoning (`reasoning_content` / `reasoning`);
      // - Responses tool-input deltas, which `@ai-sdk/open-responses` only
      //   emits as a completed tool-call.
      // `rawChunks` re-exposes the parsed SSE events and the transforms rewrite
      // them into the stream parts the UI and live metrics already understand.
      ...(rawChunkTransforms.length > 0
        ? {
            include: { rawChunks: true },
            experimental_transform: rawChunkTransforms,
          }
        : {}),
      // The model call's own end, fired after the response is parsed and before
      // any client-side tool execution. The timing window closes here — waiting
      // for the UI stream to drain would charge the tool's runtime to the
      // model's tokens. This is pi's assistant `message_end`.
      onLanguageModelCallEnd: () => timing.markModelCallEnd(),
    });

    // `textStream` would drop every tool/reasoning chunk, so consume the full
    // stream as UI message chunks and let the SDK assemble the ordered parts.
    const uiStream = readUIMessageStream<UIMessage>({
      stream: result.toUIMessageStream({
        sendReasoning: true,
        // Defaults to masking errors as "An error occurred." to avoid leaking
        // server details; here the model call is the user's own, so show it.
        // Providers may emit non-`Error` frames, so unwrap rather than
        // stringify — `String(frame)` would collapse to "[object Object]".
        onError: (error) => toError(error).message,
      }),
      onError: handleError,
    });

    // Accumulate this step's parts onto everything streamed before it.
    const stepStartIndex = latestParts.length;
    for await (const uiMessage of uiStream) {
      const stepParts = uiMessage.parts as ChatMessagePart[];
      latestParts = [...latestParts.slice(0, stepStartIndex), ...stepParts];

      // Live TTFT/TPS. The recorder counts text, reasoning and streamed tool
      // arguments — the same characters pi counts as deltas. Tool *outputs*
      // arriving later must not move the number.
      timing.observe(stepParts);
      onUpdate?.(segmentParts());
    }

    if (errored) return { parts: segmentParts(), stoppedReason: 'error', usage: buildUsage() };

    // Collect this step's token usage. The timings come from the recorder, not
    // from the SDK's `StepResult.performance`: its window opens before any delta
    // Lumo sees. See `StepTimingRecorder.finish`.
    const stepUsage = await result.usage;
    const stepCacheRead = stepUsage.inputTokenDetails?.cacheReadTokens ?? 0;
    const stepCacheWrite = stepUsage.inputTokenDetails?.cacheWriteTokens ?? 0;
    const stepReasoningTokens = stepUsage.outputTokenDetails?.reasoningTokens ?? 0;
    const stepInputTokens = stepUsage.inputTokens ?? 0;
    const stepOutputTokens = stepUsage.outputTokens ?? 0;

    totalInput += stepInputTokens;
    totalOutput += stepOutputTokens;
    totalCacheRead += stepCacheRead;
    totalCacheWrite += stepCacheWrite;
    totalReasoning += stepReasoningTokens;

    // The live value was an estimate; publish the exact one before the step's
    // metrics settle into the transcript, so the UI swaps once and stops.
    const timingFields = timing.finish(stepOutputTokens);

    usageSteps.push({
      step,
      inputTokens: stepInputTokens,
      outputTokens: stepOutputTokens,
      totalTokens: stepInputTokens + stepOutputTokens,
      ...(stepCacheRead > 0 ? { cacheReadTokens: stepCacheRead } : {}),
      ...(stepCacheWrite > 0 ? { cacheWriteTokens: stepCacheWrite } : {}),
      ...(stepReasoningTokens > 0 ? { reasoningTokens: stepReasoningTokens } : {}),
      ...timingFields,
    });

    // The anchor is expressed in the *segment's* part space, because that is
    // what the UI holds while a message is streaming.
    onUsage?.(buildUsage(), latestParts.length - segmentStart);

    const responseMeta = await result.response;
    const stepMessages = responseMeta.messages;

    // Feed the step's assistant + tool messages back. Images stay in them for now:
    // the projection below decides where each one belongs.
    modelMessages = [...modelMessages, ...stepMessages];

    // `isLoopFinished()` semantics: keep looping while the model still issues
    // tool calls.
    const hasPendingToolCalls = stepMessages.some(
      (message) =>
        message.role === 'assistant' &&
        Array.isArray(message.content) &&
        message.content.some((part) => part.type === 'tool-call'),
    );
    if (!hasPendingToolCalls) return { parts: segmentParts(), stoppedReason: 'finished', usage: buildUsage() };

    // The step's tool results are the new images of this turn. Project the whole
    // prompt rather than only the appended messages: the pass is idempotent, so
    // what was already projected is left alone, while this keeps one rule for
    // history, the live tail and a resumed checkpoint.
    //
    // No retention window here: the caller's first projection already applied it
    // to the stored history, and this array only grows at the end — a steer
    // message would otherwise shift the boundary and evict the previous turn.
    modelMessages = await projectPromptImages({
      ...imageContext,
      messages: modelMessages,
      signal,
      applyHistoryWindow: false,
    });

    // Steered delivery. A message the user composed while this step was running
    // is handed to the model exactly here: after the step's tool results (and
    // tool-produced images) are in the prompt, before the next request. The
    // step that follows continues the same turn instead of starting a new one,
    // which is what makes it feel like the user cut in rather than queued up.
    //
    // Only when the loop is actually going to continue: injecting on the last
    // allowed step would record a message that nothing answers.
    if (stepAllowed(step + 1, maxSteps)) {
      const queued = pullQueuedInput?.() ?? [];
      for (const input of queued) {
        // A delivered message is a fragment of the current turn, so it is
        // projected with no history window: nothing in it is "earlier".
        const appended = await convertQueuedInput(input, tools);
        const projected = imageContext
          ? await projectPromptImages({
              ...imageContext,
              messages: appended,
              signal,
              applyHistoryWindow: false,
            })
          : appended;
        modelMessages = [...modelMessages, ...projected];
        // Persist the segment that just closed *before* the next request, and
        // before compaction rebuilds anything from the transcript.
        await onInputInjected?.(input);
        // The injected message is part of the stored transcript from now on, so
        // the live tail is no longer a clean suffix of it: a durable rebuild
        // would append the stored copy and the tail copy. Fall back to the
        // in-memory fold, which rewrites the whole prompt and cannot duplicate
        // — same reason a fold disables the durable path further down.
        durableCompaction = undefined;
        segmentStart = latestParts.length;
      }
    }

    // Between-step compaction. Checked after tool results and tool-produced
    // images are folded in, before the next assistant response — the point at
    // which the prompt is at its largest. `anchorTokens` is the exact prompt
    // size of the step just run (it already includes system prompt and tool
    // schemas), so only the messages appended since need estimating.
    if (compaction) {
      let foldedDurably = false;
      if (durableCompaction) {
        const appendedChars = measureModelMessagesChars(
          modelMessages.slice(promptMessageCount),
        );
        const estimatedTokens =
          stepInputTokens + stepOutputTokens + estimateCharsToTokens(appendedChars);
        if (exceedsBudget(estimatedTokens, compaction.contextWindow, compaction.reserveTokens)) {
          const result = await durableCompaction({ step, tokensBefore: estimatedTokens });
          if (result) {
            // Rebuild the stored prefix from the durable projection and keep the
            // live tail (this turn's tool calls/results and injected images).
            const tail = modelMessages.slice(turnTailStart);
            const converted = await convertToModelMessages(result.uiMessages, {
              tools: conversionTools ?? tools,
              ignoreIncompleteToolCalls: true,
            });
            // The rebuilt prefix is stored history, so it gets the same
            // projection as the turn's first request: images in it are re-read
            // from their references and placed for this protocol.
            const prefix = imageContext
              ? await projectPromptImages({ ...imageContext, messages: converted, signal })
              : converted;
            modelMessages = [...prefix, ...tail];
            turnTailStart = prefix.length;
            priorSummary = result.priorSummary;
            summaryMessageCount = result.priorSummary ? 1 : 0;
            foldedDurably = true;
          }
        }
      }

      // Fall back to the in-memory fold when there is no durable owner, or when
      // the durable one found nothing old enough to summarize.
      if (!foldedDurably) {
        const compacted = await compactWireMessages({
          messages: modelMessages,
          request,
          signal,
          config: { ...compaction, priorSummary, summaryMessageCount },
          anchorTokens: stepInputTokens + stepOutputTokens,
          appendedChars: measureModelMessagesChars(
            modelMessages.slice(promptMessageCount),
          ),
          ...(onCompaction ? { onEvent: onCompaction } : {}),
        });
        if (compacted) {
          modelMessages = compacted.messages;
          priorSummary = compacted.summary;
          summaryMessageCount = 1;
          turnTailStart = 0;
          // The in-memory fold rewrote the whole prompt (prefix *and* tail).
          // A later durable rebuild would append a second copy of the tail.
          durableCompaction = undefined;
        }
      }
    }

    // Checkpoint *after* projection and any compaction, so the snapshot is
    // byte-for-byte the prompt the next iteration is about to send. Emitted only
    // when the loop continues, which makes "a checkpoint exists" mean "work
    // remains". The parts are the live segment's: earlier segments are already
    // stored, so replaying them would duplicate them in the transcript.
    onStepComplete?.({
      modelMessages: [...modelMessages],
      parts: segmentParts(),
    });
  }

  // Falling out of the loop means the cap ran out with tool calls still pending.
  // Every other way to leave it returns from inside, so this cannot be reached
  // by a turn the model actually finished.
  return { parts: segmentParts(), stoppedReason: 'step-limit', usage: buildUsage() };
}

/**
 * Convert one queued user message into wire messages.
 *
 * It goes through the same `convertToModelMessages` path the first user turn
 * took — with the same tool set — so an image attachment becomes exactly the
 * file part it would have been had the message been sent normally.
 */
async function convertQueuedInput(
  input: QueuedUserInput,
  tools: ToolSet,
): Promise<ModelMessage[]> {
  const message: UIMessage = {
    id: input.id,
    role: 'user',
    parts: buildUserParts(input) as UIMessage['parts'],
  };
  return convertToModelMessages([message], { tools, ignoreIncompleteToolCalls: true });
}

export function isAbort(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}