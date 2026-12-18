import type {
  ModelConfig,
  ProviderConfig,
  ProviderType,
  ProviderVendor,
  StoredProviderType,
} from '@/types';
import {
  normalizeReasoningEffort,
} from '@/lib/ai/reasoning-effort';
import {
  OPENCODE_SESSION_HEADER,
  deriveOpenCodeSession,
  openCodeBaseUrl,
  openCodeCatalogOf,
  openCodeModelsUrl,
  type OpenCodeCatalog,
} from '@/lib/ai/opencode';
import {
  PROVIDER_TYPES,
  providerBrandById,
  providerBrandEndpoints,
  providerBrandIdOfUrl,
  providerBrandProtocols,
  providerDefaultBaseUrl,
  providerEndpointListsModels,
} from '@/lib/ai/provider-endpoints';
import { magpieBaseUrl } from '@/lib/ai/magpie';
import {
  COMMANDCODE_SESSION_HEADER,
  commandCodeBaseUrl,
  deriveCommandCodeSession,
} from '@/lib/ai/commandcode';
import { normalizeContextWindow } from '@/lib/ai/context-window';
import { normalizeMaxOutputTokens } from '@/lib/ai/max-output-tokens';
import { sha256Hex } from '@/lib/shared/hash';

export { PROVIDER_TYPES };

/** Printable HTTP header name, no whitespace or separators. */
const SESSION_HEADER_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Bounded so a pasted value cannot turn every request header into noise. */
const MAX_SESSION_HEADER_LENGTH = 256;

/** Salt mixed into the generic session hash; de-identification, not secrecy. */
const GENERIC_SESSION_SALT = 'lumo.session.v1';

/**
 * Normalise a user-supplied session header name.
 *
 * Returns `undefined` for absent, blank, over-long or syntactically invalid
 * values so hand-edited imports cannot inject whitespace or header separators
 * into a request. Callers that validate a form field distinguish "blank" from
 * "invalid" before calling this.
 */
export function normalizeSessionHeader(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const header = value.trim();
  if (!header || header.length > MAX_SESSION_HEADER_LENGTH) return undefined;
  return SESSION_HEADER_PATTERN.test(header) ? header : undefined;
}

/** Whether a vendor supplies its own fixed session header. */
export function hasBuiltInSessionHeader(vendor: ProviderVendor | undefined): boolean {
  const normalized = normalizeProviderVendor(vendor);
  return normalized === 'opencode' || normalized === 'commandcode';
}

/** i18n key suffix under `options.models.providerTypes` for each type. */
export const PROVIDER_TYPE_I18N_KEY: Record<ProviderType, string> = {
  anthropic: 'anthropic',
  google: 'google',
  'openai-chat': 'openaiChat',
  'openai-responses': 'openaiResponses',
};

/**
 * Map a persisted vendor onto a current one.
 *
 * `undefined` is preserved rather than materialised to `'custom'`, for the same
 * reason `reasoningEffort` is: an absent field already *means* "custom", so
 * writing it back would rewrite every provider stored before this dimension
 * existed and hand React a fresh identity for every row on each read.
 * Anything unrecognised degrades to `'custom'` — a value from a build that
 * knows a vendor this one doesn't must not be forwarded as if it were known.
 */
export function normalizeProviderVendor(
  vendor: string | undefined,
): ProviderVendor | undefined {
  if (vendor === undefined) return undefined;
  return vendor === 'opencode' || vendor === 'commandcode' || vendor === 'magpie'
    ? vendor
    : 'custom';
}

/**
 * Map a persisted provider type onto a current one.
 *
 * Legacy `openai-compatible` configs pointed at arbitrary gateways but were
 * actually dispatched to the OpenAI Responses API, which those gateways do not
 * implement. They are migrated to `openai-chat` (`/chat/completions`), which is
 * what the label promised and what such gateways actually serve.
 */
export function normalizeProviderType(type: StoredProviderType | undefined): ProviderType {
  if (type === 'openai-compatible' || type === undefined) return 'openai-chat';
  return type;
}

