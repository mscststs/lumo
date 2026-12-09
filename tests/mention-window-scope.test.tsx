// @vitest-environment jsdom
/**
 * The `@` picker must lead with the tab of the window it is open in.
 *
 * The picker reads `chrome.tabs.query({})`, which spans **every** window, and
 * each window contributes its own `active: true` tab. The old comparator only
 * asked "is this tab active", so it returned `0` for two tabs in different
 * windows; a stable sort then preserved the browser's own order (window id
 * ascending), and typing `@` in window B offered window A's active tab first.
 *
 * The contract now: the composer's window — from `WindowIdContext`, the one
 * source — owns the head of the list, its active tab first, then its tabs by
 * recency. Other windows follow after every tab of the composer's window. Without
 * a provider the order degrades to "active, then recently active", which is
 * documented: guessing a window would put another window's tab at the head again.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, waitFor } from '@testing-library/react';
import { ChatInput } from '@/components/chat/ChatInput';
import { WindowIdContext } from '@/lib/platform/window-id';
import type { UISettings } from '@/types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const settings = { pasteThreshold: 500, sendKey: 'enter' } as UISettings;

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getUISettings: async () => settings,
    getMentionSettings: async () => ({ enabled: true, tabsEnabled: true, filesEnabled: true }),
  },
}));

vi.mock('@/lib/platform/use-storage-watch', () => ({
  useStorageWatch: () => {},
}));

// The file library needs IndexedDB; the ordering under test is about tabs.
vi.mock('@/lib/mcp', () => ({
  fileStorage: { listFiles: async () => [] },
}));

vi.mock('@/store/useCommands', () => ({
  useEnabledCommands: () => [],
  useCommandSettings: () => ({
    settings: { enabled: true, applyTiming: 'send', userCommands: [], disabledBuiltins: [] },
    isLoaded: true,
    setSettings: async () => {},
  }),
}));

/**
 * Two windows in the order the browser reports them — window 1 first, because
 * its id is lower. `tabs.query({})` gives exactly this array.
 */
const TABS = [
  { id: 101, windowId: 1, index: 0, active: true, title: 'A active', url: 'https://a.example', lastAccessed: 900 },
  { id: 102, windowId: 1, index: 1, active: false, title: 'A background', url: 'https://a2.example', lastAccessed: 100 },
  { id: 201, windowId: 2, index: 0, active: false, title: 'B strip first', url: 'https://b1.example', lastAccessed: 500 },
  { id: 202, windowId: 2, index: 1, active: true, title: 'B active', url: 'https://b2.example', lastAccessed: 800 },
  { id: 203, windowId: 2, index: 2, active: false, title: 'B recent', url: 'https://b3.example', lastAccessed: 950 },
];

function stubChrome() {
  const query = vi.fn(async () => TABS);
  const getCurrent = vi.fn(async () => ({ id: 2 }));
  vi.stubGlobal('chrome', {
    tabs: { query },
    windows: { getCurrent },
  });
  return { query, getCurrent };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const baseProps = {
  isStreaming: false,
  canAcceptImages: false,
  onSend: vi.fn(),
  onStop: vi.fn(),
  isInternalDrag: false,
};

function type(textarea: HTMLTextAreaElement, value: string) {
  fireEvent.change(textarea, { target: { value } });
  textarea.setSelectionRange(value.length, value.length);
  fireEvent.select(textarea);
}

/** Labels of the open picker's rows, top to bottom. */
function rowLabels(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[role="option"]')].map((row) => {
    const label = row.querySelector('span');
    return label?.textContent?.trim() ?? '';
  });
}

async function openPicker(container: HTMLElement, textarea: HTMLTextAreaElement) {
  type(textarea, '@');
  await waitFor(() => {
    expect(container.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
  });
  return rowLabels(container);
}

describe('mention ordering across windows', () => {
  it("leads with the composer window's active tab", async () => {
    stubChrome();
    const { container } = render(
      <WindowIdContext.Provider value={2}>
        <ChatInput {...baseProps} />
      </WindowIdContext.Provider>,
    );
    const textarea = container.querySelector('textarea')!;

    expect(await openPicker(container, textarea)).toEqual([
      'B active',
      'B recent',
      'B strip first',
      'A active',
      'A background',
    ]);
  });

  it('degrades to a window-agnostic order when no provider is mounted', async () => {
    const { getCurrent } = stubChrome();
    const { container } = render(<ChatInput {...baseProps} />);
    const textarea = container.querySelector('textarea')!;

    const labels = await openPicker(container, textarea);

    // Deliberately no second source of truth: the resolver does not go looking for
    // a window of its own, because a guessed one reorders the list for the wrong
    // window. Everything active leads, ties broken by recency and strip order.
    expect(getCurrent).not.toHaveBeenCalled();
    expect(labels.slice(0, 2)).toEqual(['A active', 'B active']);
    expect(labels).toHaveLength(5);
  });
});
