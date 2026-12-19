/**
 * Provider runtime — the one place a stored provider config becomes an AI SDK
 * model with its request options.
 *
 * Extracted from `lib/ai/chat.ts` so modules that only need a model handle (OCR, the
 * summarizer) do not depend on the agent loop and its tool registry. The
 * provider-specific quirks live here: base URL resolution, OpenCode session
 * headers, reasoning effort translation, the Responses API's `store: false`, and
 * Gemini's `includeThoughts`.
 */

import type { LanguageModel, ProviderMetadata } from 'ai';
import type { ModelConfig, ProviderConfig } from '@/types';
import {
  isOpenCodeVendor,
  normalizeProviderType,
  resolveBaseUrl,
  resolveProviderSessionHeader,
} from '@/lib/ai/provider-type';
import { OPENCODE_CLIENT } from '@/lib/ai/opencode';
import {
  resolveReasoningEffort,
  type UnifiedReasoningEffort,
} from '@/lib/ai/reasoning-effort';
import { normalizeMaxOutputTokens } from '@/lib/ai/max-output-tokens';

/**
 * A model plus the provider-specific request options it needs.
 *
 * `providerOptions` is not cosmetic here, in either protocol that uses it:
 * - Responses: with the SDK default `store: true` and no `previousResponseId`,
 *   prior assistant/reasoning parts are replayed as
 *   `{ type: 'item_reference', id }`, which requires the server to still hold
 *   those items. Forcing `store: false` makes the SDK inline the real content
 *   (and auto-request `reasoning.encrypted_content`) instead.
 * - Google: the thinking *level* comes from the unified `reasoning` setting, but
 *   the thought summary only comes back when `thinkingConfig.includeThoughts` is
 *   set — otherwise the reasoning block every other protocol shows would stay
 *   empty on Gemini.
 */
interface ResolvedModel {
  model: LanguageModel;
  /** `ProviderMetadata` is the request-side provider options bag in ai v7. */
  providerOptions?: ProviderMetadata;
  /**
   * The unified reasoning level for this request, or `undefined` to leave the
   * setting off entirely.
   *
   * Every level reaches this field rather than provider options: the SDK's own
   * provider adapter translates it per model, including corrections we could not
   * make ourselves, such as Anthropic turning `high` into `output_config.effort`
   * on models that support it and into a derived `thinking.budget_tokens` on
   * models that do not, using a capability table we have no access to.
   */
  reasoning?: UnifiedReasoningEffort;
  /**
   * The model's declared output budget, already normalized.
   *
   * Carried here so every request to a model — the turn, a compaction summary,
   * OCR — reads it from one place instead of each call site remembering to copy
   * it off `ModelConfig`.
   */
  maxOutputTokens?: number;
  /**
   * Whether thinking has to be recovered from raw provider chunks.
   *
   * True for the Chat-Completions shape: `@ai-sdk/openai`'s parser drops
   * `reasoning_content` / `reasoning` deltas that compatible gateways stream,
   * so `lib/gateway-reasoning.ts` rewrites them back into `reasoning` parts.
   * Absent for protocols that already map thinking themselves (Anthropic,
   * Google, the Responses API).
   */
  rawReasoning?: boolean;
  /**
   * Whether streamed tool arguments have to be recovered from raw chunks.
   *
   * True for the Responses shape: `@ai-sdk/open-responses` accumulates
   * `function_call_arguments.delta` internally but emits no `tool-input-start`
   * or `tool-input-delta` parts, so a long call (notably `file_write`) has no
   * card until completion. `lib/ai/responses-tool-input.ts` reconstructs those
   * parts from the raw Responses events. Absent for protocols whose adapters
   * already forward tool-input deltas.
   */
  rawToolInput?: boolean;
}

/**
 * The SDK-facing request options for a resolved model.
 *
 * Every request to a model starts with these keys and nothing else: provider
 * options (Responses `store: false`, Gemini thought summaries), the unified
 * reasoning level and the declared output budget. Spread it —
 * `generateText({ ...modelRequest(resolved), system, prompt })` — so a call
 * site cannot forget one field; OCR used to read only `model` and silently
 * dropped `store: false`, which made the provider keep the user's image.
 *
 * `rawReasoning` and `rawToolInput` are ours, not the SDK's, so they stay on
 * the resolved model and are passed to `runAgentLoop` explicitly.
 */
export interface ModelRequest {
  model: LanguageModel;
  providerOptions?: ProviderMetadata;
  /**
   * Unified reasoning level for the request. Omitted when absent, which is what
   * a model left on the provider default resolves to — and also what a level
   * only some providers can spell resolves to; that one travels in
   * `providerOptions` instead.
   */
  reasoning?: UnifiedReasoningEffort;
  /**
   * Per-response output budget, sent as `max_output_tokens`. Absent leaves the
   * field off the request so the provider's default applies.
   */
  maxOutputTokens?: number;
}

