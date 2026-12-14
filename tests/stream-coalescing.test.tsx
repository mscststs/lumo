// @vitest-environment jsdom
/**
 * Keeping a long streamed message off the per-snapshot parse path.
 *
 * Two behaviours have to hold together: the text a reader sees is coalesced
 * (not debounced — the stream never pauses, so a debounce would show nothing
 * until the end), and the finished prefix of a long message is rendered once and
 * left alone even as the tail keeps growing.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import {
  COALESCE_FROM_CHARS,
  coalesceIntervalFor,
  useCoalescedStreamText,
} from '@/lib/hooks/use-coalesced-stream-text';
import { MessageResponse } from '@/components/ai-elements/message';

function Probe({ text, active }: { text: string; active: boolean }) {
  return <div>{useCoalescedStreamText(text, active)}</div>;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('streamed text coalescing', () => {
  it('passes a short streaming text through untouched', () => {
    const short = 'small reply';
    const { container, rerender } = render(<Probe text={short} active />);

    rerender(<Probe text={`${short} grows`} active />);

    expect(container.textContent).toBe(`${short} grows`);
  });

  it('throttles a long text but still advances while tokens keep arriving', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const base = 'a'.repeat(COALESCE_FROM_CHARS);
    const { container, rerender } = render(<Probe text={base} active />);
    expect(container.textContent).toBe(base);

    act(() => {
      vi.advanceTimersByTime(16);
    });
    rerender(<Probe text={`${base}b`} active />);
    // A snapshot inside the frame budget is dropped rather than parsed.
    expect(container.textContent).toBe(base);

    act(() => {
      vi.advanceTimersByTime(40);
    });
    const latest = `${base}bc`;
    rerender(<Probe text={latest} active />);
    expect(container.textContent).toBe(base);

    // The pending update fires on time with the newest text — a debounce would
    // have restarted the clock and still be holding the old frame here.
    act(() => {
      vi.advanceTimersByTime(coalesceIntervalFor(COALESCE_FROM_CHARS) - 56);
    });
    expect(container.textContent).toBe(latest);
  });

  it('shows a replaced message immediately instead of the lagging frame', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const first = 'a'.repeat(COALESCE_FROM_CHARS);
    const { container, rerender } = render(<Probe text={first} active />);
    rerender(<Probe text={`${first}b`} active />);
    expect(container.textContent).toBe(first);

    const replaced = 'z'.repeat(COALESCE_FROM_CHARS + 10);
    rerender(<Probe text={replaced} active />);

    expect(container.textContent).toBe(replaced);
  });

  it('shows the final text the moment the stream settles', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const base = 'a'.repeat(COALESCE_FROM_CHARS);
    const { container, rerender } = render(<Probe text={base} active />);
    rerender(<Probe text={`${base}middle`} active />);
    expect(container.textContent).toBe(base);

    rerender(<Probe text={`${base}middle end`} active={false} />);

    expect(container.textContent).toBe(`${base}middle end`);
  });
});

describe('long message incremental rendering', () => {
  it('keeps a finished paragraph node in place while the tail streams on', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const sentence = 'A repeated sentence that makes the message long. ';
    const prose = Array.from({ length: 40 }, (_, i) => `Paragraph ${i}: ${sentence.repeat(5)}`).join(
      '\n\n',
    );
    const first = `${prose}\n\n`;
    const grown = `${first}Last line one.\n\nLast line two.\n\n`;

    const { container, rerender } = render(<MessageResponse isStreaming>{first}</MessageResponse>);
    const anchor = container.querySelector('p');
    expect(anchor?.textContent).toContain('Paragraph 0');

    rerender(<MessageResponse isStreaming>{grown}</MessageResponse>);
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // The tail update landed, and the already-written paragraph was not
    // remounted: the same DOM node is still in the document.
    expect(container.textContent).toContain('Last line two.');
    expect(container.querySelector('p')).toBe(anchor);
  });
});
