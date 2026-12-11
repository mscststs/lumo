import { describe, it, expect, vi } from 'vitest';
import { commitOnEnter, isImeConfirming } from '@/lib/settings/enter-submit';

/**
 * IME-safe Enter.
 *
 * An IME confirms its candidate with Enter. A handler that only looks at
 * `key === 'Enter'` commits mid-composition — the value is submitted twice, or a
 * half-converted value is written back. `isComposing` is the standard signal;
 * `keyCode === 229` covers Safari's event-ordering bug (WebKit #165004), where
 * `compositionend` runs before the confirming `keydown` and `isComposing` has
 * already been reset.
 *
 * The call-site half of this rule — every numeric field routing Enter through
 * `commitOnEnter` — is a property of the source tree, not a behaviour, and lives
 * in `scripts/check-design.mjs`.
 */

/** A React-like synthetic event is unnecessary: the helper only reads `nativeEvent`. */
function enterEvent(native: { isComposing?: boolean; keyCode?: number }, key = 'Enter') {
  return { key, nativeEvent: native } as unknown as React.KeyboardEvent;
}

describe('isImeConfirming', () => {
  it('reports a composing Enter', () => {
    expect(isImeConfirming(enterEvent({ isComposing: true, keyCode: 229 }))).toBe(true);
  });

  it('reports the legacy VK_PROCESSKEY keycode even when isComposing is already false', () => {
    // Safari's ordering bug: compositionend has run, isComposing is false.
    expect(isImeConfirming(enterEvent({ isComposing: false, keyCode: 229 }))).toBe(true);
  });

  it('treats a plain Enter as a commit', () => {
    expect(isImeConfirming(enterEvent({ isComposing: false, keyCode: 13 }))).toBe(false);
  });
});

describe('commitOnEnter', () => {
  it('commits a plain Enter and prevents the default action', () => {
    const commit = vi.fn();
    const event = enterEvent({ isComposing: false, keyCode: 13 });
    const preventDefault = vi.fn();
    (event as unknown as { preventDefault: () => void }).preventDefault = preventDefault;

    expect(commitOnEnter(event, commit)).toBe(true);
    expect(preventDefault).toHaveBeenCalled();
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('leaves an IME-confirming Enter entirely alone', () => {
    const commit = vi.fn();
    const event = enterEvent({ isComposing: true, keyCode: 229 });
    const preventDefault = vi.fn();
    (event as unknown as { preventDefault: () => void }).preventDefault = preventDefault;

    expect(commitOnEnter(event, commit)).toBe(false);
    // The browser must still be allowed to accept the candidate, so the default
    // action is *not* prevented.
    expect(preventDefault).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it('ignores other keys', () => {
    const commit = vi.fn();
    expect(commitOnEnter(enterEvent({}, 'Escape'), commit)).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  });
});
