// @vitest-environment jsdom
/**
 * The anchored transcript, exercised on a stubbed scroll box.
 *
 * jsdom has no layout, so the geometry a browser would give us is faked here:
 * the scroll box is 500px tall, the content reports `naturalHeight` plus
 * whatever the spacer holds, and every rect follows from the current
 * `scrollTop`. That is enough to pin the behaviour that matters — the question
 * lands at the top the instant it is sent, the reserved room shrinks as the
 * reply grows so the view keeps following, the view scrolls with the reply once
 * it outgrows the screen, and a manual scroll ends the follow.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { ChatScrollApi } from '@/components/chat/useChatScroll';

interface Box {
  scrollTop: number;
  clientHeight: number;
  /** Height of the messages alone, i.e. without the reserved spacer. */
  naturalHeight: number;
  /** The question's top edge, in the transcript's scroll coordinates. */
  anchorTop: number;
}

const box: Box = { scrollTop: 0, clientHeight: 500, naturalHeight: 0, anchorTop: 0 };

let latestApi: ChatScrollApi | null = null;

function Harness({ tick }: { tick: number }) {
  const api = useAnchorChatScroll();
  latestApi = api;
  return (
    <div ref={api.scrollRef} data-testid={`scroll-${tick}`}>
      <div ref={api.contentRef} data-testid={`content-${tick}`}>
        <div data-message-id="question" data-testid={`question-${tick}`} />
      </div>
      {/* Sibling of the content element on purpose, as in `ConversationContent`:
          the reserved room must not be part of the measured content. */}
      {api.spacerRef && <div ref={api.spacerRef} data-testid={`spacer-${tick}`} />}
    </div>
  );
}

let useAnchorChatScroll: typeof import('@/components/chat/useChatScroll').useAnchorChatScroll;

/**
 * The pin travels with a spring. These tests are about *where* it lands, so the
 * default is "the reader asked for reduced motion" — an instant write. The
 * animated path is exercised separately.
 */
const media = { reduced: true };

