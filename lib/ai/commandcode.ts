/**
 * CommandCode (Provider API) vendor specifics.
 *
 * CommandCode points every supported wire protocol at one base URL:
 *
 * | protocol                | endpoint appended by the SDK |
 * | ----------------------- | ---------------------------- |
 * | OpenAI Chat             | `/chat/completions`          |
 * | OpenAI Responses        | `/responses`                 |
 * | Anthropic               | `/messages`                  |
 *
 * All three share `${origin}/provider/v1`, and the model list lives beside
 * them at `${origin}/provider/v1/models`. Google's native protocol is not
 * served, so it is not offered by the brand catalogue.
 *
 * Every chat request must carry a `CommandCode-Session-Id` header: one stable
 * printable-ASCII value per conversation, at most 256 characters. The id is
 * derived with a salt rather than sent raw, matching the de-identified
 * convention used for OpenCode; the vendor only needs it to be stable for the
 * conversation, not to know the conversation's own id.
 */

import { sha256Hex } from '@/lib/shared/hash';

/** Default origin, used when a vendor-CommandCode provider leaves its URL empty. */
const COMMANDCODE_ORIGIN = 'https://api.commandcode.ai';

/** Path prefix shared by every Provider API route. */
const COMMANDCODE_ROOT = '/provider/v1';

/** Salt mixed into the session hash; de-identification, not secrecy. */
const COMMANDCODE_SESSION_SALT = 'lumo.commandcode.session.v1';

/** Base URL shared by all three supported protocols. */
export function commandCodeBaseUrl(origin = COMMANDCODE_ORIGIN): string {
  return `${origin.replace(/\/+$/, '')}${COMMANDCODE_ROOT}`;
}

/**
 * Derive CommandCode's per-conversation routing identifier.
 *
 * Deterministic on purpose: every request of one conversation must present the
 * same value. `cc_` plus 64 hex digits is printable ASCII and well within the
 * 256-character limit.
 */
export async function deriveCommandCodeSession(seed: string): Promise<string> {
  return `cc_${await sha256Hex(`${seed}\u0000${COMMANDCODE_SESSION_SALT}`)}`;
}

/** Request headers CommandCode requires for a given session, if one is known. */
export function commandCodeHeaders(sessionId?: string): Record<string, string> | undefined {
  return sessionId ? { 'CommandCode-Session-Id': sessionId } : undefined;
}
