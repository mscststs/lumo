import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FileMcpServer } from '@/lib/mcp/servers/file';
import { PageInteractMcpServer } from '@/lib/mcp/servers/page-interact';
import type { McpToolDefinition } from '@/lib/mcp/types';

/**
 * The one invariant the tool tables actually need: what the settings UI lists
 * and what the model is offered are the same set, derived from the same schema.
 *
 * That drift was a real bug — `getTools()` and `getAITools()` were two
 * hand-written lists, and `file_read` ended up described two different ways (one
 * of them claiming it had no paging). An inventory of tool names would fail only
 * when someone edits the inventory, so it is deliberately not asserted here: the
 * names live in one place and this checks the derivation.
 */
const servers = [
  ['page-interact', new PageInteractMcpServer()],
  ['file', new FileMcpServer()],
] as const;

describe.each(servers)('%s tool surface', (_id, server) => {
  const uiTools = server.getTools() as McpToolDefinition[];
  const aiTools = server.getAITools() as Record<string, unknown>;

  it('offers the UI and the model the same tools', () => {
    expect(uiTools.map((tool) => tool.name).sort()).toEqual(Object.keys(aiTools).sort());
  });

  it('describes every tool', () => {
    for (const tool of uiTools) {
      expect(tool.description.trim(), tool.name).not.toBe('');
    }
  });
});

describe('file server schema derivation', () => {
  const server = new FileMcpServer();
  const aiTools = server.getAITools() as Record<string, { inputSchema: z.ZodType }>;

  it('publishes the model-zod schema to the UI, not a copy of it', () => {
    for (const tool of server.getTools()) {
      const expected = z.toJSONSchema(aiTools[tool.name]!.inputSchema, { io: 'input' }) as Record<
        string,
        unknown
      >;
      delete expected.$schema;
      expect(tool.inputSchema, tool.name).toEqual(expected);
    }
  });
});