beforeAll(async () => {
  window.matchMedia = ((query: string) => ({
    matches: media.reduced,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  ({ useAnchorChatScroll } = await import('@/components/chat/useChatScroll'));
});

afterEach(() => {
  cleanup();
  latestApi = null;
});

function mountHarness() {
  box.scrollTop = 0;
  box.clientHeight = 500;
  box.naturalHeight = 800;
  box.anchorTop = 700;

  const utils = render(<Harness tick={0} />);
  const scrollEl = utils.getByTestId('scroll-0');
  const contentEl = utils.getByTestId('content-0');
  const questionEl = utils.getByTestId('question-0');
  const spacerEl = utils.getByTestId('spacer-0');

  const spacerHeight = () => Number.parseFloat(spacerEl.style.height || '0') || 0;

  const maxScrollTop = () =>
    Math.max(0, box.naturalHeight + spacerHeight() - box.clientHeight);
  Object.defineProperty(scrollEl, 'scrollTop', {
    configurable: true,
    // A browser clamps both the write and the stored offset when the content
    // shrinks under it (e.g. when the reserved room is released).
    get: () => Math.min(box.scrollTop, maxScrollTop()),
    set: (value: number) => {
      box.scrollTop = Math.max(0, Math.min(value, maxScrollTop()));
    },
  });
  Object.defineProperty(scrollEl, 'clientHeight', {
    configurable: true,
    get: () => box.clientHeight,
  });
  Object.defineProperty(scrollEl, 'scrollHeight', {
    configurable: true,
    get: () => box.naturalHeight + spacerHeight(),
  });

  const rect = (top: number, height: number) =>
    ({
      top,
      bottom: top + height,
      left: 0,
      right: 0,
      width: 0,
      height,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;

  scrollEl.getBoundingClientRect = () => rect(0, box.clientHeight);

  let tick = 0;
  // Rects follow the *clamped* offset: when content shrinks under the reader the
  // browser pulls the stored offset up, and everything visible moves with it.
  const rewire = () => {
    contentEl.getBoundingClientRect = () => {
      const viewTop = scrollEl.scrollTop;
      return rect(-viewTop, box.naturalHeight);
    };
    questionEl.getBoundingClientRect = () => rect(box.anchorTop - scrollEl.scrollTop, 40);
  };
  rewire();

  return {
    /** The spacer's reserved height, as the DOM holds it. */
    spacerHeight,
    /** The scroll offset the element actually holds (browser-clamped). */
    scrollTop: () => scrollEl.scrollTop,
    api: () => latestApi!,
    /** Another render: the list's layout effect gets a chance to re-sync. */
    render: () => {
      tick += 1;
      act(() => utils.rerender(<Harness tick={tick} />));
      rewire();
    },
    /** The reply grows by `naturalHeight` in total, then a stream tick renders. */
    grow: (naturalHeight: number) => {
      box.naturalHeight = naturalHeight;
      tick += 1;
      act(() => utils.rerender(<Harness tick={tick} />));
      rewire();
    },
    /** The browser reporting a scroll — ours or the reader's. */
    fireScroll: () => {
      act(() => {
        scrollEl.dispatchEvent(new Event('scroll'));
      });
    },
    wheel: (deltaY: number) => {
      act(() => {
        scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY }));
      });
    },
    /** Drives the controller the way the transcript does. */
    drive: (fn: (api: ChatScrollApi) => void) => {
      act(() => fn(latestApi!));
    },
  };
}

describe('anchored transcript', () => {
  it('puts a just-sent question at the top by reserving the room it lacks', () => {
    const harness = mountHarness();

    harness.drive((api) => api.onUserMessageSent('question'));

    // 100px of transcript sits below the question, so 400px is reserved and the
    // question can be scrolled all the way to the top straight away.
    expect(harness.spacerHeight()).toBe(400);
    expect(harness.scrollTop()).toBe(700);
  });

  it('keeps the question at the top while the whole reply fits', () => {
    const harness = mountHarness();
    harness.drive((api) => api.onUserMessageSent('question'));

    harness.grow(1000);
    expect(harness.spacerHeight()).toBe(200);
    expect(harness.scrollTop()).toBe(700);

    harness.grow(1200);
    expect(harness.spacerHeight()).toBe(0);
    expect(harness.scrollTop()).toBe(700);
  });

  it('follows the reply once it outgrows the screen', () => {
    const harness = mountHarness();
    harness.drive((api) => api.onUserMessageSent('question'));

    harness.grow(3000);
    expect(harness.scrollTop()).toBe(2500);

    harness.grow(9000);
    expect(harness.scrollTop()).toBe(8500);
    expect(harness.api().isAtBottom).toBe(true);
  });

  it('rests a saved conversation on its question even when the reply overflows', () => {
    const harness = mountHarness();
    harness.drive((api) => api.onTranscriptShown('question'));

    harness.grow(3000);
    expect(harness.spacerHeight()).toBe(0);
    expect(harness.scrollTop()).toBe(700);
    expect(harness.api().isAtBottom).toBe(false);
  });

  it('refills the room and stays pinned when the reply shrinks', () => {
    const harness = mountHarness();
    harness.drive((api) => api.onUserMessageSent('question'));
    harness.grow(1400);
    expect(harness.scrollTop()).toBe(900);

    // A reasoning block collapses: the browser clamps the offset and reports a
    // scroll we did not ask for, which must not be mistaken for a gesture.
    box.naturalHeight = 1100;
    harness.fireScroll();
    harness.render();
    expect(harness.spacerHeight()).toBe(100);
    expect(harness.scrollTop()).toBe(700);

    // The reply continues and the view follows it again.
    harness.grow(3000);
    expect(harness.scrollTop()).toBe(2500);
  });

  it('releases the follow once the reader scrolls, and never drags them back', () => {
    const harness = mountHarness();
    harness.drive((api) => api.onUserMessageSent('question'));
    harness.grow(1400);

    // The reader drags the transcript; the event reports an offset we did not
    // ask for, which is how the hook tells their gesture from its own.
    box.scrollTop = 150;
    harness.fireScroll();
    harness.grow(4000);

    expect(harness.spacerHeight()).toBe(0);
    expect(harness.scrollTop()).toBe(150);
  });

  it('releases the follow on an upward wheel before the next frame writes', () => {
    const harness = mountHarness();
    harness.drive((api) => api.onUserMessageSent('question'));
    harness.grow(1400);
    expect(harness.scrollTop()).toBe(900);

    harness.wheel(-1);
    harness.grow(3000);
    expect(harness.scrollTop()).toBe(900);
  });

  it('follows a reply that starts streaming over existing history', () => {
    const harness = mountHarness();
    harness.drive((api) => api.onTranscriptShown('question'));
    harness.grow(3000);
    expect(harness.scrollTop()).toBe(700);

    harness.drive((api) => api.onStreamStart());
    expect(harness.scrollTop()).toBe(2500);

    harness.grow(4000);
    expect(harness.scrollTop()).toBe(3500);
  });

  it('joins the live reply when a streaming conversation is shown', () => {
    const harness = mountHarness();
    box.naturalHeight = 3000;

    harness.drive((api) => api.onTranscriptShown('question', true));
    expect(harness.scrollTop()).toBe(2500);
  });

  it('re-arms the follow when the reader returns to the end', () => {
    const harness = mountHarness();
    harness.drive((api) => api.onUserMessageSent('question'));
    harness.grow(1400);

    box.scrollTop = 150;
    harness.fireScroll();
    harness.drive((api) => api.scrollToBottom());
    expect(harness.scrollTop()).toBe(900);

    harness.grow(4000);
    expect(harness.scrollTop()).toBe(3500);
  });

  it('drops the reserved room when a conversation without a question is shown', () => {
    const harness = mountHarness();
    harness.drive((api) => api.onTranscriptShown('question'));
    expect(harness.spacerHeight()).toBe(400);

    box.naturalHeight = 0;
    harness.drive((api) => api.onTranscriptShown(null));
    harness.render();

    expect(harness.spacerHeight()).toBe(0);
    expect(harness.scrollTop()).toBe(0);
  });

  it('lands on a shown conversation outright and travels on a send', async () => {
    media.reduced = false;
    try {
      const harness = mountHarness();
      harness.drive((api) => api.onTranscriptShown('question'));
      // Opening history must not slide across the whole transcript.
      expect(harness.scrollTop()).toBe(700);

      harness.grow(1400);
      harness.drive((api) => api.onUserMessageSent('question'));
      // Still on its way: the reply's new end is not reached in the same frame.
      expect(harness.scrollTop()).toBeLessThan(900);

      await waitFor(
        () => expect(Math.abs(harness.scrollTop() - 900)).toBeLessThan(1),
        { timeout: 4000 },
      );
    } finally {
      media.reduced = true;
    }
  });
});
