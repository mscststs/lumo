/**
 * The provider catalogue: who the endpoint belongs to, which wire protocols
 * that provider really serves, and the exact base URL of each.
 *
 * The form asks three questions in this order — provider, protocol, address —
 * so the table is keyed the same way. A brand owns a list of endpoints, and the
 * protocols it offers are the ones its endpoints speak: there is no place to
 * declare a protocol a brand does not implement, and no fallback that widens the
 * list beyond what the brand serves.
 *
 * Every entry here was checked against the provider's own documentation and
 * against the live host (a protocol path that answers 404 while a nonsense path
 * under the same prefix answers 404 too is not offered). A provider that cannot
 * be pinned down does not get a row; Custom remains the escape hatch for
 * anything this table does not know.
 *
 * Two things make this table load-bearing rather than a nicety:
 *
 * - **Base URLs are not guessable.** The same host serves different paths per
 *   protocol and per plan (`/api/coding/paas/v4`, `/compatible-mode/v1`,
 *   `/anthropic/v1`, `/inference/v1`), and a near-miss is a 404 at turn time or,
 *   worse, a silently different model.
 * - **Anthropic-protocol bases carry their version.** The Anthropic SDK appends
 *   only `/messages` to the base, unlike the official `@anthropic-ai/sdk` which
 *   appends `/v1/messages`. Every `anthropic` row below therefore ends in `/v1`;
 *   dropping it is a 404 on the first request.
 *
 * Region and plan variants are separate endpoints on purpose: they are different
 * hosts, and which one a key works against is not something this table can infer.
 */

import type { ProviderType, ProviderVendor } from '@/types';
import { openCodeBaseUrl, type OpenCodeCatalog } from '@/lib/ai/opencode';
import { magpieBaseUrl } from '@/lib/ai/magpie';
import { commandCodeBaseUrl } from '@/lib/ai/commandcode';

/** Order shown in the protocol picker, most portable option first. */
export const PROVIDER_TYPES: ProviderType[] = [
  'openai-chat',
  'openai-responses',
  'anthropic',
  'google',
];

interface ProviderEndpoint {
  type: ProviderType;
  /** Exactly what belongs in the provider's base-URL field. */
  baseUrl: string;
  /**
   * Region or plan tag distinguishing rows that share a brand (`CN`, `AMS`,
   * `SGP`). Left untranslated: it is the vendor's own abbreviation for a host,
   * and the host is what the user must recognise.
   */
  variant?: string;
  /** Set for OpenCode, whose two addresses are plans rather than regions. */
  plan?: OpenCodeCatalog;
  /**
   * Whether the endpoint publishes a model list this app can read. Omitted means
   * yes. `false` marks the exceptions: `api.anthropic.com` answers the
   * Bearer-authenticated `GET /models` with a 401, and Moonshot has no model
   * list under its Anthropic path at all.
   */
  listsModels?: false;
}

interface ProviderBrand {
  /** Stable id, also persisted as `ProviderConfig.brand`. */
  id: string;
  /** Brand proper noun, shown in the picker and used to name a new provider. */
  name: string;
  /** i18n key used instead of `name` when the label is generic ("Custom"). */
  labelKey?: string;
  /** Endpoint behaviour this brand needs at request time. */
  vendor: ProviderVendor;
  /**
   * Whether the address must be typed rather than picked.
   *
   * Custom endpoints are the point of Custom, and a Magpie gateway is usually a
   * host of the user's own, so neither has a list worth picking from.
   */
  freeform?: boolean;
  /** Declared order is display order; the first row is the brand's default. */
  endpoints: readonly ProviderEndpoint[];
}

/**
 * OpenCode's eight addresses: four protocols behind two catalogues.
 *
 * Generated rather than written out, because the paths are derived from the
 * protocol in `lib/ai/opencode.ts` and a second copy here would be the thing
 * that goes stale. Subscription (`go`) first: it is the one a new provider is
 * created against.
 */
function openCodeEndpoints(): ProviderEndpoint[] {
  const plans: OpenCodeCatalog[] = ['go', 'zen'];
  const endpoints: ProviderEndpoint[] = [];
  for (const type of PROVIDER_TYPES) {
    for (const plan of plans) endpoints.push({ type, baseUrl: openCodeBaseUrl(type, plan), plan });
  }
  return endpoints;
}

/** Magpie serves every protocol from one base. */
function magpieEndpoints(): ProviderEndpoint[] {
  return PROVIDER_TYPES.map((type) => ({ type, baseUrl: magpieBaseUrl() }));
}

/**
 * Declared order is picker order: the escape hatch and the three vendors this
 * project implements itself open the list, then the official APIs, then the
 * gateways. Keep each brand's protocols in the order it is most often reached
 * for — the first one is the protocol a new provider starts on.
 */
