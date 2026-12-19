/**
 * The streaming entry point: one assistant turn, from UI messages to parts.
 *
 * This module is orchestration only. The loop lives in `./agent-loop`, the image
 * policy in `./prompt-images`, summary arithmetic in `./compaction-summary`.
 */

import { convertToModelMessages, type ToolSet, type UIMessage } from 'ai';
import type {
  ModelConfig,
  ProviderConfig,
  ChatMessagePart,
  QueuedUserInput,
  TokenUsageStats,
} from '@/types';
import { createProvider, modelRequest } from '@/lib/ai/provider-runtime';
import { resolveReasoningEffort } from '@/lib/ai/reasoning-effort';
import { toError } from '@/lib/ai/provider-error';
import type { CompactionEvent } from '@/lib/ai/compaction';
import type { StepMetrics } from '@/lib/ai/step-metrics';
import { normalizeProviderType, resolveBaseUrl, resolveProviderSessionId } from '@/lib/ai/provider-type';
import {
  canConsumeImages,
  filterToolsByImageCapability,
  visionEnabled,
} from '@/lib/ai/image-capability';
import { resolveImageSupport } from '@/lib/ai/image-support';
import { resizeImage } from '@/lib/ai/image-resize';
import {
  projectPromptImages,
  type ImageProjectionContext,
  type PromptImageSource,
} from '@/lib/ai/prompt-images';
import { toolImagePlacement } from '@/lib/ai/wire-profile';
import { mcpRegistry } from '@/lib/mcp';
import { buildShellToolSet } from '@/lib/shell/tool';
import type { ShellEngine } from '@/lib/shell/engine';
import { buildConversionToolSet } from '@/lib/tools/catalog';
import { DEFAULT_MAX_STEPS } from '@/lib/settings/max-steps';
import { runAgentLoop, isAbort, type AgentLoopCheckpoint, type StopReason } from './agent-loop';
import type { StepCompactionRequest, StepCompactionResult } from './compaction-summary';


/**
 * A resumable snapshot of an interrupted `chatStream` run.
 *
 * `modelMessages` bypasses `convertToModelMessages`, so it is only valid for the
 * exact conversation and provider/model that produced it — the wire shape of
 * tool calls differs per provider. `fingerprint` carries that identity so a
 * stale snapshot (e.g. the user switched models before retrying) is discarded
 * rather than sent to an incompatible endpoint.
 */
export interface ResumeState extends AgentLoopCheckpoint {
  fingerprint: string;
}

/**
 * Identity a `ResumeState` must match to be safely replayed.
 */
export function resumeFingerprint({
  conversationId,
  provider,
  model,
  messageCount,
  ocrAvailable = false,
  shellEngine = 'just-bash',
  compaction,
}: {
  conversationId: string;
  provider: ProviderConfig;
  model: ModelConfig;
  /** Guards against replaying onto a conversation that has since grown. */
  messageCount: number;
  /**
   * Whether OCR is available (enabled + configured). Part of the identity for
   * the same reason vision is: it decides whether image-producing tools such as
   * `page_screenshot` are in the tool set, so a checkpoint taken with OCR on
   * must not be resumed after it is turned off (and vice versa).
   */
  ocrAvailable?: boolean;
  /**
   * Which backend executes `sh`. Part of the identity: the tool surface is the
   * same either way, but a call issued to one interpreter must not be replayed
   * into the other.
   */
  shellEngine?: ShellEngine;
  /**
   * Durable compaction boundary, if one exists. A checkpoint's `modelMessages`
   * were shaped by whether a summary was prepended and where the transcript was
   * cut, so a boundary change must invalidate the snapshot even when the stored
   * message count is unchanged.
   */
  compaction?: { firstKeptMessageId: string; createdAt: number };
}): string {
  return [
    conversationId,
    provider.id,
    normalizeProviderType(provider.type),
    // The *resolved* URL, so a vendor whose URL is derived (OpenCode) is still
    // distinguishable from one left on its SDK default.
    resolveBaseUrl(provider) ?? '',
    model.modelId,
    // Part of the identity for the same reason `modelId` is: the effort changes
    // the request a checkpoint would be replayed into, and on Anthropic it even
    // decides whether thinking blocks are present at all — so a snapshot taken
    // under one level must not be resumed under another.
    resolveReasoningEffort(model.reasoningEffort) ?? '',
    // Vision capability changes how images are projected into the prompt, so a
    // checkpoint taken under a vision model must not be resumed under a non-vision
    // one (which would carry raw image data the model cannot parse).
    visionEnabled(model) ? 'v1' : 'v0',
    // OCR availability changes which tools are exposed, so a checkpoint taken
    // under one OCR state must not be replayed under another.
    ocrAvailable ? 'ocr1' : 'ocr0',
    // Same reasoning: the backend decides what `sh` calls actually run on.
    `shell:${shellEngine}`,
    messageCount,
    compaction ? `c:${compaction.firstKeptMessageId}:${compaction.createdAt}` : 'c:none',
  ].join('\u0000');
}

