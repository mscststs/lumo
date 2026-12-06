/**
 * The JSPI fixture is how the rest of the suite talks about a host capability,
 * so its own contract needs cover: declare a state, observe it, and get the
 * runtime's real answer back afterwards — on Node 22 (no `Suspending`) and on
 * Node 24 (JSPI on) alike.
 */

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { captureJspi, restoreJspi, setJspi } from './helpers/jspi';

const wasm = WebAssembly as unknown as { Suspending?: unknown };
const nativeAnswer = () => typeof wasm.Suspending === 'function';

let shipped = false;

beforeAll(() => {
  // Capture before anything stubs the property, and remember what this Node
  // actually ships so the restore assertion is about the host, not a constant.
  captureJspi();
  shipped = nativeAnswer();
});

afterEach(restoreJspi);

describe('jspi fixture', () => {
  it('declares absence and presence without inheriting the host state', () => {
    setJspi(false);
    expect(nativeAnswer()).toBe(false);
    setJspi(true);
    expect(nativeAnswer()).toBe(true);
  });

  it('restores the answer the runtime actually gave', () => {
    setJspi(!shipped);
    expect(nativeAnswer()).toBe(!shipped);
    restoreJspi();
    expect(nativeAnswer()).toBe(shipped);
  });
});
