/**
 * Context Menu Registration & Handling
 *
 * Builds the right-click menu from the {@link QUICK_ACTIONS} registry. Each
 * right-click context (page / selection / image) gets one top-level "Lumo" entry
 * with the scope's actions as a submenu, so the user's context menu never gains
 * more than one item per scope no matter how many actions exist.
 *
 * Communication with the side panel is done via `chrome.storage.session` so the
 * panel can pick up the pending action even if it was not yet open when the
 * menu item was clicked.
 *
 * Labels come from `lib/platform/worker-copy.ts`, not from `i18n/load-locale.ts`: a
 * Chrome service worker cannot `import()`, so a lazily fetched bundle can never
 * arrive here (see that module's header). Nothing language-dependent ever leaves
 * this file in the pending payload either — prompts are resolved by the panel.
 */

import {
  QUICK_ACTIONS,
  QUICK_ACTION_PARENT_IDS,
  findQuickAction,
  type QuickActionDefinition,
  type QuickActionScope,
} from '@/lib/prompt/quick-actions';
import { loadWorkerCopy, menuLabel, type WorkerCopyLocale } from '@/lib/platform/worker-copy';
import { ensureTabPanel } from '@/lib/platform/panel-ownership';
import { scopeForMode, scopeKey, type PanelScope } from '@/lib/platform/panel-scope';
import { normalizePanelScopeMode } from '@/lib/settings/panel-scope-mode';
import { storage } from '@/lib/platform/storage';
import type { PageContext } from '@/lib/conversation/page-context';

// ─── Pending payload contract ────────────────────────────────────────────────

/**
 * A clicked action is addressed to **one panel**, not to the extension.
 *
 * `chrome.storage.session` is shared by every panel document, and in tab mode one
 * document exists per tab that ever opened the panel (Chrome keeps a hidden one
 * alive — `doc/panel-scope.md`). A single global key therefore had two failures:
 * whichever document reacted first claimed the action, and a click on a second tab
 * overwrote an action the first tab had not yet consumed.
 *
 * The key carries the panel's identity instead. `scopeKey` produces `w12` for a
 * window-scoped panel and `w12.t34` for a tab-scoped one, so the write names its
 * addressee and two tabs' actions coexist. One key per panel also means the
 * consumer's read, watch and clear all name the same thing — no filter is needed
 * to decide whether a payload is ours, because it is only ever there when it is.
 */
const CONTEXT_MENU_PENDING_PREFIX = 'contextMenuPending';

/** The session key that addresses one panel's pending action. */
export function contextMenuPendingKey(scope: PanelScope): string {
  return `${CONTEXT_MENU_PENDING_PREFIX}:${scopeKey(scope)}`;
}

export interface ContextMenuPendingData {
  /**
   * Id of the {@link QuickActionDefinition} that was clicked.
   *
   * Also the panel's input for the prompt copy: it resolves
   * `sidebar.quickActionPrompt.<promptKey>` through i18next at delivery time, so
   * this payload carries no translated text at all.
   */
  actionId: string;
  /** Which payload kind accompanies the action. */
  type: 'page' | 'text' | 'image';
  /** The selected text (when type is 'text') */
  text?: string;
  /** The image source URL (when type is 'image') */
  imageUrl?: string;
  /**
   * Identity of the page the action was fired from. Always present so the model
   * knows — and can address via the `page_*` tools — which tab it is working on.
   */
  pageContext: PageContext;
  /**
   * Whether the panel may dispatch this without waiting for the user.
   *
   * Language-independent, so it is decided here from the registry: an action
   * with no prompt has nothing to send. The prompt text itself is *not* part of
   * this payload — the panel localises it through i18next (see `actionId`).
   */
  autoSend: boolean;
  /** Timestamp to avoid processing stale entries */
  timestamp: number;
}

// ─── Registration ─────────────────────────────────────────────────────────────

/**
 * Register context menu items. Must be called synchronously during service
 * worker initialisation (inside `defineBackground`) to comply with
 * `svc-register-listeners-synchronously`.
 */
export function registerContextMenus() {
  // Replace any entries left over from an earlier service-worker lifetime with
  // a locally correct set.
  rebuildMenus();

  // Listen for clicks
  chrome.contextMenus.onClicked.addListener(handleContextMenuClick);

  // Re-create menus when the *language* changes so titles stay in sync. Theme
  // and font edits also rewrite `uiSettings`; rebuilding on those would tear
  // down and recreate every menu item for no visible reason.
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    const change = changes.uiSettings;
    if (!change) return;
    const before = (change.oldValue as { language?: unknown } | undefined)?.language;
    const after = (change.newValue as { language?: unknown } | undefined)?.language;
    if (before !== after) rebuildMenus();
  });
}

