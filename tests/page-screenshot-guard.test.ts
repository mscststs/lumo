/**
 * The guards around `page_screenshot`'s viewport capture.
 *
 * Every case here used to reach the caller as a bare platform sentence —
 * `MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND`, "Extension manifest must request
 * permission", `No tab with id: 42` — with no next step. To a model that reads
 * tool output, that is indistinguishable from a broken tool, which is why the
 * same call was rewritten instead of retried.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageInteractMcpServer } from '@/lib/mcp/servers/page-interact';

const TAB_ID = 42;
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgo=';

/** Calls captured from the stubbed `chrome.tabs.get`. */
let tabsGet: ReturnType<typeof vi.fn>;
/** Calls captured from the stubbed `chrome.tabs.captureVisibleTab`. */
let capture: ReturnType<typeof vi.fn>;

function screenshot(args: Record<string, unknown>) {
  const definition = new PageInteractMcpServer().getAITools().page_screenshot as {
    execute: (input: Record<string, unknown>, context?: unknown) => Promise<unknown>;
  };
  return definition.execute(args, {});
}

beforeEach(() => {
  tabsGet = vi.fn(async () => ({ id: TAB_ID, active: true, windowId: 3, url: 'https://example.com/' }));
  capture = vi.fn(async () => PNG_DATA_URL);
  vi.stubGlobal('chrome', {
    tabs: {
      get: tabsGet,
      update: vi.fn(async () => ({})),
      captureVisibleTab: capture,
    },
    scripting: { executeScript: vi.fn(async () => [{ result: undefined }]) },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('page_screenshot viewport', () => {
  it('waits out the capture quota instead of failing the call', async () => {
    capture
      .mockRejectedValueOnce(
        new Error('This request exceeds the MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota.'),
      )
      .mockResolvedValueOnce(PNG_DATA_URL);

    const result = (await screenshot({ tabId: TAB_ID })) as { content: Array<{ type: string }> };

    expect(capture).toHaveBeenCalledTimes(2);
    expect(result.content[0]).toMatchObject({ type: 'image' });
  });

  it('names an uncapturable page instead of leaking a permission error', async () => {
    tabsGet.mockResolvedValueOnce({ id: TAB_ID, active: true, windowId: 3, url: 'about:blank' });

    const result = (await screenshot({ tabId: TAB_ID })) as { error: string };

    expect(result.error).toContain('about:blank');
    expect(result.error).not.toContain('manifest');
    expect(capture).not.toHaveBeenCalled();
  });

  it('turns a closed tab into the command that recovers the id', async () => {
    tabsGet.mockRejectedValueOnce(new Error('No tab with id: 42.'));

    const result = (await screenshot({ tabId: TAB_ID })) as { error: string };

    expect(result.error).toContain('browser_tabs');
  });

  it('still reports a non-quota capture failure as it came', async () => {
    capture.mockRejectedValueOnce(new Error('The tab was closed.'));

    await expect(screenshot({ tabId: TAB_ID })).rejects.toThrow('The tab was closed.');
  });
});
