/**
 * Per-panel storage layout: the keys each panel's state lives under.
 *
 * Each panel keeps its own conversation pointer and model choice, keyed by its
 * *slot*. Slot 0 uses the unsuffixed keys so conversations created before split
 * view existed keep working; other slots get a `_${slot}` suffix.
 *
 * A slot is assigned when a panel opens and never changes while it is mounted.
 * That is deliberate and load-bearing: `useConversations` keys its restore effect
 * off the conversation key, so changing a mounted panel's slot would re-read the
 * conversation from disk and clobber an in-flight stream. Screen position is
 * therefore tracked separately, as an order of slots — see `panel-order.ts`.
 *
 * Consequently there are no slot migrations here. An earlier version shifted
 * every higher slot's data down when a panel closed, to keep slot ids
 * contiguous; that forced the shifted panels to remount and aborted their
 * streams. Slots are now allowed to be sparse (`{0, 2}` is fine), so closing a
 * panel touches only its own keys.
 *
 * ## Scope isolation
 *
 * Runtime per-panel state (current conversation, model selection, layout) is
 * scoped by {@link PanelScope} and stored in `chrome.storage.session`. A window
 * scope keys `w${windowId}_…`, a tab scope keys `w${windowId}.t${tabId}_…` — one
 * window's side panel therefore cannot clobber another's, and in tab mode one
 * tab's cannot clobber another's either.
 *
 * The `local` keys (unsuffixed) remain as the **global default**: whenever a
 * panel changes its model, it also writes back to local so the next new window
 * inherits the most recent choice. Conversation pointers are NOT written back —
 * a new window always starts with a blank chat.
 */

import { defaultOrder, MAX_SLOT_ID } from '@/lib/platform/panel-order';
import {
  isTabScope,
  parseScopeKey,
  scopeKey,
  type PanelScope,
} from '@/lib/platform/panel-scope';
import { storage } from '@/lib/platform/storage';
import { storageGet, storageRemove, storageSet } from '@/lib/platform/runtime-storage';

