import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { tool } from 'ai';
import type { McpServerState, McpToolDefinition } from '@/lib/mcp/types';
import { describeTools } from '@/lib/mcp/tool-descriptors';
import { McpToolGateway } from '@/lib/tools/gateway';

/**
 * One declaration, two surfaces.
 *
 * A tool says what its result may contain on the tool itself
 * (`metadata.outputs`); `describeTools` copies it onto the definition, and both
 * the flat tool list (`filterToolsByImageCapability`) and the shell's `mcp`
 * surface (the gateway) read it. These tests pin the chain, because the failure
 * it replaces was two answers: `page_screenshot` hidden from the model but still
 * callable as `mcp call page_screenshot`.
 */

const SCREENSHOT_OUTPUTS = { text: true, images: true, imageOnly: true };
const READ_OUTPUTS = { text: true, images: true };

function definition(name: string, outputs?: McpToolDefinition['outputs']): McpToolDefinition {
  return { name, description: '', inputSchema: {}, ...(outputs ? { outputs } : {}) };
}

const STATE: McpServerState = {
  info: {
    id: 'page-interact',
    name: 'Page',
    description: '',
    transport: 'builtin',
    builtin: true,
    enabled: true,
  },
  status: 'connected',
  tools: [
    definition('page_read', { text: true }),
    definition('page_screenshot', SCREENSHOT_OUTPUTS),
    definition('undeclared'),
  ],
};

describe('describeTools', () => {
  it('copies the tool\'s own output declaration onto the definition', () => {
    const tools = {
      page_screenshot: tool({
        description: 'shot',
        metadata: { outputs: SCREENSHOT_OUTPUTS },
        inputSchema: z.object({}),
        execute: async () => ({}),
      }),
      file_read: tool({
        description: 'read',
        metadata: { outputs: READ_OUTPUTS },
        inputSchema: z.object({}),
        execute: async () => ({}),
      }),
    };

    const described = describeTools(tools, { page_screenshot: 'image' });
    const byName = new Map(described.map((entry) => [entry.name, entry]));

    expect(byName.get('page_screenshot')?.outputs).toEqual(SCREENSHOT_OUTPUTS);
    expect(byName.get('file_read')?.outputs).toEqual(READ_OUTPUTS);
    // The prose shape is still the separate, human-facing declaration.
    expect(byName.get('page_screenshot')?.returns).toBe('image');
  });

  it('omits outputs for a tool that declares none', () => {
    const described = describeTools(
      { plain: tool({ description: '', inputSchema: z.object({}), execute: async () => ({}) }) },
      {},
    );
    expect(described[0]?.outputs).toBeUndefined();
  });
});

describe('McpToolGateway capability filter', () => {
  it('lists every tool, and counts them, when images are readable', () => {
    const gateway = new McpToolGateway([STATE], { canReadImages: true });
    expect(gateway.listServers()[0]?.toolCount).toBe(3);
    expect(gateway.listTools('page-interact').map((entry) => entry.name)).toEqual([
      'page_read',
      'page_screenshot',
      'undeclared',
    ]);
  });

  it('hides an image-only tool from every listing when they are not', () => {
    const gateway = new McpToolGateway([STATE], { canReadImages: false });
    expect(gateway.listServers()[0]?.toolCount).toBe(2);
    expect(gateway.listTools('page-interact').map((entry) => entry.name)).toEqual([
      'page_read',
      'undeclared',
    ]);
    expect(() => gateway.resolveTool('page-interact', 'page_screenshot')).toThrow(
      /cannot read/,
    );
  });

  it('refuses to invoke a tool it did not advertise', async () => {
    const gateway = new McpToolGateway([STATE], { canReadImages: false });
    await expect(gateway.invoke('page-interact', 'page_screenshot', {})).rejects.toThrow(
      /cannot read/,
    );
  });

  it('hides nothing when the option is omitted', () => {
    const gateway = new McpToolGateway([STATE]);
    expect(gateway.listTools('page-interact')).toHaveLength(3);
  });
});