/**
 * Rebuild bookkeeping.
 *
 * `removeAll` and each `create` are asynchronous round trips to the browser
 * process, and the locale load sits in between. Firing two rebuilds at once —
 * the service worker starting *and* a stored language change arriving — is
 * therefore not idempotent: both passes finish removing before either creates,
 * so the second one collides with every id the first one just added and the
 * console fills with one "Cannot create item with duplicate id" per item.
 *
 * Rebuilds are chained instead of raced: a pass only starts once the previous
 * one has settled. `rebuildGeneration` lets a queued pass bail out when a newer
 * request has superseded it — two quick language edits need one final menu, not
 * two rebuilds, and the older titles must never win.
 */
let rebuildChain: Promise<void> = Promise.resolve();
let rebuildGeneration = 0;

/**
 * Whether *this* service-worker lifetime has already put a menu in the browser.
 *
 * It decides how a rebuild happens, not whether it does. A live menu only needs
 * new titles, while a menu this worker never created has to be built from
 * nothing (a restarted worker inherits whatever the previous one left behind).
 * Module scope is the right home for it: a new worker starts at `false`, which is
 * exactly the case that needs `removeAll` first.
 */
let menusCreated = false;

function rebuildMenus(): void {
  const generation = ++rebuildGeneration;
  rebuildChain = rebuildChain
    .then(() => runRebuild(generation))
    .catch((error: unknown) => {
      console.error('[Lumo] Failed to rebuild context menus:', error);
    });
}

/** Which pass a rebuild is running: the normal one, or the one repair pass. */
type RebuildAttempt = 'initial' | 'recovery';

async function runRebuild(generation: number, attempt: RebuildAttempt = 'initial'): Promise<void> {
  // Superseded while queued: the newer pass owns the menu now.
  if (generation !== rebuildGeneration) return;

  // Resolve the titles *before* touching the live menu. The settings read is
  // the only asynchronous step in a rebuild, so doing it first leaves a
  // remove→create pair with no gap another pass could interleave with — the
  // menu is never observed half-built, and no id is ever created twice.
  const locale = await loadWorkerCopy();
  if (generation !== rebuildGeneration) return;

  // Relabelling is the common case: the only thing that ever triggers a rebuild
  // after registration is a language change, and the items are already there.
  // Recreating them would take the whole menu off the screen for the duration of
  // a remove→create round trip, and a click in that window hits a context menu
  // that no longer has the item the user is looking at.
  if (menusCreated && attempt === 'initial') {
    const missing = await relabelMenuItems(locale);
    if (missing.length === 0) return;
    // Items we created are gone (the extension reloaded underneath this worker,
    // or the user removed one), so the menu is not ours to relabel. Build it.
    console.warn(`[Lumo] Context menu no longer holds ${missing.length} item(s); rebuilding.`);
    menusCreated = false;
  }

  await removeAllMenus();
  const failures = await createMenuItems(locale);
  if (failures.length === 0) {
    menusCreated = true;
    return;
  }
  if (generation !== rebuildGeneration) return;

  // A partially built menu is not one to relabel next time: the missing items
  // would keep their old titles forever.
  menusCreated = false;
  reportMenuFailures(failures, attempt);

  // A duplicate id means the browser still held an item this pass did not
  // remove, so the menu left behind is not the one we asked for (stale title,
  // stale language). One forced teardown repairs it; repeating the pass would
  // only repeat the failure, so recovery is bounded to a single retry.
  if (attempt === 'initial' && failures.some((failure) => failure.duplicateId)) {
    await runRebuild(generation, 'recovery');
  }
}

/**
 * Remove every menu item this extension owns.
 *
 * Promisified because the create pass must not begin until the browser has
 * actually applied the removal: that ordering *is* the rebuild. A failed
 * teardown is not fatal here — the create pass reports its consequences as
 * duplicate ids, which is what triggers the repair pass — so the error is only
 * logged to keep the reason next to its cause.
 */
function removeAllMenus(): Promise<void> {
  return new Promise((resolve) => {
    chrome.contextMenus.removeAll(() => {
      const error = chrome.runtime.lastError;
      if (error) console.warn('[Lumo] Failed to clear context menus:', error.message);
      resolve();
    });
  });
}

/** One `chrome.contextMenus.create` call the browser rejected. */
interface MenuCreateFailure {
  id: string;
  message: string;
  /** Whether the browser rejected the id as already taken. */
  duplicateId: boolean;
}

