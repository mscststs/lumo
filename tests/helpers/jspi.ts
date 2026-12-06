/**
 * JSPI is a host capability, not a fixture.
 *
 * `isUnkernelSupported()` asks `typeof WebAssembly.Suspending === 'function'`,
 * and the answer belongs to the runtime: Node 22 does not have `Suspending` at
 * all, Node 24 ships it enabled. Writing the property and `delete`-ing it
 * afterwards therefore reads differently on every Node upgrade — on Node 24 the
 * delete removes a real capability instead of restoring a pristine one, so any
 * test running later in the same worker inherits a lie.
 *
 * These helpers make the state explicit: `captureJspi()` records the native
 * descriptor, `setJspi()` declares the state a test needs, and `restoreJspi()`
 * puts the host back exactly as it was found. `setJspi(false)` defines
 * `undefined` rather than deleting, because a native property is not guaranteed
 * to be configurable.
 *
 * Usage is one capture per file, before any `setJspi()`:
 *
 * ```ts
 * beforeAll(captureJspi);
 * beforeEach(() => setJspi(false)); // every case starts from "no JSPI"
 * afterAll(restoreJspi);
 * ```
 */

type WasmNamespace = { Suspending?: unknown };

const wasm = WebAssembly as unknown as WasmNamespace;
const fallbackAttributes: PropertyDescriptor = {
  configurable: true,
  enumerable: true,
  writable: true,
};

let native: PropertyDescriptor | undefined;

/** Record the host's own `WebAssembly.Suspending`, so `restoreJspi()` can undo a stub. */
export function captureJspi(): void {
  native = Object.getOwnPropertyDescriptor(WebAssembly, 'Suspending');
}

/** Declare whether this "host" exposes JSPI for the duration of a test. */
export function setJspi(available: boolean): void {
  // Keep the native attributes when the property already exists: a future
  // runtime could make it non-configurable, and a value change on a writable
  // property is the one redefinition that stays legal in that case.
  const attributes = native && 'value' in native ? native : fallbackAttributes;
  Object.defineProperty(WebAssembly, 'Suspending', {
    configurable: attributes.configurable,
    enumerable: attributes.enumerable,
    writable: attributes.writable,
    value: available ? () => undefined : undefined,
  });
}

/** Put the host's real capability back; safe to call more than once. */
export function restoreJspi(): void {
  if (native) Object.defineProperty(WebAssembly, 'Suspending', native);
  else delete wasm.Suspending;
}