/**
 * Map a persisted brand id onto a current one.
 *
 * Unlike the vendor, a brand is stored so the form can keep the provider the
 * user picked instead of re-deriving it from the URL every time. Unknown ids
 * (a config from a build that lists a brand this one does not) degrade to
 * `'custom'`, which is the only brand that claims nothing about the endpoint.
 */
function normalizeProviderBrand(brand: string | undefined): string | undefined {
  if (brand === undefined) return undefined;
  return providerBrandById(brand)?.id ?? 'custom';
}

/**
 * Read a stored model with its reasoning effort migrated to a current value.
 *
 * An absent field is left absent: it already *means* "provider default", and
 * materialising that on read would rewrite every model stored before the
 * setting existed. Only a present value can be stale — a level written by a
 * build that knows one this doesn't, which must not be forwarded to the API,
 * where it would fail the whole request rather than degrade.
 *
 * Returns the same object when nothing changed, so an ordinary read does not
 * hand React a fresh identity for every row.
 */
export function normalizeModel(model: ModelConfig): ModelConfig {
  let next = model;
  if (next.reasoningEffort !== undefined) {
    const reasoningEffort = normalizeReasoningEffort(next.reasoningEffort);
    if (reasoningEffort !== next.reasoningEffort) next = { ...next, reasoningEffort };
  }
  // A present-but-invalid window (a hand-edited export) is dropped to
  // `undefined` rather than clamped, so the ring hides instead of dividing by a
  // number the user never entered. An absent field stays absent, like
  // `reasoningEffort`: materialising it would hand React a fresh identity for
  // every model stored before this field existed.
  if (next.contextWindow !== undefined) {
    const contextWindow = normalizeContextWindow(next.contextWindow);
    if (contextWindow !== next.contextWindow) next = { ...next, contextWindow };
  }
  // Same rule for the output budget: a hand-edited export must not send a
  // value the provider would reject, or one so small every reply is cut short.
  if (next.maxOutputTokens !== undefined) {
    const maxOutputTokens = normalizeMaxOutputTokens(next.maxOutputTokens);
    if (maxOutputTokens !== next.maxOutputTokens) next = { ...next, maxOutputTokens };
  }
  return next;
}

/**
 * Read a stored provider with its vendor, type and models migrated.
 *
 * A missing brand is *left missing*: `providerBrandIdOf` derives one from the
 * URL whenever the form or a card needs it, so a plain read does not rewrite a
 * config the user never edited (and does not hand React a new identity for
 * every row). The dialog writes the brand the first time the provider is saved,
 * after which it is stored state and the URL is never asked again.
 */
export function normalizeProvider(provider: ProviderConfig): ProviderConfig {
  const type = normalizeProviderType(provider.type as StoredProviderType);
  const vendor = normalizeProviderVendor(provider.vendor);
  const brand = normalizeProviderBrand(provider.brand);
  // A built-in vendor's fixed header always wins, so a stale custom value is
  // dropped rather than left in storage to resurface if the brand is edited.
  const sessionHeader = hasBuiltInSessionHeader(vendor)
    ? undefined
    : normalizeSessionHeader(provider.sessionHeader);
  const sessionHeaderChanged = sessionHeader !== provider.sessionHeader;
  // Tolerate a `models`-less object rather than throwing: this also runs on
  // imported config files, which are not guaranteed to be well-formed.
  const models = Array.isArray(provider.models) ? provider.models.map(normalizeModel) : undefined;
  const modelsChanged = models?.some((model, i) => model !== provider.models[i]) ?? false;
  if (
    type === provider.type &&
    vendor === provider.vendor &&
    brand === provider.brand &&
    !sessionHeaderChanged &&
    !modelsChanged
  ) {
    return provider;
  }
  return {
    ...provider,
    type,
    ...(vendor !== provider.vendor ? { vendor } : {}),
    ...(brand !== provider.brand ? { brand } : {}),
    ...(sessionHeaderChanged ? { sessionHeader } : {}),
    ...(modelsChanged ? { models: models! } : {}),
  };
}

/** Whether the provider is an OpenCode endpoint that needs its vendor extras. */
export function isOpenCodeVendor(provider: ProviderConfig): boolean {
  return provider.vendor === 'opencode';
}

/** Whether the provider is a CommandCode endpoint that needs its vendor extras. */
export function isCommandCodeVendor(provider: ProviderConfig): boolean {
  return provider.vendor === 'commandcode';
}