/** Minimal slice of a chrome.storage area these helpers need. */
export interface PanelStorageArea {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

// ─── Key generation ─────────────────────────────────────────────────────────

/** Storage key holding the conversation a panel currently has open (global/default). */
export function panelConversationKey(slot: number): string {
  return slot === 0 ? 'currentConversationId' : `currentConversationId_${slot}`;
}

/** Storage key holding a panel's selected provider/model pair (global/default). */
export function panelModelKey(slot: number): string {
  return slot === 0 ? 'selectedModel' : `selectedModel_${slot}`;
}

/**
 * Scope-scoped conversation key for session storage.
 * Format: `${scopeKey}_currentConversationId[_${slot}]`, e.g. `w1_…` or `w1.t23_…`
 */
export function scopeConversationKey(scope: PanelScope, slot: number): string {
  return `${scopeKey(scope)}_${panelConversationKey(slot)}`;
}

/**
 * Scope-scoped model selection key for session storage.
 * Format: `${scopeKey}_selectedModel[_${slot}]`
 */
export function scopeModelKey(scope: PanelScope, slot: number): string {
  return `${scopeKey(scope)}_${panelModelKey(slot)}`;
}

/**
 * Scope-scoped split-view layout key for session storage.
 */
export function scopeLayoutKey(scope: PanelScope): string {
  return `${scopeKey(scope)}_splitViewVisible`;
}

/**
 * Scope-scoped *intended* panel order for session storage.
 *
 * Only tab scopes read this: a window scope keeps restoring the global
 * `splitViewLayout` from local storage, which is the behaviour it always had.
 * A tab that has never been seen therefore opens with one panel instead of
 * inheriting whatever the last window's split looked like.
 */
export function scopeOrderKey(scope: PanelScope): string {
  return `${scopeKey(scope)}_splitViewOrder`;
}

// ─── Storage area accessors ─────────────────────────────────────────────────

/**
 * `chrome.storage.local`, narrowed to the surface these helpers use.
 *
 * The helpers take the area as a parameter so tests can pass a fake; this is the
 * one real implementation, shared so each caller does not re-wrap the three
 * methods itself.
 */
export const localPanelStorage: PanelStorageArea = {
  get: (keys) => storageGet('local', keys),
  set: (items) => storageSet('local', items),
  remove: (keys) => storageRemove('local', keys),
};

/**
 * `chrome.storage.session`, for scope-scoped runtime state.
 */
export const sessionPanelStorage: PanelStorageArea = {
  get: (keys) => storageGet('session', keys),
  set: (items) => storageSet('session', items),
  remove: (keys) => storageRemove('session', keys),
};

// ─── Panel lifecycle ────────────────────────────────────────────────────────

/**
 * Opens a panel in `slot` on a blank conversation.
 *
 * The slot's model choice is deliberately left untouched, so re-opening a panel
 * restores the model it last used instead of snapping back to the first
 * configured provider.
 */
export async function openPanelSlot(
  storageArea: PanelStorageArea,
  slot: number,
  scope?: PanelScope,
): Promise<void> {
  if (scope) {
    await sessionPanelStorage.set({ [scopeConversationKey(scope, slot)]: null });
  } else {
    await storageArea.set({ [panelConversationKey(slot)]: null });
  }
}

/**
 * Releases a closed panel's slot.
 *
 * Only the conversation is given up, so another panel may claim it; the model
 * choice is preserved to match `openPanelSlot`. No other slot is read or
 * written — sibling panels keep their storage, stay mounted, and keep streaming.
 *
 * The composer draft (`lib/draft-store.ts`, keyed by window and slot) is
 * deliberately left alone for the same reason: closing a panel is a statement
 * about the panel, not about the text the user was still writing, and a later
 * split reusing this slot restores it. Nothing here has to know about it.
 */
export async function releasePanelSlot(
  storageArea: PanelStorageArea,
  slot: number,
  scope?: PanelScope,
): Promise<void> {
  if (scope) {
    await sessionPanelStorage.remove(scopeConversationKey(scope, slot));
  } else {
    await storageArea.remove(panelConversationKey(slot));
  }
}

/**
 * Points every occupied slot at a blank conversation.
 *
 * Called after the conversation database is wiped from the options page: the
 * pointers left behind would otherwise name conversations that no longer exist,
 * and the next panel to restore one would come up on a conversation the user
 * just deleted.
 *
 * Resets both the session-scoped keys (every window and tab scope) and the local
 * defaults.
 *
 * @returns The local keys that were reset, for logging/tests.
 */export async function resetPanelConversations(
  storageArea: PanelStorageArea,
): Promise<string[]> {
  const keys = Array.from({ length: MAX_SLOT_ID + 1 }, (_, slot) =>
    panelConversationKey(slot),
  );
  const stored = await storageArea.get(keys);
  const occupied = keys.filter((key) => key in stored);

  if (occupied.length > 0) {
    await storageArea.set(Object.fromEntries(occupied.map((key) => [key, null])));
  }

  // Also clear any session-scoped conversation keys across every scope.
  // Session storage keys are prefixed `w${id}` or `w${id}.t${tabId}`, so we
  // fetch all and filter.
  try {
    const allSession = await chrome.storage.session.get(null);
    const sessionConvKeys = Object.keys(allSession).filter((k) =>
      /^w\d+(?:\.t\d+)?_currentConversationId/.test(k),
    );
    if (sessionConvKeys.length > 0) {
      await chrome.storage.session.remove(sessionConvKeys);
    }
  } catch {
    // Session storage may not be available in all contexts (e.g. tests).
  }

  return occupied;
}

/**
 * A persisted provider/model pair, as stored under `panelModelKey`.
 */
interface PanelModelSelection {
  providerId: string;
  modelId: string;
}

/**
 * Drops every panel's model selection that no longer resolves against
 * `providers`, so deleting a provider or model in the options page cannot leave
 * a sidebar panel pointing at something that is gone.
 *
 * Walks every allocatable slot rather than the open panels: a closed panel keeps
 * its model choice on disk (see `releasePanelSlot`), and that stale choice must
 * not resurrect a deleted model when the slot is reused.
 *
 * Clearing the key (rather than writing a replacement) is deliberate:
 * `useModelSelection.loadData` already falls back to the first configured
 * model when the key is absent, and it is the single place that policy should
 * live.
 *
 * Also clears stale selections from session storage across every scope.
 *
 * @param providers The provider list *after* the deletion.
 * @returns The panel keys that were cleared, for logging/tests.
 */
export async function pruneStaleModelSelections(
  storageArea: PanelStorageArea,
  providers: { id: string; models: { id: string }[] }[],
): Promise<string[]> {
  const keys = Array.from({ length: MAX_SLOT_ID + 1 }, (_, slot) => panelModelKey(slot));
  const stored = await storageArea.get(keys);

  const stale = keys.filter((key) => {
    const selection = stored[key] as PanelModelSelection | null | undefined;
    if (!selection) return false;
    const provider = providers.find((p) => p.id === selection.providerId);
    return !provider?.models.some((m) => m.id === selection.modelId);
  });

  if (stale.length > 0) await storageArea.remove(stale);

  // Also prune session storage
  try {
    const allSession = await chrome.storage.session.get(null);
    const sessionModelKeys = Object.keys(allSession).filter((k) =>
      /^w\d+(?:\.t\d+)?_selectedModel/.test(k),
    );
    const staleSession = sessionModelKeys.filter((key) => {
      const selection = allSession[key] as PanelModelSelection | null | undefined;
      if (!selection) return false;
      const provider = providers.find((p) => p.id === selection.providerId);
      return !provider?.models.some((m) => m.id === selection.modelId);
    });
    if (staleSession.length > 0) {
      await chrome.storage.session.remove(staleSession);
    }
  } catch {
    // Session storage may not be available in all contexts.
  }

  return stale;
}

/**
 * Carry a scope's per-panel state over to another scope of the same window.
 *
 * Only called when the panel's scope *kind* changes — the `panelScope` setting
 * moving between window and tab. A tab switch is not a migration: two tabs are
 * two independent scopes and must not exchange state.
 *
 * Existing values in `to` always win. A tab that already has a conversation of
 * its own keeps it; the user's last window-level conversation does not silently
 * replace it. Keys the target does not have yet are filled in, which is what
 * makes the switch look like "the same conversation is now tab-scoped" instead
 * of "my chat vanished and a blank one appeared".
 *
 * Awaited by the resolver before the new scope is published, so the panel that
 * mounts afterwards restores from keys that are already there.
 */
export async function copyScopeState(from: PanelScope, to: PanelScope): Promise<void> {
  if (scopeKey(from) === scopeKey(to)) return;

  const sources: string[] = [];
  const targets: string[] = [];
  for (let slot = 0; slot <= MAX_SLOT_ID; slot += 1) {
    sources.push(scopeConversationKey(from, slot), scopeModelKey(from, slot));
    targets.push(scopeConversationKey(to, slot), scopeModelKey(to, slot));
  }
  sources.push(scopeLayoutKey(from), scopeOrderKey(from));
  targets.push(scopeLayoutKey(to), scopeOrderKey(to));

  const [sourceValues, targetValues] = await Promise.all([
    sessionPanelStorage.get(sources),
    sessionPanelStorage.get(targets),
  ]);

  const moved: Record<string, unknown> = {};
  sources.forEach((sourceKey, index) => {
    const targetKey = targets[index]!;
    if (targetValues[targetKey] !== undefined) return;
    const value = sourceValues[sourceKey];
    if (value !== undefined) moved[targetKey] = value;
  });

  if (Object.keys(moved).length > 0) await sessionPanelStorage.set(moved);
}

// ─── Split-view layout, per scope ───────────────────────────────────────────

/**
 * The panel order a scope opens with.
 *
 * A window scope keeps the historical rule: the global `splitViewLayout` is the
 * default, so a new window opens on the split the user last used. A tab scope is
 * a workspace of its own — it restores the order it last had, and a tab that has
 * never been seen opens on a single panel, which is what "a new tab behaves like
 * a new window" means here.
 *
 * Kept here rather than in the component so "which key owns which scope's layout"
 * has exactly one answer.
 */
export async function readScopeOrder(
  scope: PanelScope | null,
  windowDefault: readonly number[],
): Promise<number[]> {
  if (!scope || !isTabScope(scope)) return [...windowDefault];
  const key = scopeOrderKey(scope);
  try {
    const stored = await sessionPanelStorage.get(key);
    const order = (stored[key] as { order?: unknown } | undefined)?.order;
    return Array.isArray(order) ? (order as number[]) : defaultOrder(1);
  } catch {
    // Unreadable session storage: the single-panel default cannot surprise anyone.
    return defaultOrder(1);
  }
}

/**
 * Persist the order a scope is showing.
 *
 * A window scope keeps writing the global default (so the next window inherits
 * it); a tab scope writes only its own session key, so one tab's split never
 * shows up in another.
 */
export async function writeScopeOrder(
  scope: PanelScope | null,
  order: number[],
): Promise<void> {
  if (scope && isTabScope(scope)) {
    await sessionPanelStorage.set({ [scopeOrderKey(scope)]: { order } });
    return;
  }
  await storage.setSplitViewLayout({ order });
}

/**
 * Publish the visible layout for whoever names panels by screen position.
 *
 * Only a window scope also writes the global copy: that is the backward
 * compatible single-window contract other pages still read, and writing it from a
 * tab scope would let one tab overwrite another's idea of the layout.
 */
export async function writeVisibleLayout(
  scope: PanelScope | null,
  order: number[],
): Promise<void> {
  if (!scope) return;
  await sessionPanelStorage.set({ [scopeLayoutKey(scope)]: { order } });
  if (!isTabScope(scope)) await storage.setSplitViewVisible({ order });
}

// ─── Ownership of the conversation pointer ─────────────────────────────────

/**
 * Who may write `{scope}_currentConversationId_{slot}`: **the panel only**.
 *
 * The key answers "which chat is the user looking at here", and only the panel
 * knows that. The turn host used to write it too (whenever a slot adopted a
 * conversation), which is how a parked slot's background compaction put *its*
 * conversation back into the panel's key and dragged the view away from the chat
 * the user had opened. The host may only **clear** a pointer: when the conversation
 * moves to another scope, or when the conversation is deleted.
 */
export async function clearConversationPointers(conversationId: string): Promise<void> {
  const all = await storageGet('session', null);
  const doomed = Object.entries(all)
    .filter(([key, value]) => value === conversationId && scopeOfConversationKey(key) !== null)
    .map(([key]) => key);
  if (doomed.length > 0) await storageRemove('session', doomed);
}

/** `w12_currentConversationId_1` → the scope it belongs to, or `null`. */
function scopeOfConversationKey(key: string): PanelScope | null {
  const suffix = key.lastIndexOf('_currentConversationId');
  if (suffix <= 0) return null;
  return parseScopeKey(key.slice(0, suffix));
}

/**
 * Forget everything stored for one scope: the panel that owned it is gone.
 *
 * Called when a tab closes (tab scope) so a long session does not accumulate a
 * pointer, a model choice and a layout for every tab it ever opened. Best effort:
 * the keys are session-scoped and disappear on restart anyway.
 */
export async function clearScopeState(scope: PanelScope): Promise<void> {
  const keys: string[] = [];
  for (let slot = 0; slot <= MAX_SLOT_ID; slot += 1) {
    keys.push(scopeConversationKey(scope, slot), scopeModelKey(scope, slot));
  }
  keys.push(scopeLayoutKey(scope), scopeOrderKey(scope));
  await storageRemove('session', keys);
}
