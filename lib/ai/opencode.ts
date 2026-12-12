/**
 * OpenCode (Zen / Go / Console) vendor specifics.
 *
 * OpenCode is not "just another OpenAI-compatible gateway": it multiplexes
 * several wire protocols behind protocol-specific paths, gates routing on
 * client-identifying request headers, and publishes its model list at a path
 * that is a *sibling* of those protocol paths rather than underneath them. All
 * of that lives here so `lib/ai/chat.ts` and the options UI can stay protocol-only.
 *
 * There are two catalogues on that origin, told apart only by a path prefix but
 * billed completely differently: the subscription (Go) one, and the
 * pay-as-you-go one this module has always spoken. A key belongs to one of them
 * — pointing a Go subscription at the pay-as-you-go paths (or the other way
 * round) fails at request time — so the prefix is part of the endpoint, never an
 * implicit default the user cannot see.
 *
 * Endpoints, with `${root}` = `${origin}/inference` for `zen` and
 * `${origin}/inference/go` for `go` (see
 * https://opencode.ai/docs/console/api/inference/):
 *
 * | protocol                | base                     |
 * | ----------------------- | ------------------------ |
 * | OpenAI Chat / Responses | `${root}/openai/v1`      |
 * | Anthropic               | `${root}/anthropic/v1`   |
 * | Google (Gemini)         | `${root}/google/v1beta`  |
 *
 * Model list: `${root}/v1/models` — note the trailing `/v1`, which is *not* the
 * protocol path's version segment.
 */

import type { ProviderType } from '@/types';
import { sha256Hex } from '@/lib/shared/hash';

/** Default origin, used when a vendor-OpenCode provider leaves its URL empty. */
const OPENCODE_ORIGIN = 'https://opencode.ai';

/**
 * Client identity sent as `x-opencode-client`.
 *
 * OpenCode attributes (and, on the free tier, restricts) traffic by client, so
 * this identifies Lumo rather than borrowing another agent's name.
 */
export const OPENCODE_CLIENT = 'lumo';

/**
 * Salt mixed into the session hash.
 *
 * The point is de-identification, not secrecy: OpenCode sees a stable
 * pseudonym rather than the conversation's own id. It is a constant because the
 * entropy that makes the digest unguessable comes from the conversation id
 * (a UUID), not from the salt.
 */
const OPENCODE_SESSION_SALT = 'lumo.opencode.session.v1';

/**
 * Which OpenCode catalogue an endpoint belongs to.
 *
 * `go` is the fixed-price subscription plan, `zen` is the pay-as-you-go one
 * this module shipped against first. They differ only by their path prefix and
 * which key the user has, so this is the dimension the provider form exposes as
 * "which of the two addresses" rather than a stored field of its own.
 */
export type OpenCodeCatalog = 'go' | 'zen';

/** Path segment under the origin that identifies each catalogue. */
const CATALOG_ROOT: Record<OpenCodeCatalog, string> = {
  zen: '/inference',
  go: '/inference/go',
};

/** The protocol's endpoint within a catalogue, given its root. */
function catalogBaseUrl(root: string, type: ProviderType): string {
  // Anthropic and Gemini live outside the OpenAI prefix, and both Gemini and
  // Anthropic carry their own version segment: each SDK appends only the
  // resource path (`/messages`, `/models/{id}:…`), so a base without it 404s.
  if (type === 'anthropic') return `${root}/anthropic/v1`;
  if (type === 'google') return `${root}/google/v1beta`;
  return `${root}/openai/v1`;
}

/** Protocol-specific base URL for one OpenCode catalogue. */
export function openCodeBaseUrl(
  type: ProviderType,
  catalog: OpenCodeCatalog,
  origin = OPENCODE_ORIGIN,
): string {
  return catalogBaseUrl(`${trimOrigin(origin)}${CATALOG_ROOT[catalog]}`, type);
}

/**
 * Protocol suffix a base URL may end with, stripped to reach the catalogue root.
 *
 * Every alternative names the version segment too, because the root is what the
 * model list hangs off of and it never carries one.
 */
const PROTOCOL_SUFFIX = /\/(?:openai(?:\/v1)?|anthropic(?:\/v1)?|google(?:\/v1beta)?)$/;

function withoutProtocolSuffix(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '').replace(PROTOCOL_SUFFIX, '');
}

/**
 * Model-list URL derived from a resolved OpenCode base URL.
 *
 * The list is served once at `${root}/v1/models`, *not* under the protocol path
 * — appending `/models` to an OpenCode base URL 404s, including for the Gemini
 * base, whose `/v1beta` is part of the stripped suffix. Deriving it from the
 * base rather than hardcoding the origin also keeps a self-hosted OpenCode under
 * a subpath working, and preserves whichever catalogue the base points at.
 */
export function openCodeModelsUrl(baseUrl: string): string {
  return `${withoutProtocolSuffix(baseUrl)}/v1/models`;
}

/**
 * Which catalogue a base URL points at, or `undefined` when it is not one we
 * know (a proxy, a self-hosted root spelled differently, a hand-typed gateway).
 *
 * Read off the URL rather than stored, so the form can tell "the user is on Go"
 * from "the user is on Zen" with nothing but the field's own value.
 */
export function openCodeCatalogOf(baseUrl: string): OpenCodeCatalog | undefined {
  const root = withoutProtocolSuffix(baseUrl);
  if (root === `${OPENCODE_ORIGIN}${CATALOG_ROOT.go}` || root.endsWith(CATALOG_ROOT.go)) {
    return 'go';
  }
  if (root.endsWith(CATALOG_ROOT.zen)) return 'zen';
  return undefined;
}

/**
 * Derive OpenCode's per-conversation routing identifier.
 *
 * Deterministic on purpose: the same conversation must present the same id on
 * every request so OpenCode can keep routing and prompt-cache affinity. The
 * `ses_<64 hex>` shape matches what OpenCode's own client sends.
 */
export async function deriveOpenCodeSession(seed: string): Promise<string> {
  return `ses_${await sha256Hex(`${seed}\u0000${OPENCODE_SESSION_SALT}`)}`;
}

/** Request headers OpenCode requires for a given session, if one is known. */
export function openCodeHeaders(sessionId?: string): Record<string, string> {
  return {
    'x-opencode-client': OPENCODE_CLIENT,
    ...(sessionId ? { 'x-opencode-session': sessionId } : {}),
  };
}

function trimOrigin(origin: string): string {
  return origin.replace(/\/+$/, '');
}
