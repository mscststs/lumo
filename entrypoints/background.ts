import { mcpRegistry, connectWorkerServers, registerMcpCollectors } from '@/lib/mcp';
import { initWebMcpManager } from '@/lib/mcp/webmcp-manager';
import { ensureOriginHeaderRule } from '@/lib/platform/origin-header-rule';
import { registerContextMenus } from '@/lib/prompt/context-menu';
import { installPanelOwnership } from '@/lib/platform/panel-ownership';
import { registerTurnHostService } from '@/lib/turn-host/service';
import { parseTurnNotificationId } from '@/lib/shared/turn-notification-id';
import { runMigrations } from '@/lib/platform/migrations';
import { listenForAvailableUpdates } from '@/lib/platform/extension-update';

/**
 * Bring the panel back before activating its tab, when the click is the only
 * chance to.
 *
 * The premise this handler used to work on — "the panel is already open in that
 * window, the turn could not have finished otherwise" — is false in two ways: a
 * session can keep a turn running after the panel goes away
 * (`closePanelBehavior: 'continue'`, the default), and in `tab + isolated` mode
 * closing one tab's panel clears that tab's entry
 * (`lib/platform/panel-ownership.ts`). Activating the tab then shows no panel at
 * all, and the notification is the last thing pointing at the reply.
 *
 * `sidePanel.open()` needs a user gesture, and an `await` between the click and the
 * call is what makes Chrome drop it (measured, see `lib/prompt/context-menu.ts`),
 * so this runs first and unconditionally: with the panel already open it is a
 * no-op, and where the call is refused (an old Chrome, a closing window) the
 * navigation below still happens — an uncaught rejection would only add console
 * noise to a click that mostly worked.
 */
function reopenFinishedPanel(target: { windowId: number | null; tabId: number | null }): void {
  const sidePanel = typeof chrome !== 'undefined' ? chrome.sidePanel : undefined;
  if (!sidePanel?.open) return;
  const where =
    target.tabId != null
      ? { tabId: target.tabId }
      : target.windowId != null
        ? { windowId: target.windowId }
        : null;
  if (!where) return;
  void sidePanel.open(where).catch(() => {});
}

/**
 * Take the user back to the reply the notification is about.
 *
 * The id names the window and tab that finished, so this is a real navigation:
 * focus that window, then activate that tab (the side panel follows it when it is
 * tab-scoped, and {@link reopenFinishedPanel} has already asked for it). "Focus the
 * last focused window" was the previous body and could not work — that window is
 * the one already in front.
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

/**
 * ES module output, Chrome only.
 *
 * A module worker is what lets the worker import shared chunks instead of
 * carrying a second copy of everything it touches; it is also the format in which
 * Chrome accepts ESM at all. Firefox MV2 has no module background scripts, so it
 * keeps the IIFE default.
 *
 * What a module worker does **not** give us is dynamic import: Chrome rejects
 * `import()` on `ServiceWorkerGlobalScope` outright (w3c/ServiceWorker#1356).
 * Anything the worker needs must therefore be a static import — which is why the
 * right-click menu labels and notification copy are bundled statically by
 * `lib/platform/worker-copy.ts` rather than fetched as i18next chunks, and why
 * `npm run check:background` fails the build if a dynamic import creeps into this
 * graph again.
 */
export default defineBackground({
  type: { chrome: 'module' },
  main: () => {
    // Remove the extension Origin from every request this extension makes; an
    // HTTP MCP endpoint that refuses browser origins otherwise answers 403.
    void ensureOriginHeaderRule().catch((error: Error) =>
      console.error('[Lumo] Failed to install the Origin header rule:', error),
    );

    // One-time data migrations, before any extension page can read what they
    // repair.
    //
    // They belong to the background because every entry path runs it first: the
    // options page can be opened directly (right-click → Options), and the side
    // panel reads the layout on mount — a migration that landed later would show
    // the user a single panel and a full storage quota for a frame.
    //
    // The pass is version-gated (`lib/platform/migrations.ts`), so it costs one
    // `storage.local` read on a start where there is nothing to do, instead of the
    // `remove`/`get`/`set` sequence each migration used to run on every worker
    // cold start.
    runMigrations().catch((error: Error) =>
      console.error('[Lumo] Failed to run the storage migrations:', error),
    );

    // Update-ready notice must be captured by the worker, not by a page that may
    // not be open: Chrome wakes the worker for this event and the pending version
    // is kept in session storage for the About page to read later.
    listenForAvailableUpdates();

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
      reopenFinishedPanel(target);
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

    // Register every server this context knows about, then connect only the ones
    // the worker owns. It exports those as `tools:catalog` and executes them for
    // the turn host, so they must be `connected`; an HTTP/SSE endpoint or an
    // extension provider is the *host's* session (`lib/mcp/execution-owner.ts`),
    // and connecting it here was a second stream nobody read.
    connectWorkerServers().then(() => {
      console.log('[Lumo] MCP servers initialized:', mcpRegistry.getAllStates());
    }).catch((error) => {
      console.error('[Lumo] Failed to initialize MCP servers:', error);
    });
  },
});
