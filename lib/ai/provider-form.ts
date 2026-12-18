import type { ModelConfig, ProviderConfig, ProviderType } from '@/types';
import {
  providerBrandById,
  providerBrandDefaultEndpoint,
  providerBrandEndpoints,
  providerEndpointOf,
} from '@/lib/ai/provider-endpoints';
import {
  hasBuiltInSessionHeader,
  normalizeModel,
  normalizeSessionHeader,
  providerBrandIdOf,
} from '@/lib/ai/provider-type';

/**
 * Field-level validation for the provider and model forms.
 *
 * Kept pure and separate from the components: the previous implementation
 * inlined `if (!name || !apiKey) return`, which meant a failed save was a
 * silent no-op with no indication of which field was at fault. These functions
 * return an i18n *key* per field so the form can render a message next to the
 * offending input while the copy stays translatable.
 */

/** Map of field name → i18n key describing the problem. Empty means valid. */
export type ValidationErrors<T extends string> = Partial<Record<T, string>>;

export type ProviderField = 'name' | 'baseUrl' | 'sessionHeader' | 'apiKey';
export type ModelField = 'modelId' | 'displayName';

const ERROR_KEY = 'options.models.errors';

/**
 * Whether `value` is usable as a provider base URL.
 *
 * Only http(s) is accepted: the AI SDK passes this straight to `fetch`, so a
 * `ws:` or bare `example.com` value fails at request time with an opaque
 * network error instead of here.
 */
function isValidHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function validateProvider(
  draft: ProviderConfig,
  /** The persisted list, used to reject a duplicate display name. */
  existing: ProviderConfig[],
): ValidationErrors<ProviderField> {
  const errors: ValidationErrors<ProviderField> = {};
  const name = draft.name.trim();

  if (!name) {
    errors.name = `${ERROR_KEY}.nameRequired`;
  } else if (existing.some((p) => p.id !== draft.id && p.name.trim() === name)) {
    // Duplicate names are legal in storage but make the sidebar's grouped model
    // picker ambiguous, so they are rejected at the form.
    errors.name = `${ERROR_KEY}.nameDuplicate`;
  }

  // `baseUrl` is optional — an empty value falls back to the provider default
  // in `lib/ai/chat.ts` — but a non-empty one must actually be fetchable.
  const baseUrl = draft.baseUrl?.trim();
  if (baseUrl && !isValidHttpUrl(baseUrl)) {
    errors.baseUrl = `${ERROR_KEY}.baseUrlInvalid`;
  }

  // Session headers are only editable when the vendor has no fixed one; a
  // built-in vendor ignores whatever a draft may still carry.
  const sessionHeader = draft.sessionHeader?.trim();
  const vendor = draft.vendor ?? providerBrandById(draft.brand)?.vendor;
  if (
    sessionHeader &&
    !hasBuiltInSessionHeader(vendor) &&
    !normalizeSessionHeader(sessionHeader)
  ) {
    errors.sessionHeader = `${ERROR_KEY}.sessionHeaderInvalid`;
  }

  if (!draft.apiKey.trim()) {
    errors.apiKey = `${ERROR_KEY}.apiKeyRequired`;
  }

  return errors;
}

export function validateModel(
  draft: ModelConfig,
  /** Sibling models in the same provider, used to reject a duplicate model id. */
  siblings: ModelConfig[],
): ValidationErrors<ModelField> {
  const errors: ValidationErrors<ModelField> = {};
  const modelId = draft.modelId.trim();

  if (!modelId) {
    errors.modelId = `${ERROR_KEY}.modelIdRequired`;
  } else if (siblings.some((m) => m.id !== draft.id && m.modelId.trim() === modelId)) {
    errors.modelId = `${ERROR_KEY}.modelIdDuplicate`;
  }

  if (!draft.displayName.trim()) {
    errors.displayName = `${ERROR_KEY}.displayNameRequired`;
  }

  return errors;
}

/** Trims the free-text fields so stored values never carry stray whitespace. */
export function normalizeProviderDraft(draft: ProviderConfig): ProviderConfig {
  const baseUrl = draft.baseUrl?.trim();
  const vendor = draft.vendor ?? providerBrandById(draft.brand)?.vendor;
  return {
    ...draft,
    name: draft.name.trim(),
    // Normalise "" to undefined so `lib/ai/chat.ts` takes its default-URL branch.
    baseUrl: baseUrl || undefined,
    sessionHeader: hasBuiltInSessionHeader(vendor)
      ? undefined
      : normalizeSessionHeader(draft.sessionHeader),
    apiKey: draft.apiKey.trim(),
  };
}

/**
 * The saved form of a model draft.
 *
 * Trims the free-text fields and then hands the result to the same normalizer
 * the storage and import paths use, so a value the form writes and a value a
 * hand-edited export carries obey one set of rules (an unusable window or
 * output budget becomes "not declared" instead of reaching a request).
 */
export function normalizeModelDraft(draft: ModelConfig): ModelConfig {
  return normalizeModel({
    ...draft,
    modelId: draft.modelId.trim(),
    displayName: draft.displayName.trim(),
  });
}

export function hasErrors(errors: Record<string, string | undefined>): boolean {
  return Object.keys(errors).length > 0;
}

/**
 * The draft a brand change produces.
 *
 * Picking a provider answers the first question of the cascade, and the two
 * below it follow from it: the protocol resets to the brand's first, and the
 * address to that protocol's first endpoint. A half-applied answer — a brand
 * pointing at another brand's address — is what this prevents.
 *
 * The two freeform brands (Custom, Magpie) take a typed address instead of a
 * picked one. A URL that names a known brand is dropped when moving to them, so
 * the field cannot keep pointing at the endpoint the user just navigated away
 * from; a URL they typed themselves is kept, because only they know what it is.
 */
export function switchProviderBrand(
  draft: ProviderConfig,
  brandId: string,
): Partial<ProviderConfig> {
  const brand = providerBrandById(brandId) ?? providerBrandById('custom')!;
  const typed = draft.baseUrl?.trim() ?? '';
  // Any known address, whatever protocol it was picked for: the row is moving
  // to a brand that has no list of its own, so a leftover endpoint would point
  // at the provider the user just navigated away from.
  const knownUrl = providerEndpointOf(typed) !== undefined;
  const start = providerBrandDefaultEndpoint(brand.id);

  if (start && !brand.freeform) {
    return {
      brand: brand.id,
      vendor: brand.vendor,
      type: start.type,
      baseUrl: start.endpoint.baseUrl,
      sessionHeader: undefined,
    };
  }
  return {
    brand: brand.id,
    vendor: brand.vendor,
    type: 'openai-chat',
    baseUrl: knownUrl ? undefined : typed || undefined,
    sessionHeader: undefined,
  };
}

/**
 * The draft a protocol change produces.
 *
 * The brand is not part of the answer: it was chosen above and does not move
 * when a protocol or an address changes. Only the address follows, and it
 * follows within the same brand — the first endpoint the brand serves for the
 * new protocol. The freeform brands keep whatever was typed, because their
 * address is not tied to a protocol path.
 */
export function switchProviderProtocol(
  draft: ProviderConfig,
  next: ProviderType,
): Partial<ProviderConfig> {
  const brand = providerBrandById(providerBrandIdOf(draft));
  if (!brand || brand.freeform) return { type: next };
  const endpoint = providerBrandEndpoints(brand.id, next)[0];
  return endpoint ? { type: next, baseUrl: endpoint.baseUrl } : { type: next };
}
