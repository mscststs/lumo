/**
 * Identity of the desktop notification shown when an assistant turn finishes.
 *
 * The id encodes **which** panel finished, because the click has to be able to take
 * the user back to that reply. A single constant was wrong in two ways: a second
 * completion replaced the first (routine now that a reply can be parked in the
 * background), and the click handler could only focus "the last focused window" —
 * which is, by definition, the window the user is already in.
 *
 * Its own module rather than `constants.ts`: the background needs the id shape and
 * must not pull i18next into the service worker bundle, and the type below is a
 * value object shared by the notifier, the bridge and the runner.
 */

const TURN_NOTIFICATION_PREFIX = 'lumo-turn-complete';

/** Where a finished turn can be found again. `null` means "any". */
export interface TurnNotificationTarget {
  windowId: number | null;
  tabId: number | null;
}

/** `lumo-turn-complete:w12:t34` (tab scope) or `lumo-turn-complete:w12`. */
export function turnNotificationId(target: TurnNotificationTarget | null): string {
  if (!target) return TURN_NOTIFICATION_PREFIX;
  const window = target.windowId == null ? '' : `:w${target.windowId}`;
  const tab = target.tabId == null ? '' : `:t${target.tabId}`;
  return `${TURN_NOTIFICATION_PREFIX}${window}${tab}`;
}

/** Inverse of {@link turnNotificationId}; `null` for someone else's notification. */
export function parseTurnNotificationId(id: string): TurnNotificationTarget | null {
  const match = /^lumo-turn-complete(?::w(\d+))?(?::t(\d+))?$/.exec(id);
  if (!match) return null;
  return {
    windowId: match[1] === undefined ? null : Number(match[1]),
    tabId: match[2] === undefined ? null : Number(match[2]),
  };
}
