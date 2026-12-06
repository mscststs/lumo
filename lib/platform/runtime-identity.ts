/**
 * `chrome.identity` for contexts that only have `chrome.runtime`.
 *
 * The offscreen turn host connects external MCP servers, and an OAuth-protected
 * server needs the browser-owned redirect URI plus a window the user can sign in
 * in. Neither exists in an offscreen document, so the host installs a launcher
 * that forwards to the service worker (see `lib/turn-host/bridge.ts`).
 *
 * The redirect URI itself needs no round trip: it is derived from the extension
 * id, which the host does have. Deriving it instead of asking the worker keeps
 * `getRedirectUrl()` synchronous, which matters because it feeds dynamic client
 * registration during `connect()`.
 */

export const CHROMIUMAPP_ORIGIN = 'chromiumapp.org';

type LaunchFn = (url: string, interactive: boolean) => Promise<string | undefined>;

let remoteLaunch: LaunchFn | null = null;

/** Install the host's forwarded launcher. */
export function installRemoteIdentity(launcher: LaunchFn | null): void {
  remoteLaunch = launcher;
}

/** True when this context owns the real `chrome.identity` API. */
export function hasNativeIdentity(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.identity?.launchWebAuthFlow);
}

/**
 * The redirect URI this install is registered under.
 *
 * `https://<extension-id>.chromiumapp.org/` is exactly what
 * `chrome.identity.getRedirectURL()` returns with no path argument, and the
 * extension id is stable per install, so the derived value is byte-identical to
 * the one the authorization server saw during registration.
 */
export function getExtensionRedirectUrl(): string {
  const native = typeof chrome === 'undefined' ? undefined : chrome.identity;
  if (native?.getRedirectURL) return native.getRedirectURL();
  const id = typeof chrome === 'undefined' ? undefined : chrome.runtime?.id;
  if (!id) {
    throw new Error('chrome.identity is unavailable; the identity permission is required');
  }
  return `https://${id}.${CHROMIUMAPP_ORIGIN}/`;
}

/** Open (or replay) the authorization window and return its final URL. */
export async function launchWebAuthFlow(
  url: string,
  interactive: boolean,
): Promise<string | undefined> {
  const native = typeof chrome === 'undefined' ? undefined : chrome.identity;
  if (native?.launchWebAuthFlow) {
    return native.launchWebAuthFlow({ url, interactive });
  }
  if (!remoteLaunch) {
    throw new Error('chrome.identity is unavailable; the identity permission is required');
  }
  return remoteLaunch(url, interactive);
}
