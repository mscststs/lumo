/** jsdom has no ResizeObserver; `use-stick-to-bottom` attaches one on mount. */
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

globalThis.ResizeObserver ??= ResizeObserverStub as unknown as typeof ResizeObserver;

/**
 * jsdom implements pointer *events* but not the pointer *capture* API.
 *
 * Radix's Select trigger calls `hasPointerCapture` straight from its
 * `pointerdown` handler, so any test that dispatches a real `PointerEvent` at a
 * header — which is now the panel drag surface — throws from inside Radix rather
 * than from the code under test. Stubbing here rather than per test keeps that
 * failure from reappearing every time a component test grows a pointer gesture.
 */
/**
 * jsdom ships `scrollTo` as a stub that logs `Not implemented: Window's
 * scrollTo() method` to the virtual console instead of scrolling. Components
 * (and Radix internals) call it on mount/focus, so every component test used to
 * drown its own output in that line. Replacing it with a real no-op keeps the
 * behaviour identical — jsdom never scrolled anyway — without the noise, and
 * still allows `vi.spyOn(window, 'scrollTo')` in tests that care.
 */
if (typeof window !== 'undefined') {
  window.scrollTo = (() => {}) as typeof window.scrollTo;
}
if (typeof Element !== 'undefined') {
  Element.prototype.scrollTo = (() => {}) as typeof Element.prototype.scrollTo;
}

if (typeof Element !== 'undefined') {
  Element.prototype.hasPointerCapture ??= function hasPointerCapture() {
    return false;
  };
  Element.prototype.setPointerCapture ??= function setPointerCapture() {};
  Element.prototype.releasePointerCapture ??= function releasePointerCapture() {};
}
