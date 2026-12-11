// @vitest-environment jsdom
/**
 * The send-key badge's own rendering.
 *
 * The badge is part of a complaint about control width: it used to print all
 * three accepted modifiers on one line, which alone made its menu the widest
 * thing on the personalisation page. It shows one representative modifier now.
 *
 * The *geometry* half — panels pinned to the trigger width, one width for every
 * control in the column — is a property of the source tree and lives in
 * `scripts/check-design.mjs`.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render } from '@testing-library/react';

import { SendKeyBadge } from '@/entrypoints/options/components/SendKeyBadge';

afterEach(cleanup);

describe('send-key badge', () => {
  it('shows one modifier plus Enter for the modifier shortcut', () => {
    const { container } = render(<SendKeyBadge value="meta-enter" />);

    const caps = container.querySelectorAll('kbd');
    expect(caps).toHaveLength(2);
    expect(caps[0]!.textContent).toMatch(/^(⌘|Ctrl)$/);
    expect(container.textContent).toContain('+');
    // The Enter cap is announced rather than being an unlabelled icon.
    expect(container.textContent).toContain('Enter');
    // The slash-separated cluster of three modifiers is gone.
    expect(container.textContent).not.toContain('/');
  });

  it('shows only Enter for the plain shortcut', () => {
    const { container } = render(<SendKeyBadge value="enter" />);

    expect(container.querySelectorAll('kbd')).toHaveLength(1);
    expect(container.textContent).toContain('Enter');
    expect(container.textContent).not.toContain('+');
  });
});
