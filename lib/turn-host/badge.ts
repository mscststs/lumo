/**
 * Painting the toolbar badge.
 *
 * Runs in the service worker, the only context with `chrome.action` (measured on
 * Chrome 156: an offscreen document receives nothing but `chrome.runtime`). The
 * count comes from the turn host, which is the only context that knows what is
 * actually running; this module is just the paint.
 *
 * Everything is idempotent and best-effort: a refused `setBadgeText` (no
 * `action` in the manifest, a Firefox MV2 build with only `browserAction`)
 * must never surface as a chat failure.
 */

import { formatBadgeText } from '@/lib/settings/running-badge';

/**
 * The extension accent (the same hsl(221.2 83.2% 53.3%) the UI calls primary).
 *
 * Deliberately not derived from the user's theme: the toolbar belongs to the
 * browser chrome, and a fixed accent is what makes the icon recognisable in both
 * light and dark browsers.
 */
export const BADGE_BACKGROUND_COLOR = '#2563eb';
export const BADGE_TEXT_COLOR = '#ffffff';

/** The subset of `chrome.action` this module touches. */
export interface BadgeActionApi {
  setBadgeText?: (details: { text: string }) => void | Promise<void>;
  setBadgeBackgroundColor?: (details: { color: string }) => void | Promise<void>;
  setBadgeTextColor?: (details: { color: string }) => void | Promise<void>;
  setTitle?: (details: { title: string }) => void | Promise<void>;
}

function resolveAction(): BadgeActionApi | undefined {
  if (typeof chrome === 'undefined') return undefined;
  // Firefox MV2 exposes `browserAction`; the shapes are close enough for these
  // four calls.
  return (chrome.action ?? (chrome as { browserAction?: BadgeActionApi }).browserAction) as
    | BadgeActionApi
    | undefined;
}

function message(key: string, substitutions?: string[]): string {
  try {
    return chrome.i18n?.getMessage(key, substitutions) ?? '';
  } catch {
    return '';
  }
}

/**
 * Tooltip for a running count.
 *
 * Uses the *manifest* catalogs rather than the app's i18n: `chrome.i18n` is
 * synchronous and already initialised in a freshly woken worker, whereas the app
 * bundle loads its language asynchronously.
 */
export function badgeTooltip(count: number): string {
  if (count <= 0) return message('actionTitle');
  return message('actionRunningTitle', [String(count)]) || `Lumo — ${count} running`;
}

/**
 * Apply a count to the toolbar icon.
 *
 * `0` clears the text and restores the default tooltip, which is what both the
 * host (no background work left) and the worker's startup sweep call.
 */
export function applyBadge(count: number, action: BadgeActionApi | undefined = resolveAction()): void {
  if (!action) return;
  const text = formatBadgeText(count);

  try {
    void action.setBadgeText?.({ text });
    if (text) {
      void action.setBadgeBackgroundColor?.({ color: BADGE_BACKGROUND_COLOR });
      // Chrome 110+. Where it is missing the browser picks a contrasting colour
      // itself, which is why this is optional rather than required.
      void action.setBadgeTextColor?.({ color: BADGE_TEXT_COLOR });
    }
    const title = badgeTooltip(count);
    if (title) void action.setTitle?.({ title });
  } catch (error) {
    // A badge is decoration; the turn is unaffected.
    console.warn('[Lumo] Failed to update the toolbar badge:', error);
  }
}