/**
 * The session header a provider should carry, if any.
 *
 * OpenCode and CommandCode have fixed vendor headers; every other endpoint uses
 * the user's configured name (normalised, so a bad import is ignored) and sends
 * nothing when it is absent. The form reads this same answer to show an
 * automatic or editable value.
 */
export function resolveProviderSessionHeader(input: {
  vendor?: ProviderVendor;
  sessionHeader?: string;
}): string | undefined {
  const vendor = normalizeProviderVendor(input.vendor);
  if (vendor === 'opencode') return OPENCODE_SESSION_HEADER;
  if (vendor === 'commandcode') return COMMANDCODE_SESSION_HEADER;
  return normalizeSessionHeader(input.sessionHeader);
}

/**
 * The minimum a provider must expose for its endpoint to be resolved.
 *
 * Narrower than `ProviderConfig` on purpose: the model dialog holds these three
 * fields on their own (there is no provider draft there), and a `ProviderConfig`
 * satisfies this structurally.
 */
interface ProviderEndpointInput {
  brand?: string;
  vendor?: ProviderVendor;
  type: ProviderType;
  baseUrl?: string;
}

function inputIsOpenCode(input: ProviderEndpointInput): boolean {
  return input.vendor === 'opencode';
}

/**
 * Default base URL for a known vendor, or `undefined` for a custom endpoint.
 *
 * OpenCode's differs per protocol; Magpie serves every protocol from one base.
 *
 * OpenCode falls back to the pay-as-you-go catalogue, not the subscription one:
 * this is what every provider stored before the subscription catalogue existed
 * already resolves to, and re-pointing those at a plan their key may not have
 * would break them silently. New providers are given an explicit URL instead
 * (see `providerBaseUrlOptions`), so this fallback only ever applies to rows
 * that never typed one.
 */
function vendorBaseUrl(vendor: ProviderVendor | undefined, type: ProviderType): string | undefined {
  switch (normalizeProviderVendor(vendor)) {
    case 'opencode':
      return openCodeBaseUrl(normalizeProviderType(type), 'zen');
    case 'commandcode':
      // CommandCode serves three protocols from one base, but not Google's.
      return type === 'google' ? undefined : commandCodeBaseUrl();
    case 'magpie':
      return magpieBaseUrl();
    default:
      return undefined;
  }
}

/**
 * One row of the provider form's address picker.
 *
 * The label is not localised here: `brand` and `variant` are proper nouns, and
 * `plan` names copy the form already ships translations for. Building the string
 * in `lib` would put the app's only user-facing language choice in a data table.
 */
interface ProviderBaseUrlChoice {
  /** The value written into the field. */
  url: string;
  /** Brand proper noun. */
  brand: string;
  /** Region/plan tag (`CN`, `AMS`, `SGP`) distinguishing same-brand rows. */
  variant?: string;
  /** Set for OpenCode, whose two rows are plans rather than brands. */
  plan?: OpenCodeCatalog;
}

/**
 * The addresses a brand offers for one protocol, in display order.
 *
 * Scoped by the brand picked above it: this is where its regions and plans live
 * (Xiaomi's four hosts, Z.AI's two, OpenCode's two catalogues). An empty list
 * means the brand has nothing to pick from — Custom and Magpie take a typed
 * address instead — never a fallback to another brand's rows.
 */
export function providerBaseUrlOptions(
  brandId: string,
  type: ProviderType,
): ProviderBaseUrlChoice[] {
  const brand = providerBrandById(brandId);
  if (!brand) return [];
  return providerBrandEndpoints(brand.id, type).map((endpoint) => ({
    url: endpoint.baseUrl,
    brand: brand.name,
    ...(endpoint.variant !== undefined ? { variant: endpoint.variant } : {}),
    ...(endpoint.plan !== undefined ? { plan: endpoint.plan } : {}),
  }));
}

/**
 * Which brand a draft currently is, as the provider picker's value.
 *
 * The stored brand wins; the vendor and the URL are only consulted for configs
 * that have no brand yet. That asymmetry is the point of the field: after the
 * user picks a provider, editing the protocol or pasting another address must
 * not move the provider to a different brand.
 */
