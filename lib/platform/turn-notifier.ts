/**
 * Desktop notification when an assistant turn settles.
 *
 * A reply can take minutes — a browsing task chains dozens of tool calls — so
 * the side panel is not where the user stays while it runs. The decision of
 * *whether* to notify is pure policy and lives in
 * `lib/turn-notification.ts`; this module is only the side effect.
 *
 * The notification is created by the side panel document, which owns the
 * stream — a turn only ever completes while that document is alive. The
 * background does not show it; it only handles the click, because
 * `chrome.notifications.onClicked` is registered once there rather than once per
 * panel. See `entrypoints/background.ts`.
 *
 * `chrome.notifications.create` can reject (the user disabled notifications for
 * the browser, no icon, an unavailable API), and none of that is the user's
 * chat. Every path here swallows its error into a log; the turn has already
 * finished and its reply is on screen.
 */

import i18n from '@/i18n';
import { turnNotificationId, type TurnNotificationTarget } from '@/lib/shared/turn-notification-id';
import {
  shouldNotifyTurnComplete,
  type TurnNotificationMode,
} from '@/lib/settings/turn-notification';

/**
 * Ask the service worker to show the notification.
 *
 * Only reached where `chrome.notifications` is absent (the offscreen host). The
 * worker owns both the create call and the click handler, exactly as it did when
 * the side panel created the notification itself.
 */
async function relayTurnComplete(
  title: string | undefined,
  options: TurnNotificationOptions,
): Promise<void> {
  const runtime = typeof chrome !== 'undefined' ? chrome.runtime : undefined;
  if (!runtime?.sendMessage) return;
  try {
    await runtime.sendMessage({
      lumoBridge: 'notify:turn-complete',
      mode: 'always',
      options: {
        ...(title ? { title } : {}),
        ...(options.failed ? { failed: true } : {}),
        elapsedMs: options.elapsedMs ?? 0,
        ...(options.target ? { target: options.target } : {}),
      },
    });
  } catch (error) {
    console.error('[Lumo] Failed to relay the completion notification:', error);
  }
}

/** Absolute URL of the notification icon, or `undefined` when unavailable. */
function resolveIconUrl(): string | undefined {
  const runtime = typeof chrome !== 'undefined' ? chrome.runtime : undefined;
  if (!runtime?.getURL) return undefined;
  try {
    return runtime.getURL('icon/128.png');
  } catch {
    return undefined;
  }
}

function bodyKey(failed: boolean, hasTitle: boolean): string {
  if (failed) {
    return hasTitle
      ? 'notification.turnComplete.failedMessageWithTitle'
      : 'notification.turnComplete.failedMessage';
  }
  return hasTitle
    ? 'notification.turnComplete.messageWithTitle'
    : 'notification.turnComplete.message';
}

interface TurnNotificationOptions {
  /** Conversation title, used to tell one finished reply from another. */
  title?: string;
  /** The turn ended in a failure rather than a reply. */
  failed?: boolean;
  /** Total wall-clock duration of the turn, for the `'long'` mode. */
  elapsedMs?: number;
  /**
   * Whether the side panel is on screen. Supplied by the turn host, which runs
   * in an always-visible offscreen document and therefore cannot read the
   * panel's own visibility. Absent means "read this document's visibility".
   */
  panelVisible?: boolean;
  /**
   * The window/tab the finished reply lives in, so the notification can take the
   * user back to it. Absent when the runtime cannot name one (the inline engine).
   */
  target?: TurnNotificationTarget;
}

/**
 * Shows the completion notification, if the mode and the current visibility
 * allow it. Fire-and-forget from the caller's perspective.
 */
export async function notifyTurnComplete(
  mode: TurnNotificationMode,
  options: TurnNotificationOptions = {},
): Promise<void> {
  if (!shouldNotifyTurnComplete(mode, options.elapsedMs ?? 0, options.panelVisible)) return;

  const title = options.title?.trim();
  const notifications =
    typeof chrome !== 'undefined' ? chrome.notifications : undefined;
  if (!notifications?.create) {
    // The offscreen turn host has no notifications API: ask the worker, which
    // does. Delivery is fire-and-forget — the reply is already stored.
    if (mode !== 'never') void relayTurnComplete(title, options);
    return;
  }

  const iconUrl = resolveIconUrl();
  // `iconUrl` is required by `chrome.notifications.create`; without it there is
  // nothing to draw and the call would reject anyway.
  if (!iconUrl) return;

  try {
    await notifications.create(turnNotificationId(options.target ?? null), {
      type: 'basic',
      iconUrl,
      title: i18n.t('notification.turnComplete.title'),
      message: i18n.t(bodyKey(options.failed === true, !!title), { title }),
      priority: 1,
    });
  } catch (error) {
    // A refused notification (permission, platform) must never surface as a
    // chat failure — the reply is already on screen.
    console.error('[Lumo] Failed to show the completion notification:', error);
  }
}
