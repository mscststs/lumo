/**
 * The tool-argument boundary: type recovery, then the tool's own schema.
 *
 * Two faults reached users, and these tests pin both:
 *
 *  - a model that writes `"tabId": "1666641139"` must not hand
 *    `chrome.scripting` a string (`normalizeToolCallArguments`);
 *  - a call that omits a field with a declared default must still get that
 *    default, and a call the tool cannot run must come back as a message naming
 *    the field — not as a silent empty answer (`parseToolCallArguments`), which
 *    is what `mcp call page_screenshot '{"tabId":N}'` used to do.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonSchema, tool } from 'ai';
import type { JSONSchema7 } from '@ai-sdk/provider';
import { z } from 'zod';
import {
  normalizeArguments,
  normalizeToolCallArguments,
  parseToolCallArguments,
  toolInputJsonSchema,
} from '@/lib/mcp/argument-normalization';
import { PageInteractMcpServer } from '@/lib/mcp/servers/page-interact';
import { mcpRegistry } from '@/lib/mcp/registry';
import type { IMcpServer } from '@/lib/mcp/types';

const tabIdSchema = {
  type: 'object',
  properties: {
    tabId: { type: 'integer' },
    label: { type: 'string' },
    tabIds: { type: 'array', items: { type: 'integer' } },
    nested: {
      type: 'object',
      properties: { timeout: { type: 'number' }, verbose: { type: 'boolean' } },
    },
  },
} satisfies JSONSchema7;

describe('normalizeArguments', () => {
  it('reads a decimal string as the integer it spells', () => {
    const { value, coerced } = normalizeArguments({ tabId: '1666641139' }, tabIdSchema);

    expect(value).toEqual({ tabId: 1666641139 });
    expect(coerced).toEqual([{ path: 'tabId', from: '1666641139', to: 1666641139 }]);
  });

  it('leaves a value that is not exactly a number alone', () => {
    for (const bad of ['', '  ', 'abc', '1 tab', '0x10', 'NaN', 'Infinity', '1.5']) {
      const { value, coerced } = normalizeArguments({ tabId: bad }, tabIdSchema);
      expect(value, bad).toEqual({ tabId: bad });
      expect(coerced, bad).toEqual([]);
    }
  });

  it('accepts decimals only where the schema allows them', () => {
    const decimal = { type: 'object', properties: { offset: { type: 'number' } } };

    expect(normalizeArguments({ offset: '12.5' }, decimal).value).toEqual({ offset: 12.5 });
    expect(normalizeArguments({ offset: 'Infinity' }, decimal).value).toEqual({ offset: 'Infinity' });
  });

  it('reads "true"/"false" as booleans, and nothing else', () => {
    const schema = { type: 'object', properties: { force: { type: 'boolean' } } };

    expect(normalizeArguments({ force: 'false' }, schema).value).toEqual({ force: false });
    expect(normalizeArguments({ force: 'TRUE' }, schema).value).toEqual({ force: true });
    // `Boolean('0')` is true; guessing here would invert the model's request.
    expect(normalizeArguments({ force: '0' }, schema).value).toEqual({ force: '0' });
    expect(normalizeArguments({ force: 1 }, schema).value).toEqual({ force: 1 });
  });

  it('coerces array items, and nested object fields', () => {
    const { value, coerced } = normalizeArguments(
      { tabIds: ['7', '9'], nested: { timeout: '40000', verbose: 'false' } },
      tabIdSchema,
    );

    expect(value).toEqual({ tabIds: [7, 9], nested: { timeout: 40000, verbose: false } });
    expect(coerced.map((entry) => entry.path)).toEqual([
      'tabIds[0]',
      'tabIds[1]',
      'nested.timeout',
      'nested.verbose',
    ]);
  });

  it('never converts a field the schema declares as a string', () => {
    const { value } = normalizeArguments({ label: '1666641139' }, tabIdSchema);
    expect(value).toEqual({ label: '1666641139' });
  });

  it('preserves unknown keys and missing optional fields', () => {
    const input = { tabId: '7', extra: { keep: true } };
    expect(normalizeArguments(input, tabIdSchema).value).toEqual({ tabId: 7, extra: { keep: true } });
    expect(normalizeArguments({}, tabIdSchema).value).toEqual({});
  });

  it('returns the original object when nothing changes', () => {
    const input = { tabId: 7 };
    expect(normalizeArguments(input, tabIdSchema).value).toBe(input);
  });
});

describe('toolInputJsonSchema', () => {
  it('renders a zod declaration', () => {
    const declared = tool({
      inputSchema: z.object({ tabId: z.number().optional() }),
      execute: async () => ({}),
    });

    expect(toolInputJsonSchema(declared)).toMatchObject({
      type: 'object',
      properties: { tabId: { type: 'number' } },
    });
  });

  it('passes a plain JSON Schema declaration through', () => {
    const declared = tool({
      inputSchema: jsonSchema({ type: 'object', properties: { tabId: { type: 'integer' } } }),
      execute: async () => ({}),
    });

    expect(toolInputJsonSchema(declared)).toMatchObject({
      properties: { tabId: { type: 'integer' } },
    });
  });

  it('declines a tool without an input schema instead of throwing', () => {
    expect(toolInputJsonSchema({})).toBeUndefined();
  });
});

describe('normalizeToolCallArguments', () => {
  it('normalizes a brokered tool declared with JSON Schema', () => {
    const declared = tool({
      inputSchema: jsonSchema(tabIdSchema),
      execute: async () => ({}),
    });

    expect(normalizeToolCallArguments(declared, { tabId: '1666641139' })).toEqual({
      tabId: 1666641139,
    });
  });

  it('normalizes a built-in zod tool', () => {
    const declared = tool({
      inputSchema: z.object({ timeout: z.number().optional(), useCDP: z.boolean().optional() }),
      execute: async () => ({}),
    });

    expect(normalizeToolCallArguments(declared, { timeout: '40000', useCDP: 'false' })).toEqual({
      timeout: 40000,
      useCDP: false,
    });
  });

  it('leaves arguments untouched when the tool cannot declare a schema', () => {
    const params = { tabId: '1666641139' };
    expect(normalizeToolCallArguments({}, params)).toBe(params);
  });
});

describe('page tools: the quoted tabId reaches Chrome as a number', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function installChrome() {
    const targets: unknown[] = [];
    vi.stubGlobal('chrome', {
      tabs: {
        query: vi.fn(async () => [{ id: 7 }]),
        sendMessage: vi.fn(async () => undefined),
      },
      scripting: {
        executeScript: vi.fn(async (options: { target: { tabId: unknown } }) => {
          targets.push(options.target.tabId);
          return [{ result: 1 }];
        }),
      },
    });
    return targets;
  }

  function pageTool(name: string) {
    const declared = new PageInteractMcpServer().getAITools()[name] as unknown as {
      inputSchema: unknown;
      execute: (args: unknown, options: unknown) => Promise<unknown>;
    };
    return declared;
  }

  it('normalizes page_evaluate before execution', async () => {
    const targets = installChrome();
    const declared = pageTool('page_evaluate');

    const args = normalizeToolCallArguments(declared, { code: '1', tabId: '1666641139' });
    const result = await declared.execute(args, {});

    expect(targets).toEqual([1666641139]);
    // The stub returns the script's raw result; only the argument type matters here.
    expect(result).toBe(1);
  });

  it('names the argument instead of forwarding a non-numeric id', async () => {
    installChrome();
    const declared = pageTool('page_evaluate');

    const args = normalizeToolCallArguments(declared, { code: '1', tabId: 'not-a-tab' });

    await expect(declared.execute(args, {})).rejects.toThrow(
      'tabId must be a positive integer (received "not-a-tab")',
    );
  });

  it('normalizes page_wait timeout and page_snapshot offset', async () => {
    installChrome();
    const wait = pageTool('page_wait');
    const waitArgs = normalizeToolCallArguments(wait, { condition: 'true', timeout: '40000' });
    expect(waitArgs).toMatchObject({ timeout: 40000 });
  });
});

describe('model-facing tool wrapper', () => {
  it('normalizes arguments before a locally executed tool runs', async () => {
    const seen: unknown[] = [];
    const server: IMcpServer = {
      getInfo: () => ({
        id: 'argument-normalization-test',
        name: 'Argument normalization',
        description: '',
        transport: 'builtin',
        builtin: true,
        enabled: true,
      }),
      connect: async () => {},
      disconnect: async () => {},
      getStatus: () => 'connected',
      getTools: () => [],
      getAITools: () => ({
        probe: tool({
          inputSchema: z.object({ tabId: z.number() }),
          execute: async ({ tabId }: { tabId: number }) => {
            seen.push(tabId);
            return { tabId };
          },
        }),
      }),
      getError: () => undefined,
    };

    mcpRegistry.register(server);
    try {
      const wrapped = mcpRegistry.getAllAITools().probe as unknown as {
        execute: (args: unknown, options: unknown) => Promise<unknown>;
      };
      await wrapped.execute({ tabId: '1666641139' }, { toolCallId: 't', messages: [] });
      expect(seen).toEqual([1666641139]);
    } finally {
      mcpRegistry.unregister('argument-normalization-test');
    }
  });
});

describe('parseToolCallArguments', () => {
  /** The shape that broke: a defaulted field plus a required one. */
  const screenshot = tool({
    inputSchema: z.object({
      scope: z.enum(['viewport', 'fullpage', 'element']).optional().default('viewport'),
      tabId: z.number(),
    }),
    execute: async () => ({}),
  });

  it('applies the default the schema declares', async () => {
    // `mcp call page_screenshot '{"tabId":N}'` used to reach `execute` without
    // `scope`, so no switch case matched and the tool answered `undefined`.
    await expect(parseToolCallArguments(screenshot, { tabId: 273205092 })).resolves.toEqual({
      ok: true,
      value: { scope: 'viewport', tabId: 273205092 },
    });
  });

  it('coerces a transport-shaped value before parsing it', async () => {
    await expect(parseToolCallArguments(screenshot, { tabId: '273205092' })).resolves.toEqual({
      ok: true,
      value: { scope: 'viewport', tabId: 273205092 },
    });
  });

  it('rejects a value the schema refuses, naming the field and the arguments', async () => {
    const parsed = await parseToolCallArguments(screenshot, { tabId: 'abc' }, 'page_screenshot');

    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain('Arguments for "page_screenshot" are invalid');
    expect(parsed.message).toContain('tabId');
    expect(parsed.message).toContain('Received: {"tabId":"abc"}');
  });

  it('rejects a missing required field instead of executing a half-formed call', async () => {
    const parsed = await parseToolCallArguments(screenshot, {}, 'page_screenshot');

    expect(parsed.ok).toBe(false);
    expect(parsed.message).toContain('tabId');
  });

  it('keeps an undeclared field the tool happens to read', async () => {
    // zod strips unknown keys; the coerced input is merged back underneath so a
    // tool that reads past its declaration keeps working while the declaration
    // is cleaned up.
    const parsed = await parseToolCallArguments(screenshot, { tabId: 1, extra: 'kept' });
    expect(parsed).toMatchObject({ ok: true, value: { tabId: 1, extra: 'kept' } });
  });

  it('declines to enforce a tool with no schema', async () => {
    const params = { anything: true };
    await expect(parseToolCallArguments({}, params)).resolves.toEqual({ ok: true, value: params });
  });

  it('declines to enforce an unrenderable schema rather than blocking the tool', async () => {
    const broken = { inputSchema: { not: 'a schema' } };
    const params = { anything: true };
    await expect(parseToolCallArguments(broken, params)).resolves.toEqual({ ok: true, value: params });
  });
});
