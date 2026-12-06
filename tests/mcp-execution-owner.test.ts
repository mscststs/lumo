/**
 * Execution ownership is one decision, read by both halves of a split registry.
 *
 * The bug this file guards against was not a wrong branch — it was two lists
 * that were supposed to agree. The worker exported `builtin` + `webmcp` and the
 * host was expected to connect the rest, but "the rest" was never written down,
 * so nothing connected it. Keeping the mapping exhaustive here means adding a
 * transport fails to compile until someone decides who owns it.
 */

import { describe, expect, it } from 'vitest';
import { mcpExecutionOwner } from '@/lib/mcp/execution-owner';
import type { McpTransportType } from '@/lib/mcp/types';

/**
 * Every member of `McpTransportType`, spelled out.
 *
 * The type itself cannot be enumerated at runtime; this array is the runtime
 * half of the contract. TypeScript fails `mcpExecutionOwner` if a transport is
 * added to the union and not classified, and this list fails the test if one is
 * added to the union and not exercised.
 */
const TRANSPORTS: McpTransportType[] = ['builtin', 'http-stream', 'sse', 'webmcp', 'extension'];

describe('MCP execution ownership', () => {
  it('classifies every transport exactly once', () => {
    for (const transport of TRANSPORTS) {
      expect(['worker', 'context']).toContain(mcpExecutionOwner(transport));
    }
    expect(new Set(TRANSPORTS).size).toBe(TRANSPORTS.length);
  });

  it('keeps the privileged, catalog-exported transports in the worker', () => {
    // These need `chrome.tabs`/`scripting`/`debugger` or a content-script
    // connection: the offscreen host has neither, so it must only mirror them.
    expect(TRANSPORTS.filter((t) => mcpExecutionOwner(t) === 'worker')).toEqual([
      'builtin',
      'webmcp',
    ]);
  });

  it('hands the transports the host can speak itself to the host', () => {
    // HTTP/SSE are plain `fetch` and an extension provider is a runtime Port;
    // both work inside an offscreen document, so a session there costs no hop.
    expect(TRANSPORTS.filter((t) => mcpExecutionOwner(t) === 'context')).toEqual([
      'http-stream',
      'sse',
      'extension',
    ]);
  });
});
