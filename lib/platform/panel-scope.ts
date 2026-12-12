/**
 * The side panel's scope: which browser state one panel document is about.
 *
 * A Chrome side panel is a **window-level** surface — one per window, shared by
 * every tab. Two scopes are possible for the same surface:
 *
 * - `window` (`tabId: null`) — the panel is about its window. Switching tabs
 *   keeps the conversation. This is the shipped default.
 * - `tab` (`tabId: number`) — the panel is about the active tab. Switching tabs
 *   swaps which tab's conversation, layout and drafts are on screen; the other
 *   tab's slots keep running in the offscreen turn host.
 *
 * A scope is therefore *identity*, not a setting: every per-panel key (session
 * pointers, split-view layout, drafts, the turn host's slot table) is derived
 * from `(scope, slot)`. Centralising the derivation here is what keeps the
 * window-scoped keys byte-identical to the ones this build already ships, so
 * window mode needs no migration and no dual-read path.
 *
 * Pure functions only: this module is imported by the offscreen turn host, the
 * side panel document and the options page, none of which may pull React or the
 * `chrome.tabs` surface through a key generator.
 */

import type { PanelScopeMode } from '@/lib/settings/panel-scope-mode';

/** Which browser state one panel document is about. */
export interface PanelScope {
  windowId: number;
  /** `null` for a window-scoped panel, a tab id for a tab-scoped one. */
  tabId: number | null;
}

/** The panel is about its window (the shipped behaviour). */
export function windowScope(windowId: number): PanelScope {
  return { windowId, tabId: null };
}

/** The panel is about one tab. */
export function tabScope(windowId: number, tabId: number): PanelScope {
  return { windowId, tabId };
}

/** Whether the scope is about a single tab rather than the whole window. */
export function isTabScope(scope: PanelScope): boolean {
  return scope.tabId !== null;
}

/**
 * The scope a panel resolves to, for a mode and a subject.
 *
 * `usePanelScopeSync` derives the same value from the live document; this is the
 * pure half of that derivation, for the contexts that have to name a panel
 * without being it — the worker addressing a right-click action at the panel it
 * opens (see `contextMenuPendingKey`). One rule in one place, so "which panel is
 * this setting about" cannot be answered two ways.
 */
export function scopeForMode(
  mode: PanelScopeMode,
  windowId: number,
  tabId: number,
): PanelScope {
  return mode === 'tab' ? tabScope(windowId, tabId) : windowScope(windowId);
}

export function sameScope(
  a: PanelScope | null | undefined,
  b: PanelScope | null | undefined,
): boolean {
  if (!a || !b) return a === b;
  return a.windowId === b.windowId && a.tabId === b.tabId;
}

/**
 * Canonical string form, used as the prefix of every per-scope storage key.
 *
 * - window scope: `w12`
 * - tab scope: `w12.t34`
 *
 * Window form matches the keys this build already writes
 * (`w12_currentConversationId`, `w12_splitViewVisible`), which is the
 * compatibility contract of this module.
 */
export function scopeKey(scope: PanelScope): string {
  return scope.tabId === null
    ? `w${scope.windowId}`
    : `w${scope.windowId}.t${scope.tabId}`;
}

const SCOPE_KEY_PATTERN = /^w(\d+)(?:\.t(\d+))?$/;

/** Inverse of {@link scopeKey}; `null` for anything malformed. */
export function parseScopeKey(key: string): PanelScope | null {
  const match = SCOPE_KEY_PATTERN.exec(key);
  if (!match) return null;
  const windowId = Number(match[1]);
  if (!Number.isSafeInteger(windowId)) return null;
  if (match[2] === undefined) return { windowId, tabId: null };
  const tabId = Number(match[2]);
  return Number.isSafeInteger(tabId) ? { windowId, tabId } : null;
}

/**
 * The turn host's slot-table key.
 *
 * Window scope keeps the historical `${scopeKey}:p${slot}` shape
 * (`w12:p0`). A tab-scoped slot is a *different* slot: the host must not hand a
 * tab's live turn to another tab's panel.
 */
export function bindingKey(scope: PanelScope, slot: number): string {
  return `${scopeKey(scope)}:p${slot}`;
}

/**
 * Composer-draft key prefix.
 *
 * Drafts predate `scopeKey` and use `${windowId}:${slot}`. That shape is part of
 * the IndexedDB record format (`parseComposerDraftKey` reads it back), so the tab
 * dimension is appended the same way `scopeKey` does instead of renaming the
 * window form — a rename would orphan every draft on disk.
 */
export function draftScopeKey(scope: PanelScope): string {
  return scope.tabId === null
    ? `${scope.windowId}`
    : `${scope.windowId}.t${scope.tabId}`;
}

/**
 * The inputs that decide a panel's scope, as plain values.
 *
 * Separated from the hook that gathers them so the decision — including the two
 * "not resolvable yet" states — can be asserted without React, a settings blob or
 * a browser.
 */
interface ScopeResolution {
  windowId: number | null;
  /** `null` while the settings blob has not been read yet. */
  mode: PanelScopeMode | null;
  /**
   * The window's active tab: `undefined` before the answer arrives, `null` when
   * the browser could not answer.
   */
  activeTabId: number | null | undefined;
  /** Whether this platform has a `sidePanel` API to follow the tab with. */
  supported: boolean;
}

/**
 * Resolve the scope, or `null` when it is not knowable yet.
 *
 * Unresolved is deliberately distinct from window scope: a panel that mounted
 * against a guessed scope would restore the wrong conversation. The two
 * degradations — no `sidePanel` API, and a tab query that failed — fall back to
 * window scope instead, because a working panel beats no panel.
 */
export function resolveScope(input: ScopeResolution): PanelScope | null {
  const { windowId, mode, activeTabId, supported } = input;
  if (windowId == null || mode == null) return null;
  if (mode !== 'tab' || !supported) return windowScope(windowId);
  if (activeTabId === undefined) return null;
  return activeTabId == null ? windowScope(windowId) : tabScope(windowId, activeTabId);
}

/**
 * Apply a live active-tab observation to a panel document's scope input.
 *
 * A tab-scoped panel document used to die the moment the panel closed, so
 * "follow the window's active tab" was always right. Tab-owned panels
 * (`lib/platform/panel-ownership.ts`) keep the document alive while the panel is
 * hidden, and then the active tab is somebody else's tab: following it would
 * repoint this document — and the host slot its turn is attached to — at a tab it
 * does not belong to. A document that is not on screen therefore keeps the tab it
 * had, and re-reads the strip when it becomes visible again.
 *
 * Freezing is also what keeps several tab-owned documents safe: each one is
 * visible on its own tab and frozen at it otherwise, so two of them never claim
 * the same `(scope, slot)`.
 */
export function observeActiveTab(
  previous: number | null | undefined,
  observed: number | null,
  visible: boolean,
): number | null | undefined {
  return visible ? observed : previous;
}