export function providerBrandIdOf(input: {
  brand?: string;
  vendor?: ProviderVendor;
  type: ProviderType;
  baseUrl?: string;
}): string {
  const vendor = normalizeProviderVendor(input.vendor);
  // The vendors this project implements itself are behaviours, not brands the
  // URL can name, so they win over everything else.
  if (vendor === 'opencode') return 'opencode';
  if (vendor === 'commandcode') return 'commandcode';
  if (vendor === 'magpie') return 'magpie';

  const stored = providerBrandById(normalizeProviderBrand(input.brand));
  if (stored && (stored.freeform || providerBrandProtocols(stored.id).includes(input.type))) {
    return stored.id;
  }
  return providerBrandIdOfUrl(input.baseUrl, input.type) ?? 'custom';
}

/**
 * The catalogue a provider's URL points at, for a vendor that has more than one.
 *
 * `undefined` when the vendor has no catalogues or the URL is not recognisable
 * as one of them (a proxy, a self-hosted root spelled otherwise, a typed URL).
 */
export function providerBaseUrlCatalog(
  vendor: ProviderVendor | undefined,
  baseUrl: string | undefined,
): OpenCodeCatalog | undefined {
  if (!vendor || normalizeProviderVendor(vendor) !== 'opencode') return undefined;
  const url = baseUrl?.trim();
  return url ? openCodeCatalogOf(url) : undefined;
}

/**
 * The base URL a request should actually use, or `undefined` to let the SDK
 * apply its own default.
 *
 * Derived rather than required for a known vendor: OpenCode's path differs per
 * protocol, CommandCode's does not but still has a fixed official base, and
 * asking the user to type either is how the wrong one gets saved. A URL the
 * user did type always wins.
 */
export function resolveBaseUrl(input: ProviderEndpointInput): string | undefined {
  if (input.baseUrl?.trim()) return input.baseUrl.trim();
  return vendorBaseUrl(input.vendor, input.type);
}

/**
 * Where the provider's model list lives, or `undefined` when this provider has
 * no derivable one (the dialog then asks for the URL and key first).
 *
 * Only OpenCode has an endpoint that is not `${baseUrl}/models`; for everything
 * else the historical derivation is kept so existing gateways keep working.
 */
export function resolveModelsUrl(input: ProviderEndpointInput): string | undefined {
  if (inputIsOpenCode(input)) {
    // `resolveBaseUrl` always answers for OpenCode (it falls back to the
    // official origin), so there is no "no URL configured" case here.
    return openCodeModelsUrl(resolveBaseUrl(input)!);
  }
  // Resolved rather than typed so a known vendor's default (Magpie) is listed
  // too; for a custom endpoint this is exactly the URL the user entered.
  const base = resolveBaseUrl(input)?.replace(/\/+$/, '');
  return base ? (base.endsWith('/models') ? base : `${base}/models`) : undefined;
}

/**
 * A ready-to-send model-list request: where to fetch it, and the header that
 * authenticates it.
 *
 * The header is derived from the protocol rather than fixed to Bearer: Gemini
 * reads its list with the same `x-goog-api-key` its API takes, so a Bearer-only
 * fetch would fail on it with a 401 the dialog could not explain.
 */
interface ModelListRequest {
  url: string;
  headers: Record<string, string>;
}

/**
 * The request the model dialog should issue.
 *
 * `undefined` means no list URL can be derived at all — the same case
 * {@link resolveModelsUrl} answers — and the dialog reports that instead of
 * fetching a made-up endpoint.
 */
