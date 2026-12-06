/**
 * Wiring contracts for the host's MCP runtime.
 *
 * `tests/mcp-host-connections.test.ts` proves *what* the connect pass does; this
 * file proves it is actually asked for, in the two places where a context becomes
 * able to execute a turn. That is the exact seam the original bug fell through:
 * the pass did not exist, and no test would have noticed if it appeared but was
 * never called.
 *
 * Source assertions are a blunt instrument, and deliberate here — the alternative
 * is constructing an offscreen document and a TurnRunner to observe one call.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = (path: string): string => readFileSync(resolve(__dirname, '..', path), 'utf8');

describe('MCP runtime wiring', () => {
  it('opens the host-owned sessions when the offscreen document boots', () => {
    const main = source('entrypoints/offscreen/main.ts');
    // Order matters: `useBrokeredBuiltins` must decide the mirroring before the
    // connect pass reads ownership.
    expect(main.indexOf('useBrokeredBuiltins')).toBeLessThan(main.indexOf('startMcpRuntime()'));
    expect(main).toContain('startMcpRuntime()');
  });

  it('re-asks for them at every turn boundary', () => {
    const runner = source('store/turn/runner.ts');
    // A host never regains focus, so the turn start is its retry signal for a
    // provider installed or approved since the last one.
    expect(runner).toContain('startMcpRuntime()');
    expect(runner.indexOf('await initMcpRegistry()')).toBeLessThan(
      runner.indexOf('startMcpRuntime()'),
    );
  });

  it('derives what the worker exports from the shared ownership rule', () => {
    const service = source('lib/turn-host/service.ts');
    expect(service).toContain('mcpExecutionOwner');
    // A second, hand-maintained list is how the two halves drifted apart.
    expect(service).not.toContain('isBrokeredTransport');
  });
});
