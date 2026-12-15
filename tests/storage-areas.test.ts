/**
 * `chrome.storage.session` is a different area from `local`.
 *
 * The panel-scope pointers (the conversation and model a tab or window is
 * showing) are required to live in session storage: tab ids are valid only for
 * one browser session, so a restart must drop them. The shared test double used
 * to alias both areas to one Map, which made a pointer written to the wrong area
 * pass every test.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installChrome } from './helpers/mocks';
import { onStorageChange, storageSet } from '@/lib/platform/runtime-storage';
import {
  localPanelStorage,
  openPanelSlot,
  scopeConversationKey,
} from '@/lib/platform/panel-storage';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('chrome storage areas', () => {
  it('writes a tab-scoped panel pointer to session storage, not local', async () => {
    const chrome = installChrome();
    const scope = { windowId: 12, tabId: 34 };
    const key = scopeConversationKey(scope, 0);

    await openPanelSlot(localPanelStorage, 0, scope);

    expect(chrome.data.has(key)).toBe(false);
    expect(chrome.session.data.get(key)).toBeNull();
  });

  it('reports which area a change came from', async () => {
    installChrome();
    const areas: string[] = [];
    onStorageChange((area) => areas.push(area));

    await storageSet('session', { a: 1 });
    await storageSet('local', { b: 2 });

    expect(areas).toEqual(['session', 'local']);
  });
});
