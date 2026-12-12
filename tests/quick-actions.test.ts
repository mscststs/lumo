import { describe, it, expect } from 'vitest';
import en from '@/i18n/locales/en.json';

import {
  QUICK_ACTIONS,
  QUICK_ACTION_PARENT_IDS,
  findQuickAction,
  quickActionsForScope,
} from '@/lib/prompt/quick-actions';

describe('quick action registry', () => {
  it('has unique ids', () => {
    const ids = QUICK_ACTIONS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('never collides with the scope parent menu ids', () => {
    // A child sharing its parent's id would make `chrome.contextMenus.create`
    // throw and silently drop the rest of the menu.
    const parentIds = new Set(Object.values(QUICK_ACTION_PARENT_IDS));
    for (const action of QUICK_ACTIONS) {
      expect(parentIds.has(action.id)).toBe(false);
    }
  });

  it('resolves every action by id', () => {
    for (const action of QUICK_ACTIONS) {
      expect(findQuickAction(action.id)).toBe(action);
    }
    expect(findQuickAction('nope')).toBeUndefined();
  });

  it('covers every scope with at least one action', () => {
    // An empty scope would register a parent menu that can never be opened.
    for (const scope of ['page', 'selection', 'image'] as const) {
      expect(quickActionsForScope(scope).length).toBeGreaterThan(0);
    }
  });

  it('only flags actions that carry a prompt as auto-sendable', () => {
    // Auto-sending an action with no prompt would fire an empty request.
    for (const action of QUICK_ACTIONS) {
      if (action.autoSend) expect(action.promptKey).toBeTruthy();
    }
  });

  it('names copy the bundles actually carry', () => {
    // Two different readers, two different homes: the worker renders `menu` from
    // its statically bundled table, the panel resolves prompts through i18next.
    // A key that exists in neither is a menu item whose text is a raw path.
    const prompts = en.sidebar.quickActionPrompt as Record<string, string>;
    for (const action of QUICK_ACTIONS) {
      expect((en.menu as Record<string, string>)[action.titleKey], `menu label for ${action.id}`).toBeTruthy();
      if (action.promptKey) {
        expect(prompts[action.promptKey], `prompt for ${action.id}`).toBeTruthy();
      }
    }
  });
});