// ---------------------------------------------------------------------------
// Context compaction
// ---------------------------------------------------------------------------

/**
 * Automatic compaction configuration for a single `chatStream` run.
 *
 * `priorSummary` / `summaryMessageCount` describe a durable checkpoint that is
 * already part of `messages` (produced by `projectConversation`), so an
 * in-loop compaction merges new history into it instead of re-summarizing it.
 */
export interface ChatCompactionOptions {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  /** Durable summary already prepended to `messages`, when one exists. */
  priorSummary?: string;
  /** Leading UI messages occupied by the injected summary (0 or 1). */
  summaryMessageCount?: number;
}

export interface ChatStreamOptions {
  provider: ProviderConfig;
  model: ModelConfig;
  /**
   * Resolves image payloads that are references rather than bytes.
   *
   * Stored tool images live in the conversation's blob store, so replaying one in
   * a later turn needs a reader. Injected by the caller (the turn host) to keep
   * this module free of the conversation database; without it, a stored image
   * degrades to text.
   */
  imageSource?: PromptImageSource;
  /**
   * Conversation history as UI messages. Converted to the model prompt inside
   * `chatStream` so the exact same tool set drives both the conversion and the
   * request (see `enableTools`).
   */
  messages: UIMessage[];
  /** Optional system instructions prepended to the prompt. */
  system?: string;
  /**
   * Volatile per-turn facts (clock, active tab), appended to the newest user
   * message instead of the system prompt so the cached prefix stays intact.
   */
  runtimeContext?: string;
  /**
   * Called on every stream update with the full, ordered part list of the
   * assistant message. Text and tool parts arrive interleaved in the order the
   * model produced them.
   */
  onUpdate: (parts: ChatMessagePart[]) => void;
  onFinish: (parts: ChatMessagePart[], stoppedReason: StopReason, usage?: TokenUsageStats) => void;
  onError: (error: Error) => void;
  signal?: AbortSignal;
  /** Whether to include MCP tools in this request */
  enableTools?: boolean;
  /** Conversation ID for the current stream (passed to tools for file association) */
  conversationId?: string;
  /**
   * Default target tab for the tools of this stream.
   *
   * Only set when the side panel is tab-scoped: page tools then act on the tab
   * the conversation belongs to instead of whichever tab is active by the time
   * the model reaches for one.
   */
  tabId?: number;
  /**
   * Cap on tool-loop steps for this turn. `0` (the default) means no cap. Read
   * from the user's UI settings per turn, so changing it takes effect on the
   * next message rather than on the next reload. See `lib/max-steps.ts`.
   */
  maxSteps?: number;
  /**
   * Which backend executes `sh`. Defaults to the shipped in-process
   * interpreter; the VM answers only where this context can host it.
   */
  shellEngine?: ShellEngine;
  /**
   * Resume an interrupted run from its last completed step instead of replaying
   * the whole conversation. Ignored when the fingerprint does not match.
   */
  resume?: ResumeState;
  /** Emits a resume checkpoint after every completed step. */
  onStepComplete?: (checkpoint: AgentLoopCheckpoint) => void;
  /** Called after each step with the cumulative token usage so far. */
  onUsage?: (usage: TokenUsageStats, processedPartCount: number) => void;
  /**
   * Live timing of the step currently streaming, emitted on the first output
   * chunk and then at most every {@link LIVE_METRICS_INTERVAL_MS}, plus once
   * with the provider-exact value when the step ends. See `lib/step-metrics.ts`
   * for why the live value is an estimate over cumulative characters.
   */
  onMetrics?: (metrics: StepMetrics) => void;
  /**
   * Automatic compaction between tool steps. When omitted (or disabled) the
   * loop keeps whatever prompt it was given, which is the historical behaviour.
   */
  compaction?: ChatCompactionOptions;
  /**
   * Raised while the loop folds history into a summary between steps. Lets the
   * UI show the call instead of appearing to stall mid-tool-loop.
   */
  onCompaction?: (event: CompactionEvent) => void;
  /**
   * Take the user messages composed while this run was streaming.
   *
   * Called at every step boundary the loop is going to continue past — after
   * the step's tool results are folded into the prompt, before the next model
   * request — so a message lands exactly where the user meant it: after the
   * tools it was reacting to. Whatever is returned is delivered immediately.
   *
   * Nothing is pulled once the model has stopped calling tools (the turn is
   * over) or the step cap is reached: the turn owner sends the queue as its own
   * turn in the first case, and keeps it for one in the second.
   */
  pullQueuedInput?: () => QueuedUserInput[];
  /**
   * Called once per delivered message, after it was appended to the prompt and
   * before the segments are advanced.
   *
   * This is the durability hook: everything streamed so far belongs to an
   * assistant message that is now closed, and the caller is the only place that
   * can write that to the transcript. Awaiting it keeps storage ahead of the
   * next request.
   */
  onInputInjected?: (input: QueuedUserInput) => Promise<void> | void;
  /**
   * Durable between-step compaction. When provided, the store folds the stored
   * transcript and hands back the projection; the loop keeps the current turn's
   * wire messages as a tail. Resumed runs pass nothing: their prompt is a
   * snapshot, not a projection that can be rebuilt.
   */
  onCompactBeforeStep?: (request: StepCompactionRequest) => Promise<StepCompactionResult | null>;
  /**
   * The request as it will be sent: the assembled system prompt and the tool
   * names declared to the model.
   *
   * A turn derives both per request and stores neither, so this is the only
   * place either can be observed. The debug view records it; it is called once
   * per request, not per step.
   */
  onRequest?: (request: { system?: string; tools: string[] }) => void;
}