export function resolveModelListRequest(
  input: ProviderEndpointInput & { apiKey: string },
): ModelListRequest | undefined {
  const url = resolveModelsUrl(input);
  if (!url) return undefined;
  const apiKey = input.apiKey.trim();
  const type = normalizeProviderType(input.type);
  if (normalizeProviderVendor(input.vendor) === 'commandcode') {
    // CommandCode authenticates every route with a Bearer token, including the
    // model list on its Anthropic-compatible base.
    return { url, headers: { Authorization: `Bearer ${apiKey}` } };
  }
  if (type === 'google') {
    // Gemini pages its catalogue at 50 models unless told otherwise, so the
    // default request would succeed while hiding most of it. One page of 1000 is
    // the ceiling the API accepts, so a single request returns the whole list.
    return {
      url: `${url}${url.includes('?') ? '&' : '?'}pageSize=1000`,
      headers: { 'x-goog-api-key': apiKey },
    };
  }
  if (type === 'anthropic') {
    // Anthropic-compatible hosts disagree on how a list is authenticated:
    // OpenRouter and Fireworks take a Bearer token, MiniMax follows Anthropic's
    // own `x-api-key`. Both headers are sent because a host ignores the one it
    // does not read, and guessing wrong is a 401 the dialog could not explain.
    return {
      url,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
    };
  }
  return { url, headers: { Authorization: `Bearer ${apiKey}` } };
}

/**
 * Whether the model dialog offers to fetch the provider's model list.
 *
 * The fetch authenticates the way the protocol itself does, and every case here
 * has a header the endpoint accepts: OpenAI-protocol endpoints and the known
 * vendors take a Bearer token, and Gemini's list is read with the same
 * `x-goog-api-key` its API uses. The exceptions are stated in the endpoint
 * table rather than guessed from the protocol — the official Anthropic API and
 * Moonshot's Anthropic path publish no list this app can read — while the
 * third-party Anthropic-compatible hosts that do publish one keep their button.
 */
export function canFetchModels(input: ProviderEndpointInput): boolean {
  if (normalizeProviderType(input.type) === 'google') return true;
  const vendor = normalizeProviderVendor(input.vendor);
  if (vendor !== undefined && vendor !== 'custom') return true;
  if (isOpenAIProvider(input.type)) return true;
  return normalizeProviderType(input.type) === 'anthropic'
    ? providerEndpointListsModels(input.baseUrl, 'anthropic')
    : false;
}

/**
 * Placeholder for the provider's base URL field, aware of the brand.
 *
 * Only the freeform brands reach this with an empty field (Custom and Magpie);
 * for a picked brand the address is a list value. A Custom provider therefore
 * sees the protocol's first known address — the same value the picker would
 * write — rather than a second copy of an upstream default.
 */
export function providerBaseUrlPlaceholder(brandId: string, type: ProviderType): string {
  const protocol = normalizeProviderType(type);
  const brand = providerBrandById(brandId);
  return (
    vendorBaseUrl(brand?.vendor, protocol) ??
    providerBrandEndpoints(brand?.id ?? '', protocol)[0]?.baseUrl ??
    providerDefaultBaseUrl(protocol)
  );
}

/**
 * Session identifier to present, when the vendor routes per conversation.
 *
 * Returns `undefined` for every other vendor, so the header is simply absent
 * rather than empty. Without a conversation (OCR runs outside one) a stable
 * per-provider id is used instead of nothing: a vendor that keys routing on the
 * session should see one consistent identity, not a fresh one per request.
 */
export async function resolveProviderSessionId(
  provider: ProviderConfig,
  conversationId?: string,
  purpose?: 'compaction',
): Promise<string | undefined> {
  if (isOpenCodeVendor(provider)) {
    // OpenCode's one-off summary gets its own salted session so it never shares
    // routing or cache affinity with the live chat it describes.
    const seed = conversationId
      ? purpose
        ? `${conversationId}:${purpose}`
        : conversationId
      : `provider:${provider.id}`;
    return deriveOpenCodeSession(seed);
  }
  if (isCommandCodeVendor(provider)) {
    // CommandCode requires the same id on every request of one conversation,
    // including compaction summaries.
    return deriveCommandCodeSession(conversationId ?? `provider:${provider.id}`);
  }
  if (!resolveProviderSessionHeader(provider)) return undefined;
  // A user-configured gateway header gets the same conversation-stable id on
  // every request, including summaries, because its protocol is not known to
  // want a separate summary session.
  const seed = conversationId ?? `provider:${provider.id}`;
  return `ses_${await sha256Hex(`${seed}\u0000${GENERIC_SESSION_SALT}`)}`;
}

/** Whether the provider speaks one of the OpenAI wire protocols. */
function isOpenAIProvider(type: ProviderType): boolean {
  return type === 'openai-chat' || type === 'openai-responses';
}
