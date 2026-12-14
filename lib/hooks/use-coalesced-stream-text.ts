import { useEffect, useRef, useState } from 'react';

/**
 * Frame budget for a growing streamed text.
 *
 * The turn host already coalesces snapshots to 32 ms. That cadence was chosen
 * for the *data* path — clones and protocol frames — and a short reply parsed
 * at 30 Hz is cheap. A long reply is not: every snapshot re-renders its whole
 * Markdown tail, so the cost of a frame scales with the text. Below a few KB
 * the parse is lost in the frame; above it, drawing every snapshot drops frames
 * for no readable benefit. These intervals stretch with the length so the UI
 * always has time left for scrolling and input.
 */
export const COALESCE_FROM_CHARS = 4_096;

export function coalesceIntervalFor(length: number): number {
  if (length < 16_000) return 80;
  if (length < 48_000) return 160;
  return 240;
}

/**
 * Throttles an actively streaming text to the adaptive budget above.
 *
 * Throttle, not debounce: a token stream never pauses, so a debounce would hold
 * the text back until the stream ended. The first frame past the budget renders
 * immediately and the next one is allowed `interval` ms later; the pending
 * update always ends with the newest text (`latestRef`), so the view never comes
 * to rest on a stale frame. When the stream settles, the text passes through
 * untouched and any pending timer is cancelled.
 */
export function useCoalescedStreamText(text: string, active: boolean): string {
  const throttled = active && text.length >= COALESCE_FROM_CHARS;
  const [shown, setShown] = useState(text);
  const latestRef = useRef(text);
  latestRef.current = text;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFlushRef = useRef(0);

  useEffect(() => {
    const clear = (): void => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    if (!active) {
      // Settled (or static): the final text passes straight through, and the
      // state catches up so the next live phase does not start from old text.
      clear();
      lastFlushRef.current = Date.now();
      if (shown !== text) setShown(text);
      return;
    }
    if (!throttled) {
      // Short live stream: renders read `text` directly (see `lagging` below),
      // so there is nothing to commit here — `shown` catches up once the text
      // is long enough to be throttled.
      clear();
      lastFlushRef.current = Date.now();
      return;
    }
    if (shown === text) return;

    const now = Date.now();
    const interval = coalesceIntervalFor(text.length);
    const wait = interval - (now - lastFlushRef.current);
    if (wait <= 0 && timerRef.current === null) {
      lastFlushRef.current = now;
      setShown(text);
      return;
    }
    if (timerRef.current === null) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        lastFlushRef.current = Date.now();
        setShown(latestRef.current);
      }, Math.max(wait, 16));
    }
  }, [text, active, throttled, shown]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  // `shown` is only a valid frame while it is still a prefix of the live text.
  // A message that was replaced (or shrank — a retry rewriting the same part)
  // must show the new text at once rather than the old one for up to a frame
  // budget. `startsWith` is a native scan and runs at most once per render.
  const lagging =
    throttled && shown.length >= COALESCE_FROM_CHARS && text.startsWith(shown);
  return lagging ? shown : text;
}