export const PROVIDER_BRANDS: readonly ProviderBrand[] = [
  {
    id: 'custom',
    name: 'Custom',
    labelKey: 'options.models.vendors.custom.label',
    vendor: 'custom',
    freeform: true,
    endpoints: [],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    labelKey: 'options.models.vendors.opencode.label',
    vendor: 'opencode',
    endpoints: openCodeEndpoints(),
  },
  {
    id: 'commandcode',
    name: 'CommandCode',
    labelKey: 'options.models.vendors.commandcode.label',
    vendor: 'commandcode',
    // All three protocols share one base; Google is not served.
    endpoints: [
      { type: 'openai-chat', baseUrl: commandCodeBaseUrl() },
      { type: 'openai-responses', baseUrl: commandCodeBaseUrl() },
      { type: 'anthropic', baseUrl: commandCodeBaseUrl() },
    ],
  },
  {
    id: 'magpie',
    name: 'Magpie',
    labelKey: 'options.models.vendors.magpie.label',
    vendor: 'magpie',
    freeform: true,
    endpoints: magpieEndpoints(),
  },
  // DeepSeek is the one hosted API kept in the picker: it serves all three wire
  // formats this project uses, each at a path of its own.
  {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: 'custom',
    endpoints: [
      // Both OpenAI paths name `https://api.deepseek.com` as their `base_url`
      // (the legacy `/v1` prefix still resolves, but the docs no longer use it);
      // the SDK appends `/chat/completions` or `/responses` to exactly what is
      // stored.
      { type: 'openai-chat', baseUrl: 'https://api.deepseek.com' },
      { type: 'openai-responses', baseUrl: 'https://api.deepseek.com' },
      // https://api-docs.deepseek.com/guides/anthropic_api
      { type: 'anthropic', baseUrl: 'https://api.deepseek.com/anthropic/v1' },
    ],
  },
];

/** One flat row, for consumers that only know a URL. */
interface ProviderEndpointRow extends ProviderEndpoint {
  brand: ProviderBrand['name'];
  brandId: ProviderBrand['id'];
}

/**
 * Every endpoint of every brand, in brand order.
 *
 * Derived rather than maintained separately: a second table of URLs is exactly
 * how a picker and a request end up disagreeing.
 */
export const PROVIDER_ENDPOINTS: readonly ProviderEndpointRow[] = PROVIDER_BRANDS.flatMap(
  (brand) => brand.endpoints.map((endpoint) => ({ ...endpoint, brand: brand.name, brandId: brand.id })),
);

/** Two URLs may differ only by case or a trailing slash; neither is a difference. */
function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

export function providerBrandById(id: string | undefined): ProviderBrand | undefined {
  return id ? PROVIDER_BRANDS.find((brand) => brand.id === id) : undefined;
}

/** Brands in picker order. */
export function providerBrands(): readonly ProviderBrand[] {
  return PROVIDER_BRANDS;
}

/**
 * The protocols a brand really serves, in its declared order.
 *
 * The list is read off the brand's own endpoints, so a protocol can never be
 * offered for a brand that has nowhere to send it. Only the freeform escape
 * hatch (Custom) has no endpoints and therefore offers every protocol.
 */
export function providerBrandProtocols(brandId: string): ProviderType[] {
  const brand = providerBrandById(brandId);
  if (!brand || brand.freeform) return PROVIDER_TYPES;
  const seen: ProviderType[] = [];
  for (const endpoint of brand.endpoints) {
    if (!seen.includes(endpoint.type)) seen.push(endpoint.type);
  }
  return seen;
}

/** One brand's endpoints for one protocol, in display order. */
export function providerBrandEndpoints(brandId: string, type: ProviderType): ProviderEndpoint[] {
  const brand = providerBrandById(brandId);
  if (!brand || brand.freeform) return [];
  return brand.endpoints.filter((endpoint) => endpoint.type === type);
}

/** The protocol and endpoint a freshly picked brand starts on. */
export function providerBrandDefaultEndpoint(
  brandId: string,
): { type: ProviderType; endpoint: ProviderEndpoint } | undefined {
  const brand = providerBrandById(brandId);
  const endpoint = brand?.endpoints[0];
  return endpoint ? { type: endpoint.type, endpoint } : undefined;
}

/**
 * The endpoint a URL points at, or `undefined` when it is not one we know.
 *
 * `type` narrows the match when the caller knows which protocol is being spoken:
 * one host can serve several (OpenAI's base answers both Chat and Responses),
 * and the same URL is a different row per protocol.
 */
export function providerEndpointOf(
  baseUrl: string | undefined,
  type?: ProviderType,
): ProviderEndpointRow | undefined {
  const url = baseUrl?.trim();
  if (!url) return undefined;
  const normalized = normalizeUrl(url);
  return PROVIDER_ENDPOINTS.find(
    (endpoint) =>
      normalizeUrl(endpoint.baseUrl) === normalized &&
      (type === undefined || endpoint.type === type),
  );
}

/**
 * The brand a URL belongs to, for configs written before `brand` was stored.
 *
 * Deliberately read-only and legacy-only: the form persists the picked brand and
 * never asks the URL again, so editing an address cannot move the provider to
 * another brand.
 */
export function providerBrandIdOfUrl(
  baseUrl: string | undefined,
  type?: ProviderType,
): string | undefined {
  return providerEndpointOf(baseUrl, type)?.brandId;
}

/**
 * Whether a model list can be read from the endpoint a URL points at.
 *
 * Only ever consulted for the Anthropic protocol, where a list is the exception
 * rather than the rule; the OpenAI family and Gemini always publish one.
 */
export function providerEndpointListsModels(
  baseUrl: string | undefined,
  type?: ProviderType,
): boolean {
  const endpoint = providerEndpointOf(baseUrl, type);
  return endpoint !== undefined && endpoint.listsModels !== false;
}

/**
 * The upstream default address for a protocol, used as a field placeholder.
 *
 * Skips the vendors this project implements itself: OpenCode, CommandCode and
 * Magpie derive their own paths, so their rows are not an upstream default a
 * Custom provider should be hinted towards.
 */
export function providerDefaultBaseUrl(type: ProviderType): string {
  const row = PROVIDER_ENDPOINTS.find(
    (endpoint) =>
      endpoint.type === type && providerBrandById(endpoint.brandId)?.vendor === 'custom',
  );
  return row?.baseUrl ?? '';
}
