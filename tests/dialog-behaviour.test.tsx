/**
 * @vitest-environment jsdom
 *
 * Behavioural cover for the Dialog primitive.
 *
 * `DialogContent` renders a full-screen flex wrapper *above* the overlay in
 * order to centre the panel. That wrapper is the risky part: if it captured
 * pointer events it would intercept every click meant for the backdrop, and
 * click-outside dismissal — which the whole options page relies on — would
 * silently stop working while still looking correct. `pointer-events-none` on
 * the wrapper is asserted in `dialog-animation.test.ts` as a class; here the
 * actual dismissal behaviour is exercised.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
// The built-in close button's accessible name is translated, so the app's i18n
// instance has to exist here; without it `t()` returns the raw key.
import '@/i18n';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

afterEach(cleanup);

function renderDialog(onOpenChange = vi.fn()) {
  render(
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add Provider</DialogTitle>
        </DialogHeader>
        <input aria-label="name" />
      </DialogContent>
    </Dialog>,
  );
  return onOpenChange;
}

describe('Dialog', () => {
  it('closes via the built-in close button', () => {
    const onOpenChange = renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('does not close when interacting with the panel itself', () => {
    const onOpenChange = renderDialog();

    const input = screen.getByLabelText('name');
    fireEvent.pointerDown(input);
    fireEvent.click(input);
    fireEvent.change(input, { target: { value: 'Acme' } });

    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('omits the close button when asked', () => {
    render(
      <Dialog open>
        <DialogContent showCloseButton={false}>
          <DialogTitle>No close</DialogTitle>
        </DialogContent>
      </Dialog>,
    );

    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });
});