/** Create properties whose id is known, so a failure can name the item. */
type MenuCreateProperties = chrome.contextMenus.CreateProperties & { id: string };

/**
 * The `chrome.contextMenus` context each scope binds to.
 *
 * Typed off `create`'s own parameter so it satisfies the non-empty mutable tuple
 * the API requires, instead of restating that shape by hand.
 */
type MenuContexts = NonNullable<chrome.contextMenus.CreateProperties['contexts']>;

const SCOPE_CONTEXTS: Record<QuickActionScope, MenuContexts> = {
  page: ['page'],
  selection: ['selection'],
  image: ['image'],
};

/**
 * Create every item for `locale` and report the ones the browser rejected.
 *
 * All calls are issued synchronously — parents before children, so a parent
 * exists by the time its child is processed — and only then awaited. Collecting
 * the callbacks is what turns a failure from an "Unchecked runtime.lastError" in
 * the console into something the rebuild can act on, and it collapses a full
 * failed pass into a single log line instead of one per item.
 */
async function createMenuItems(locale: WorkerCopyLocale): Promise<MenuCreateFailure[]> {
  const pending: Promise<MenuCreateFailure | undefined>[] = [];

  const create = (properties: MenuCreateProperties) => {
    pending.push(
      new Promise<MenuCreateFailure | undefined>((resolve) => {
        chrome.contextMenus.create(properties, () => {
          // Reading `lastError` marks it handled; otherwise Chrome logs it as an
          // unchecked error and the rebuild learns nothing about the failure.
          const error = chrome.runtime.lastError;
          if (!error) return resolve(undefined);
          const message = error.message ?? 'unknown error';
          resolve({ id: properties.id, message, duplicateId: /duplicate/i.test(message) });
        });
      }),
    );
  };

  // One parent per scope. Chrome shows a parent only when at least one child
  // matches the current context, so an empty scope simply never appears.
  const scopes = Object.keys(QUICK_ACTION_PARENT_IDS) as QuickActionScope[];
  for (const scope of scopes) {
    create({
      id: QUICK_ACTION_PARENT_IDS[scope],
      title: menuLabel(locale.copy.menu, 'root'),
      contexts: SCOPE_CONTEXTS[scope],
    });
  }

  for (const action of QUICK_ACTIONS) {
    create({
      id: action.id,
      parentId: QUICK_ACTION_PARENT_IDS[action.scope],
      title: menuLabel(locale.copy.menu, action.titleKey),
      contexts: SCOPE_CONTEXTS[action.scope],
    });
  }

  const results = await Promise.all(pending);
  return results.filter((failure): failure is MenuCreateFailure => failure !== undefined);
}

/**
 * Give every existing item its title for `locale`, in place.
 *
 * The menu's shape never changes after registration — only the words — so this is
 * the whole of a language change. Ids that the browser no longer knows are
 * returned so the caller can decide to rebuild instead of pretending it worked.
 */
async function relabelMenuItems(locale: WorkerCopyLocale): Promise<string[]> {
  // Guarded rather than assumed: if the API is not there, "nothing could be
  // relabelled" is the honest answer, and the caller's full rebuild still gets
  // the menu right.
  if (typeof chrome.contextMenus.update !== 'function') {
    return Object.keys(QUICK_ACTION_PARENT_IDS);
  }

  const rootTitle = menuLabel(locale.copy.menu, 'root');
  const titles: { id: string; title: string }[] = [];

  for (const scope of Object.keys(QUICK_ACTION_PARENT_IDS) as QuickActionScope[]) {
    titles.push({ id: QUICK_ACTION_PARENT_IDS[scope], title: rootTitle });
  }
  for (const action of QUICK_ACTIONS) {
    titles.push({ id: action.id, title: menuLabel(locale.copy.menu, action.titleKey) });
  }

  const missing: string[] = [];
  await Promise.all(
    titles.map(
      ({ id, title }) =>
        new Promise<void>((resolve) => {
          chrome.contextMenus.update(id, { title }, () => {
            // Reading `lastError` keeps Chrome from logging it as unchecked; the
            // id is what matters, since it means the item is not there.
            if (chrome.runtime.lastError) missing.push(id);
            resolve();
          });
        }),
    ),
  );
  return missing;
}