export function modelRequest({ model, providerOptions, reasoning, maxOutputTokens }: ResolvedModel): ModelRequest {
  return {
    model,
    ...(providerOptions ? { providerOptions } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
}

/**
 * The provider adapters are loaded on demand.
 *
 * They used to be four static imports, which put every vendor SDK — OpenAI,
 * Google, Anthropic and the Responses client, ~1 MB rendered — on the side
 * panel's startup path even though a user configures one provider and only
 * needs it when a turn starts. Each `import()` below becomes its own chunk and
 * is fetched when `createProvider` actually builds that provider.
 *
 * The function is async for that reason alone; call sites already run inside
 * async turn/compaction/OCR paths.
 */
export async function createProvider(
  provider: ProviderConfig,
  model: ModelConfig,
  /**
   * Session identifier for vendors that route per conversation.
   *
   * OpenCode consumes it as `x-opencode-session`, CommandCode as
   * `CommandCode-Session-Id`, and a custom endpoint as whatever header the
   * provider configured. Callers not tied to a conversation (OCR) may omit it,
   * which leaves the header off rather than fabricating one.
   */
  options?: { sessionId?: string },
): Promise<ResolvedModel> {
  const type = normalizeProviderType(provider.type);
  const effort = resolveReasoningEffort(model.reasoningEffort);
  const reasoning = effort ? { reasoning: effort } : {};
  const maxOutputTokens = normalizeMaxOutputTokens(model.maxOutputTokens);
  const budget = maxOutputTokens !== undefined ? { maxOutputTokens } : {};
  const baseUrl = resolveBaseUrl(provider);
  // Vendor extras are attached here rather than at each call site: every wire
  // protocol a provider serves needs the same headers, and forgetting one on a
  // branch is exactly how a session header goes missing.
  const sessionHeader = resolveProviderSessionHeader(provider);
  const extraHeaders: Record<string, string> = {
    ...(isOpenCodeVendor(provider) ? { 'x-opencode-client': OPENCODE_CLIENT } : {}),
    ...(sessionHeader && options?.sessionId ? { [sessionHeader]: options.sessionId } : {}),
  };
  const headers = Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined;

  if (type === 'anthropic') {
    const { createAnthropic } = await import('@ai-sdk/anthropic');
    const anthropic = createAnthropic({
      apiKey: provider.apiKey,
      ...(baseUrl ? { baseURL: baseUrl } : {}),
      ...(headers ? { headers } : {}),
    });
    return {
      model: anthropic(model.modelId),
      ...reasoning,
      ...budget,
    };
  }

  if (type === 'google') {
    const { createGoogleGenerativeAI } = await import('@ai-sdk/google');
    const google = createGoogleGenerativeAI({
      apiKey: provider.apiKey,
      ...(baseUrl ? { baseURL: baseUrl } : {}),
      ...(headers ? { headers } : {}),
    });
    return {
      model: google(model.modelId),
      // Gemini thinks silently: the budget/level reaches the request from the
      // unified `reasoning` setting, but the summary of those thoughts is only
      // returned when `includeThoughts` is asked for. Without it the UI would
      // show an empty reasoning block (or none) on every model that thinks —
      // the same visible-thinking parity Anthropic and OpenAI already have.
      // Sent only alongside an explicit level, because a model that cannot think
      // rejects the whole `thinkingConfig` field, which is the same reason the
      // level itself is omitted by default. The SDK derives the budget or level
      // from `reasoning` and merges these keys into the same object.
      ...(effort
        ? { providerOptions: { google: { thinkingConfig: { includeThoughts: true } } } }
        : {}),
      ...reasoning,
      ...budget,
    };
  }

  if (type === 'openai-responses') {
    const { createOpenResponses } = await import('@ai-sdk/open-responses');
    const openResponses = createOpenResponses({
      name: 'open-responses',
      url: `${baseUrl || 'https://api.openai.com/v1'}/responses`,
      apiKey: provider.apiKey,
      ...(headers ? { headers } : {}),
    });
    return {
      model: openResponses(model.modelId),
      rawToolInput: true,
      ...reasoning,
      providerOptions: {
        openai: { store: false },
      },
      ...budget,
    };
  }

  // `openai-chat` → /chat/completions, the portable shape every
  // "OpenAI compatible" gateway implements.
  const { createOpenAI } = await import('@ai-sdk/openai');
  const openai = createOpenAI({
    apiKey: provider.apiKey,
    baseURL: baseUrl || 'https://api.openai.com/v1',
    ...(headers ? { headers } : {}),
  });
  return {
    model: openai.chat(model.modelId),
    rawReasoning: true,
    ...reasoning,
    ...budget,
  };
}