/**
 * The whole instruction payload for the debug view.
 *
 * The runtime context rides the newest user message on the wire, but the debug
 * page shows the system prompt as one entry; keeping them together there is what
 * lets a prompt regression stay visible to a human.
 */
function diagnosticSystem(
  system: string | undefined,
  runtimeContext: string | undefined,
): string | undefined {
  const text = runtimeContext?.trim();
  if (!system) return text;
  return text ? `${system}\n\n${text}` : system;
}

export async function chatStream({
  provider,
  model,
  messages,
  system,
  runtimeContext,
  onUpdate,
  onFinish,
  onError,
  signal,
  enableTools = true,
  imageSource,
  conversationId,
  tabId,
  maxSteps = DEFAULT_MAX_STEPS,
  shellEngine = 'just-bash',
  resume,
  onStepComplete,
  onUsage,
  onMetrics,
  compaction,
  onCompaction,
  onCompactBeforeStep,
  pullQueuedInput,
  onInputInjected,
  onRequest,
}: ChatStreamOptions) {
  // Seed with the resumed parts so an abort or a second failure still reports
  // everything streamed across attempts, not just the current one.
  let latestParts: ChatMessagePart[] = resume ? [...resume.parts] : [];
  // `readUIMessageStream` reports errors via its `onError` callback and then
  // closes the stream normally, so guard the terminal callbacks to make sure
  // exactly one of onFinish/onError runs (otherwise the message is saved twice).
  let settled = false;

  const finishOnce = (parts: ChatMessagePart[], stoppedReason: StopReason, usage?: TokenUsageStats) => {
    if (settled) return;
    settled = true;
    onFinish(parts, stoppedReason, usage);
  };

  const failOnce = (error: unknown) => {
    if (settled) return;
    settled = true;
    onError(toError(error));
  };

  try {
    // A session id the vendor can route on must be derived before the model is
    // built, because it rides the transport headers rather than the body.
    const sessionId = await resolveProviderSessionId(provider, conversationId);
    const resolved = await createProvider(provider, model, { sessionId });

    // One resolution of "what can this model do with an image", shared by the
    // tool surface and every projection of this turn. The placement is the
    // protocol's answer and rides beside it rather than inside it: a model can
    // see images while the wire it speaks cannot carry one inside a tool result.
    const support = await resolveImageSupport(model);
    const imageContext: ImageProjectionContext = {
      capability: support.capability,
      placement: toolImagePlacement(normalizeProviderType(provider.type)),
      // Providers reject an oversize image for the whole request, so an image
      // over the budget is scaled rather than dropped. The implementation
      // answers `null` where the browser APIs it needs are missing, which leaves
      // the text fallback in charge.
      resize: resizeImage,
      ...(imageSource ? { source: imageSource } : {}),
      ...(support.describe ? { describe: support.describe } : {}),
    };

    // Gather tools from all connected MCP servers (with stream-specific context).
    // A non-vision model keeps image-only tools only when OCR can translate what
    // they return; the tools declare that themselves (`metadata.outputs`).
    const allTools: ToolSet = enableTools
      ? filterToolsByImageCapability(
          mcpRegistry.getAllAITools({
            ...(conversationId ? { conversationId } : {}),
            ...(tabId !== undefined ? { tabId } : {}),
          }),
          support.capability,
        )
      : {};
    const canViewImages = canConsumeImages(support.capability);

    // The shell is the tool surface: four tools instead of one per capability,
    // with every MCP server reachable through `mcp` inside `sh`.
    const tools: ToolSet = enableTools
      ? buildShellToolSet(
          allTools,
          {
            ...(conversationId ? { conversationId } : {}),
            ...(tabId !== undefined ? { tabId } : {}),
            canViewImages,
          },
          shellEngine,
        )
      : {};

    // History conversion is a different dependency: it needs every tool's
    // declaration so a call written by a server that is now disconnected still
    // converts instead of collapsing to "tool no longer available". Descriptors carry no executor, so this neither loads the shell
    // runtime nor advertises a tool to the model.
    const conversionTools: ToolSet = buildConversionToolSet();
    const trimmedSystem = system?.trim();

    // Resuming replays the checkpoint verbatim — it is already a projected model
    // prompt, images included. Everything else is converted from the transcript.
    let modelMessages = resume
      ? resume.modelMessages
      : await convertToModelMessages(messages, {
          tools: conversionTools,
          // A tool call left dangling by an aborted stream would otherwise throw.
          ignoreIncompleteToolCalls: true,
        });

    // One pass over the whole prompt: normalise every image, move tool images to
    // where this protocol can carry them, and replace what this model cannot
    // consume. This is the one place the retention window is decided — a
    // resumed checkpoint already went through it, so re-deriving it there would
    // only move the boundary.
    modelMessages = await projectPromptImages({
      ...imageContext,
      messages: modelMessages,
      signal,
      ...(resume ? { applyHistoryWindow: false } : {}),
    });

    // The one point where the assembled prompt and the declared tool names are
    // both final. Diagnostics only: nothing downstream reads this back.
    onRequest?.({
      system: diagnosticSystem(trimmedSystem, runtimeContext),
      tools: Object.keys(tools),
    });

    const { parts, stoppedReason, usage } = await runAgentLoop({
      ...modelRequest(resolved),
      gatewayReasoning: resolved.rawReasoning,
      rawToolInput: resolved.rawToolInput,
      tools,
      system: trimmedSystem,
      messages: modelMessages,
      ...(runtimeContext ? { runtimeContext } : {}),
      initialParts: resume?.parts,
      maxSteps,
      conversionTools,
      imageContext,
      signal,
      compaction:
        compaction?.enabled && (model.contextWindow ?? 0) > 0
          ? {
              contextWindow: model.contextWindow!,
              reserveTokens: compaction.reserveTokens,
              keepRecentTokens: compaction.keepRecentTokens,
              ...(compaction.priorSummary ? { priorSummary: compaction.priorSummary } : {}),
              summaryMessageCount: compaction.summaryMessageCount ?? 0,
            }
          : undefined,
      onUpdate: (updatedParts) => {
        latestParts = updatedParts;
        onUpdate(updatedParts);
      },
      onError: failOnce,
      onStepComplete,
      onUsage,
      onMetrics,
      onCompaction,
      pullQueuedInput,
      onInputInjected,
      // A resume prompt is a one-off snapshot, not a projection that can be
      // rebuilt from the stored transcript, so durable folding is disabled and
      // the in-memory fold takes over.
      ...(resume ? {} : { onCompactBeforeStep }),
    });
    latestParts = parts;

    finishOnce(latestParts, stoppedReason, usage);
  } catch (error) {
    if (isAbort(error)) {
      // Keep whatever was streamed before the user hit stop.
      finishOnce(latestParts, 'aborted');
      return;
    }
    failOnce(error);
  }
}