/** Logs a pass's rejected items as one line instead of one line per item. */
function reportMenuFailures(failures: MenuCreateFailure[], attempt: RebuildAttempt): void {
  const ids = failures.map((failure) => failure.id).join(', ');
  // Every item of a failed pass usually fails the same way; collapse the reasons
  // so a full rejection stays one readable line.
  const reasons = [...new Set(failures.map((failure) => failure.message))].join('; ');
  console.warn(
    `[Lumo] Context menu ${attempt} pass rejected ${failures.length} item(s): ${ids} (${reasons})`,
  );
}

// ─── Click handler ────────────────────────────────────────────────────────────

function handleContextMenuClick(
  info: chrome.contextMenus.OnClickData,
  tab?: chrome.tabs.Tab,
) {
  const tabId = tab?.id;
  if (!tabId) return;

  const action = findQuickAction(String(info.menuItemId));
  if (!action) return;

  // Open the panel first and unconditionally: the payload write is async, and
  // the panel listens for the storage change, so opening early shortens the
  // perceived latency without risking a missed payload.
  // `sidePanel.open` rejects when the call is no longer inside the user gesture
  // (a slow click handler) or the window is gone. Nothing to recover, but an
  // uncaught rejection would surface as console noise on a perfectly fine click.
  void chrome.sidePanel.open({ tabId }).catch((error: unknown) => {
    // Chrome drops the call when the user gesture is gone (a slow handler) or the
    // window disappeared. The action still runs — it is delivered to the panel
    // document, which may be hidden — but the panel will not come to the screen,
    // and that is worth a line in the console rather than a silent no-op.
    console.warn('[Lumo] Could not open the side panel for the context-menu action:', error);
  });
  // With tab-owned panels the tab needs its own entry, which is normally already
  // there (registration is eager, see `lib/platform/panel-ownership.ts`). This
  // only closes the window where a cold start missed it, and it deliberately runs
  // *after* `open()`: an `await` between the click and `open()` is what makes
  // Chrome drop the user gesture.
  void ensureTabPanel(tabId);
  void storePendingAction(info, tab, tabId, action);
}

async function storePendingAction(
  info: chrome.contextMenus.OnClickData,
  tab: chrome.tabs.Tab | undefined,
  tabId: number,
  action: QuickActionDefinition,
) {
  const pageContext: PageContext = {
    tabId,
    title: tab?.title ?? '',
    url: info.pageUrl ?? tab?.url ?? '',
  };

  const pending: ContextMenuPendingData = {
    actionId: action.id,
    type: action.scope === 'selection' ? 'text' : action.scope === 'image' ? 'image' : 'page',
    pageContext,
    // An action with no prompt has nothing to send, so it can never auto-send
    // regardless of how the registry entry is flagged.
    autoSend: action.autoSend && Boolean(action.promptKey),
    timestamp: Date.now(),
  };

  if (action.scope === 'selection') {
    const selectedText = info.selectionText?.trim();
    // Chrome only shows selection-scope items when there is a selection, so an
    // empty one means the page cleared it between click and dispatch. The page
    // context still makes the action meaningful, so we keep going.
    if (selectedText) pending.text = selectedText;
  } else if (action.scope === 'image') {
    if (info.srcUrl) pending.imageUrl = info.srcUrl;
  }

  const scope = await targetScope(tab?.windowId, tabId);
  if (!scope) return;
  await chrome.storage.session.set({ [contextMenuPendingKey(scope)]: pending });
}

/**
 * The panel this click's action belongs to.
 *
 * The panel's scope is decided by `uiSettings.panelScope` alone
 * (`doc/panel-scope.md`) — not by `panelNewTab`, which is about the surface rather
 * than about what a document is *about*. Reading it here is what lets the write
 * name its addressee; the payload itself carries no routing information.
 *
 * `null` when the click did not say which window it came from: a panel cannot be
 * addressed then, and guessing would put the action in front of the wrong one. The
 * click always carries a tab, and a tab carries its window, so this is a guard
 * rather than a path.
 */
async function targetScope(
  windowId: number | undefined,
  tabId: number,
): Promise<PanelScope | null> {
  if (windowId == null) {
    console.warn('[Lumo] Context menu click without a window; the action is dropped.');
    return null;
  }
  try {
    const settings = await storage.getUISettings();
    return scopeForMode(normalizePanelScopeMode(settings.panelScope), windowId, tabId);
  } catch (error) {
    // An unreadable settings blob means the shipped default, exactly as
    // `panel-ownership.ts` reads the same pair: a window-scoped panel.
    console.warn('[Lumo] Could not read the panel scope for the context menu:', error);
    return scopeForMode(normalizePanelScopeMode(undefined), windowId, tabId);
  }
}
