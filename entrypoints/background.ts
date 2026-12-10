import { mcpRegistry, initBuiltinMcpServers, registerMcpCollectors } from '@/lib/mcp';
import { initWebMcpManager } from '@/lib/mcp/webmcp-manager';
import { registerContextMenus } from '@/lib/prompt/context-menu';
import { installPanelOwnership } from '@/lib/platform/panel-ownership';
import { registerTurnHostService } from '@/lib/turn-host/service';
import { parseTurnNotificationId } from '@/lib/shared/turn-notification-id';
import { dropLegacyConversationsKey, migrateLegacyPanelCount } from '@/lib/platform/storage';

/**
 * Brings the browser back to the front when the user acts on a completion
 * notification. The panel itself is already open in that window — the turn could
 * not have finished otherwise — so focusing is all that is needed.
 */
/**
 * Take the user back to the reply the notification is about.
 *
 * The id names the window and tab that finished, so this is a real navigation:
 * focus that window, then activate that tab (the side panel follows it when it is
 * tab-scoped). "Focus the last focused window" was the previous body and could not
 * work — that window is the one already in front.
 */
async function openFinishedTurn(target: {
  windowId: number | null;
  tabId: number | null;
}): Promise<void> {
  try {
    if (target.windowId != null) {
      await chrome.windows.update(target.windowId, { focused: true });
    }
  } catch (error) {
    console.error('[Lumo] Failed to focus the browser window:', error);
  }
  if (target.tabId == null) return;
  try {
    await chrome.tabs.update(target.tabId, { active: true });
  } catch (error) {
    // The tab is gone (closed while the reply finished): the window focus is as
    // close as the user can get, and the reply is in that window's history.
    console.debug('[Lumo] Finished tab is no longer open:', error);
  }
}

export default defineBackground(() => {
  // Release the abandoned chat-history key as early as possible.
  //
  // Chat history moved to IndexedDB, but the old `conversations` key must still
  // be deleted: `chrome.storage` enforces its 10 MB budget across the whole
  // `local` area, so as long as that key sits there it can starve *every* other
  // write — saving a provider or a model choice included.
  //
  // This belongs in the background, not the side panel: the options page can be
  // opened first (right-click → Options) and would otherwise hit a full quota.
  // The background runs before any extension page in every entry path.
  dropLegacyConversationsKey().catch((error: Error) =>
    console.error('[Lumo] Failed to release legacy conversation storage:', error),
  );

  // Turn a stored panel *count* into an explicit panel *order*.
  //
  // Runs here, before any extension page, for the same reason as above: the side
  // panel reads the layout on mount, so the migration has to land first or the
  // first render would fall back to a single panel and the user's split view
  // would appear to have been forgotten.
  migrateLegacyPanelCount().catch((error: Error) =>
    console.error('[Lumo] Failed to migrate the split view layout:', error),
  );

  // Session storage defaults to TRUSTED_CONTEXTS only, which already covers the
  // side panel and options page, but be explicit: the MCP session store is read
  // from those pages and a silent access error there is hard to diagnose.
  chrome.storage.session
    .setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
    .catch((error: Error) =>
      console.error('[Lumo] Failed to set session storage access level:', error),
    );

  // Register long-lived event collectors first and synchronously: they must be
  // live before any `await` so events fired during a service worker cold start
  // are not dropped. They also belong here rather than in the side panel, whose
  // listeners would die with the panel.
  registerMcpCollectors();

  // Initialize WebMCP manager (handles content script injection and tool monitoring)
  initWebMcpManager();

  // Register right-click context menu items (synchronous listener registration)
  registerContextMenus();

  // The offscreen turn host's privileged half: settings, the built-in MCP tools,
  // the OAuth window and completion notifications. Registered synchronously here
  // because the worker is re-created on demand and must answer on the first
  // message after a restart.
  registerTurnHostService();

  // Bring the user back when they act on a completion notification.
  //
  // The notification is created by the side panel that owns the stream (see
  // `lib/turn-notifier.ts`); only its click is handled here, because that
  // listener has to be registered once rather than once per panel document.
  chrome.notifications.onClicked.addListener((notificationId) => {
    const target = parseTurnNotificationId(notificationId);
    if (!target) return;
    void openFinishedTurn(target);
    void chrome.notifications.clear(notificationId).catch(() => {});
  });

  // Open side panel when browser action icon is clicked
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((error: Error) => console.error('Failed to set panel behavior:', error));

  // Apply who owns the panel surface (window vs tab), and keep it in step with
  // the setting and the tab strip.
  //
  // Synchronous listener registration matters here for the same reason as the
  // collectors above: a freshly created tab can be clicked before the worker has
  // finished its startup awaits, and an unregistered tab has no panel to open.
  // No `close()`/`open()` is involved — Chrome's per-tab panel state does the
  // work (see `lib/platform/panel-ownership.ts`).
  installPanelOwnership();

  // Initialize all built-in MCP servers
  initBuiltinMcpServers().then(() => {
    console.log('[Lumo] MCP servers initialized:', mcpRegistry.getAllStates());
  }).catch((error) => {
    console.error('[Lumo] Failed to initialize MCP servers:', error);
  });
});
