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
} from '@/lib/ai/provider-type';
import { openCodeHeaders } from '@/lib/ai/opencode';
import {
  resolveReasoningEffort,
  type UnifiedReasoningEffort,
} from '@/lib/ai/reasoning-effort';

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
   * Whether thinking has to be recovered from raw provider chunks.
   *
   * True for the Chat-Completions shape: `@ai-sdk/openai`'s parser drops
   * `reasoning_content` / `reasoning` deltas that compatible gateways stream,
   * so `lib/gateway-reasoning.ts` rewrites them back into `reasoning` parts.
   * Absent for protocols that already map thinking themselves (Anthropic,
   * Google, the Responses API).
   */
  rawReasoning?: boolean;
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
   * Only OpenCode consumes it today, as the `x-opencode-session` header. Callers
   * that are not tied to a conversation (OCR) may omit it, which leaves the
   * header off rather than fabricating one.
   */
  options?: { sessionId?: string },
): Promise<ResolvedModel> {
  const type = normalizeProviderType(provider.type);
  const effort = resolveReasoningEffort(model.reasoningEffort);
  const reasoning = effort ? { reasoning: effort } : {};
  const baseUrl = resolveBaseUrl(provider);
  // Vendor extras are attached here rather than at each call site: every wire
  // protocol OpenCode serves needs the same two headers, and forgetting one on
  // a branch is exactly how the session header went missing before.
  const headers = isOpenCodeVendor(provider) ? openCodeHeaders(options?.sessionId) : undefined;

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
      ...reasoning,
      providerOptions: {
        openai: { store: false },
      },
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
  };
}
