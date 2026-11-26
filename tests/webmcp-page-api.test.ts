/**
 * @vitest-environment jsdom
 *
 * Page-side WebMCP access contract.
 *
 * Chrome 150+ moved WebMCP to `document.modelContext` and removed
 * `navigator.modelContextTesting`. These tests pin the API preference order —
 * native producer API first, testing API only as a legacy fallback — because the
 * original bug was a monitor that could only see the testing API and therefore
 * reported an empty tool list on every current Chrome.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  executePageTool,
  getPageModelContextStatus,
  listPageTools,
  onPageToolsChanged,
} from '@/lib/mcp/webmcp-page-api';

function install(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    configurable: true,
    writable: true,
    value,
  });
}

function remove(target: object, key: string): void {
  delete (target as Record<string, unknown>)[key];
}

beforeEach(() => {
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  remove(document, 'modelContext');
  remove(navigator, 'modelContext');
  remove(navigator, 'modelContextTesting');
  vi.restoreAllMocks();
});

describe('tool discovery', () => {
  it('lists tools through document.modelContext.getTools() with no testing API', async () => {
    install(document, 'modelContext', {
      getTools: vi.fn(async () => [
        {
          name: 'video_info',
          description: 'Read video info',
          // Native Chromium returns a JSON string here, not an object.
          inputSchema:
            '{"type":"object","properties":{"bvid":{"type":"string"}}}',
        },
      ]),
    });

    await expect(listPageTools()).resolves.toEqual([
      {
        name: 'video_info',
        description: 'Read video info',
        inputSchema: {
          type: 'object',
          properties: { bvid: { type: 'string' } },
        },
      },
    ]);
  });

  it('falls back to navigator.modelContextTesting.listTools() when no producer API exists', async () => {
    install(navigator, 'modelContextTesting', {
      listTools: () => [
        { name: 'legacy', description: 'Old engine', inputSchema: { type: 'object' } },
      ],
    });

    await expect(listPageTools()).resolves.toEqual([
      { name: 'legacy', description: 'Old engine', inputSchema: { type: 'object' } },
    ]);
  });

  it('prefers the native list over a testing shim', async () => {
    install(document, 'modelContext', {
      getTools: async () => [{ name: 'native', description: '', inputSchema: '{}' }],
    });
    install(navigator, 'modelContextTesting', {
      listTools: () => [{ name: 'stale', description: '', inputSchema: '{}' }],
    });

    await expect(listPageTools()).resolves.toMatchObject([{ name: 'native' }]);
  });

  it('uses the navigator.modelContext alias only when the document surface is absent', async () => {
    install(navigator, 'modelContext', {
      getTools: async () => [{ name: 'alias', description: '', inputSchema: '{}' }],
    });

    await expect(listPageTools()).resolves.toMatchObject([{ name: 'alias' }]);
  });

  it('does not touch navigator.modelContext when the document surface answers', async () => {
    install(document, 'modelContext', {
      getTools: async () => [{ name: 'doc', description: '', inputSchema: '{}' }],
    });

    const readNavigator = vi.fn();
    Object.defineProperty(navigator, 'modelContext', {
      configurable: true,
      get: readNavigator,
    });

    await listPageTools();

    // The polyfill aliases this name through a deprecation-warning getter.
    expect(readNavigator).not.toHaveBeenCalled();
  });

  it('drops malformed entries and normalises broken schemas', async () => {
    install(document, 'modelContext', {
      getTools: async () => [
        null,
        { name: '' },
        { name: 42 },
        { name: 'ok', description: 7, inputSchema: 'not json' },
        { name: 'object-schema', inputSchema: { type: 'object', properties: {} } },
      ],
    });

    await expect(listPageTools()).resolves.toEqual([
      {
        name: 'ok',
        description: '',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'object-schema',
        description: '',
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
  });

  it('returns [] when nothing exposes tools', async () => {
    await expect(listPageTools()).resolves.toEqual([]);
  });
});

describe('tool execution', () => {
  it('executes the descriptor returned by getTools() with object arguments', async () => {
    const descriptor = {
      name: 'do_thing',
      description: 'Does a thing',
      inputSchema: '{}',
    };
    const executeTool = vi.fn(async () => '{"content":[]}');
    install(document, 'modelContext', {
      getTools: async () => [descriptor],
      executeTool,
    });

    await expect(executePageTool('do_thing', { bvid: 'BV1' })).resolves.toEqual({
      success: true,
      result: '{"content":[]}',
    });
    expect(executeTool).toHaveBeenCalledWith(descriptor, { bvid: 'BV1' });
  });

  it('passes a JSON string to the v4 polyfill context, which marks itself', async () => {
    const descriptor = { name: 'poly', description: '', inputSchema: '{}' };
    const context = {
      __isWebMCPPolyfill: true,
      getTools: async () => [descriptor],
      executeTool: vi.fn(async () => '{"poly":true}'),
    };
    install(document, 'modelContext', context);

    await executePageTool('poly', { bvid: 'BV1' });

    expect(context.executeTool).toHaveBeenCalledWith(descriptor, '{"bvid":"BV1"}');
  });

  it('never sends a string to a native binding, even when a page forges the polyfill marker', async () => {
    const descriptor = { name: 'native', description: '', inputSchema: '{}' };
    const executeTool = vi.fn(async () => '{"ok":true}');
    // `Function.prototype.toString` reports `[native code]` for the binding, so
    // that is what a native `executeTool` looks like from JavaScript.
    const nativeSource = vi
      .spyOn(Function.prototype, 'toString')
      .mockImplementation(function (this: unknown) {
        return this === executeTool
          ? 'function executeTool() { [native code] }'
          : '';
      });
    install(document, 'modelContext', {
      __isWebMCPPolyfill: true,
      getTools: async () => [descriptor],
      executeTool,
    });

    try {
      await executePageTool('native', {});
    } finally {
      nativeSource.mockRestore();
    }

    expect(executeTool).toHaveBeenCalledWith(descriptor, {});
  });

  it('names the encoding and the caller argument type when execution fails', async () => {
    install(document, 'modelContext', {
      getTools: async () => [{ name: 'boom', description: '', inputSchema: '{}' }],
      executeTool: async () => {
        throw new Error("Failed to execute 'executeTool' on 'ModelContext'");
      },
    });

    await expect(executePageTool('boom', '{}')).resolves.toEqual({
      success: false,
      error:
        "Failed to execute 'executeTool' on 'ModelContext' " +
        '[WebMCP sent object arguments; caller passed string]',
    });
  });

  it('accepts a JSON string from an older caller after parsing it once', async () => {
    const executeTool = vi.fn(async () => '{"ok":true}');
    install(document, 'modelContext', {
      getTools: async () => [{ name: 'ok', description: '', inputSchema: '{}' }],
      executeTool,
    });

    await executePageTool('ok', '{"bvid":"BV1"}');

    expect(executeTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'ok' }),
      { bvid: 'BV1' },
    );
  });

  it('rejects arguments that are not a JSON object', async () => {
    const executeTool = vi.fn();
    install(document, 'modelContext', {
      getTools: async () => [{ name: 'obj', description: '', inputSchema: '{}' }],
      executeTool,
    });

    await expect(executePageTool('obj', '[1,2]')).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/JSON object.*received string/i),
    });
    expect(executeTool).not.toHaveBeenCalled();
  });

  it('serialises object results so the bridge can forward a string', async () => {
    install(document, 'modelContext', {
      getTools: async () => [{ name: 'obj', description: '', inputSchema: '{}' }],
      executeTool: async () => ({ ok: true }),
    });

    await expect(executePageTool('obj', '{}')).resolves.toEqual({
      success: true,
      result: '{"ok":true}',
    });
  });

  it('falls back to modelContextTesting.executeTool(name, args)', async () => {
    install(navigator, 'modelContextTesting', {
      listTools: () => [{ name: 'legacy', description: '', inputSchema: '{}' }],
      executeTool: vi.fn(async () => '{"legacy":true}'),
    });

    await expect(executePageTool('legacy', '{}')).resolves.toEqual({
      success: true,
      result: '{"legacy":true}',
    });
  });

  it('surfaces a page execution error without retrying through the fallback', async () => {
    const testingExecute = vi.fn(async () => '{"never":true}');
    install(document, 'modelContext', {
      getTools: async () => [{ name: 'boom', description: '', inputSchema: '{}' }],
      executeTool: async () => {
        throw new Error('tool exploded');
      },
    });
    install(navigator, 'modelContextTesting', {
      executeTool: testingExecute,
    });

    await expect(executePageTool('boom', '{}')).resolves.toEqual({
      success: false,
      error: 'tool exploded [WebMCP sent object arguments; caller passed string]',
    });
    // Retrying a side-effecting tool would run it twice.
    expect(testingExecute).not.toHaveBeenCalled();
  });

  it('reports a tool that unregistered after discovery instead of executing stale state', async () => {
    const executeTool = vi.fn();
    install(document, 'modelContext', {
      getTools: async () => [],
      executeTool,
    });

    const result = await executePageTool('gone', '{}');

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no longer registered/);
    expect(executeTool).not.toHaveBeenCalled();
  });

  it('reports a page with no execution API', async () => {
    await expect(executePageTool('anything', '{}')).resolves.toMatchObject({
      success: false,
      error: expect.stringMatching(/no WebMCP execution API/i),
    });
  });

  it('rejects a missing tool name', async () => {
    await expect(executePageTool(undefined, '{}')).resolves.toMatchObject({
      success: false,
    });
  });
});

describe('tool change subscription', () => {
  it('listens on both the native context and the testing shim, and unsubscribes', () => {
    const documentContext = Object.assign(new EventTarget(), {
      getTools: async () => [],
    });
    const testingContext = Object.assign(new EventTarget(), {
      listTools: () => [],
    });
    install(document, 'modelContext', documentContext);
    install(navigator, 'modelContextTesting', testingContext);

    const listener = vi.fn();
    const dispose = onPageToolsChanged(listener);

    documentContext.dispatchEvent(new Event('toolchange'));
    testingContext.dispatchEvent(new Event('toolchange'));
    expect(listener).toHaveBeenCalledTimes(2);

    dispose();
    documentContext.dispatchEvent(new Event('toolchange'));
    testingContext.dispatchEvent(new Event('toolchange'));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('uses registerToolsChangedCallback when the shim has no EventTarget surface', () => {
    const callbacks: Array<() => void> = [];
    install(navigator, 'modelContextTesting', {
      registerToolsChangedCallback: (callback: () => void) => {
        callbacks.push(callback);
      },
    });

    const listener = vi.fn();
    onPageToolsChanged(listener);
    callbacks[0]?.();

    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('capability snapshot', () => {
  it('describes a native-only page', () => {
    install(document, 'modelContext', {
      getTools: async () => [],
      executeTool: async () => null,
    });

    expect(getPageModelContextStatus()).toEqual({
      source: 'document',
      canListTools: true,
      canExecuteTools: true,
      hasTestingApi: false,
    });
  });

  it('describes an empty page', () => {
    expect(getPageModelContextStatus()).toEqual({
      source: 'none',
      canListTools: false,
      canExecuteTools: false,
      hasTestingApi: false,
    });
  });
});
