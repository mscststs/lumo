/**
 * `page_wait` must fail for the reason it actually failed.
 *
 * Two faults looked identical from the panel: a target Chrome refuses to script
 * (a malformed `tabId`, a closed tab) and a condition that never became true.
 * Both ended as `Timeout waiting for condition` after the full deadline, which
 * sent every investigation at the page expression. These tests pin the split:
 * unusable targets report immediately, restricted pages keep their CDP path.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { PageInteractMcpServer } from '@/lib/mcp/servers/page-interact';
import { attachedTabs } from '@/lib/mcp/session-store';

const CHROME_IDL_ERROR =
  "Error in invocation of scripting.executeScript(scripting.ScriptInjection injection, optional function callback): " +
  "Error at parameter 'injection': Error at property 'target': Error at property 'tabId': " +
  'Invalid type: expected integer, found string.';

type Stub = {
  executeScript: ReturnType<typeof vi.fn>;
  query: ReturnType<typeof vi.fn>;
  attach: ReturnType<typeof vi.fn>;
  sendCommand: ReturnType<typeof vi.fn>;
};

function installChrome({ scriptError }: { scriptError?: Error } = {}): Stub {
  const storage = new Map<string, unknown>();
  const executeScript = vi.fn(async () => {
    if (scriptError) throw scriptError;
    return [{ result: { ok: true, value: true } }];
  });
  const query = vi.fn(async () => [{ id: 7 }]);
  const attach = vi.fn(async () => undefined);
  const sendCommand = vi.fn(async () => ({ result: { type: 'boolean', value: true } }));

  (globalThis as unknown as { chrome: unknown }).chrome = {
    tabs: { query, sendMessage: vi.fn(async () => undefined) },
    scripting: { executeScript },
    debugger: { attach, detach: vi.fn(), sendCommand },
    storage: {
      session: {
        async get(key: string) {
          return { [key]: storage.get(key) };
        },
        async set(payload: Record<string, unknown>) {
          for (const [key, value] of Object.entries(payload)) storage.set(key, value);
        },
      },
    },
  };

  return { executeScript, query, attach, sendCommand };
}

function pageWait() {
  const tool = new PageInteractMcpServer().getAITools().page_wait as unknown as {
    execute: (args: unknown, options: unknown) => Promise<unknown>;
  };
  return (args: Record<string, unknown>) => tool.execute(args, {});
}

afterEach(async () => {
  await attachedTabs.clear();
  vi.unstubAllGlobals();
});

describe('page_wait: tabId validation', () => {
  it('names the argument instead of letting Chrome reject it', async () => {
    const chromeStub = installChrome();

    const result = (await pageWait()({ condition: 'true', tabId: '1666641139' })) as { error: string };

    expect(result.error).toContain('tabId must be a positive integer (received "1666641139")');
    expect(chromeStub.executeScript).not.toHaveBeenCalled();
    expect(chromeStub.query).not.toHaveBeenCalled();
  });

  it('rejects non-integer numbers', async () => {
    installChrome();
    const result = (await pageWait()({ condition: 'true', tabId: 1.5 })) as { error: string };
    expect(result.error).toContain('tabId must be a positive integer');
  });
});

describe('page_wait: error vs. timeout', () => {
  it('reports a Chrome argument rejection immediately, not as a timeout', async () => {
    const chromeStub = installChrome({ scriptError: new Error(CHROME_IDL_ERROR) });
    const started = Date.now();

    const result = (await pageWait()({
      condition: 'document.querySelectorAll(".bili-danmaku-x-dm").length > 3',
      timeout: 40000,
    })) as { error: string; timeout?: number };

    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.error).toContain('Cannot evaluate the condition on this tab');
    expect(result.error).toContain('Invalid type: expected integer, found string');
    expect(result.timeout).toBeUndefined();
    expect(chromeStub.executeScript).toHaveBeenCalledTimes(1);
  });

  it('still falls back to CDP when the page only forbids injection', async () => {
    const chromeStub = installChrome({
      scriptError: new Error('Cannot access a chrome:// URL'),
    });

    const result = await pageWait()({ condition: 'true', timeout: 1000 });

    expect(result).toMatchObject({ success: true, condition: 'true' });
    expect(chromeStub.attach).toHaveBeenCalledTimes(1);
    expect(chromeStub.sendCommand).toHaveBeenCalled();
  });

  it('reports a debugger target rejection instead of polling to the deadline', async () => {
    const chromeStub = installChrome({
      scriptError: new Error('Cannot access a chrome:// URL'),
    });
    chromeStub.sendCommand.mockRejectedValueOnce(new Error(CHROME_IDL_ERROR));
    const started = Date.now();

    const result = (await pageWait()({ condition: 'true', timeout: 40000 })) as { error: string };

    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.error).toContain('Cannot evaluate the condition on this tab');
    expect(result.error).toContain('Invalid type: expected integer, found string');
  });
});
