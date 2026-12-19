/**
 * Recover streamed tool arguments the Open Responses adapter drops.
 *
 * `@ai-sdk/open-responses` accumulates `response.function_call_arguments.delta`
 * internally but never emits the matching `tool-input-start` / `tool-input-delta`
 * parts; it only emits the completed `tool-call` at `response.output_item.done`.
 * A short call hides that gap, but a `file_write` body is the whole file, so the
 * card is missing for the entire time the model is visibly streaming its
 * arguments. The raw chunks still carry the standard events, so this transform
 * turns them back into the stream parts the UI already knows how to render.
 *
 * Deltas are coalesced by time rather than by count: a slow model still shows
 * progress on every window, while a fast or buffered one cannot flood the UI
 * stream (every `tool-input-delta` re-parses the whole accumulated JSON in the
 * SDK's `processUIMessageStream`). The first delta is emitted immediately so
 * TTFT and live speed start at the real beginning of output. A size ceiling
 * bounds a single pending buffer when a gateway flushes everything at once.
 *
 * The transform only adds UI-facing input chunks. The provider's completed
 * `tool-call` remains the sole source of the final input that runs the tool and
 * enters model messages.
 */

import type { StreamTextTransform, TextStreamPart, ToolSet } from 'ai';

/** Matches the SDK's live-metrics throttle so slow output advances visibly. */
const DEFAULT_FLUSH_INTERVAL_MS = 100;

/** Safety ceiling for a burst that arrives faster than the timer window. */
const DEFAULT_MAX_PENDING_CHARS = 2048;

interface ResponsesToolInputOptions {
  /** Maximum time a delta may wait before being flushed to the UI stream. */
  flushIntervalMs?: number;
  /** Maximum pending delta characters before an immediate flush. */
  maxPendingChars?: number;
  /**
   * Timer dependency, returning its cancel function.
   *
   * Injectable so deterministic tests can advance a window without sleeping;
   * production uses setTimeout.
   */
  schedule?: (callback: () => void, milliseconds: number) => () => void;
}

interface TrackedCall {
  toolCallId: string;
  toolName: string;
  pending: string;
  emittedAny: boolean;
  closed: boolean;
  /** Cancels the pending flush timer, when one is armed. */
  timer?: () => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/**
 * Build the transform. Each call creates a fresh `TransformStream` and state,
 * because `streamText` applies one transform instance per stream segment (a
 * retry or step boundary must not inherit another segment's pending calls).
 */
export function responsesToolInputTransform<TOOLS extends ToolSet = ToolSet>(
  options: ResponsesToolInputOptions = {},
): StreamTextTransform<TOOLS> {
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const maxPendingChars = options.maxPendingChars ?? DEFAULT_MAX_PENDING_CHARS;
  const scheduleTimer =
    options.schedule ??
    ((callback: () => void, milliseconds: number) => {
      const timer = setTimeout(callback, milliseconds);
      return () => clearTimeout(timer);
    });

  return () => {
    const calls = new Map<string, TrackedCall>();
    let controller: TransformStreamDefaultController<TextStreamPart<TOOLS>> | undefined;
    let closed = false;

    const clearTimer = (call: TrackedCall): void => {
      const cancel = call.timer;
      if (cancel === undefined) return;
      call.timer = undefined;
      cancel();
    };

    const enqueuePart = (part: TextStreamPart<TOOLS>): void => {
      if (closed || controller === undefined) return;
      try {
        controller.enqueue(part);
      } catch {
        // The reader cancelled/errored between the timer and the enqueue.
        closed = true;
        for (const call of calls.values()) clearTimer(call);
      }
    };

    const emitPending = (call: TrackedCall): void => {
      clearTimer(call);
      if (call.closed || call.pending.length === 0) return;
      const delta = call.pending;
      call.pending = '';
      call.emittedAny = true;
      enqueuePart({ type: 'tool-input-delta', id: call.toolCallId, delta });
    };

    const schedule = (call: TrackedCall): void => {
      if (closed || call.closed || call.timer !== undefined) return;
      let cancelled = false;
      const cancel = scheduleTimer(() => {
        if (cancelled || call.timer === undefined) return;
        call.timer = undefined;
        emitPending(call);
      }, flushIntervalMs);
      call.timer = () => {
        cancelled = true;
        cancel();
      };
    };

    const append = (call: TrackedCall, delta: string): void => {
      if (call.closed || !delta) return;
      call.pending += delta;
      // The first delta opens TTFT/speed immediately; later ones ride a window.
      if (!call.emittedAny || call.pending.length >= maxPendingChars) {
        emitPending(call);
        return;
      }
      schedule(call);
    };

    const finish = (call: TrackedCall, fullArguments?: string): void => {
      if (call.closed) return;
      // Some gateways skip deltas and only carry the complete value on done.
      if (!call.emittedAny && call.pending.length === 0 && fullArguments) {
        call.pending = fullArguments;
      }
      emitPending(call);
      call.closed = true;
    };

    const startCall = (item: Record<string, unknown>): void => {
      const itemId = nonEmptyString(item.id);
      const toolCallId = nonEmptyString(item.call_id);
      const toolName = nonEmptyString(item.name);
      if (!itemId || !toolCallId || !toolName || calls.has(itemId)) return;
      const pending = typeof item.arguments === 'string' ? item.arguments : '';
      const call: TrackedCall = {
        toolCallId,
        toolName,
        pending,
        emittedAny: false,
        closed: false,
      };
      calls.set(itemId, call);
      enqueuePart({ type: 'tool-input-start', id: toolCallId, toolName });
      if (pending.length > 0) emitPending(call);
    };

    const closeCall = (itemId: string, argumentsValue?: unknown): void => {
      const call = calls.get(itemId);
      if (!call) return;
      finish(call, typeof argumentsValue === 'string' ? argumentsValue : undefined);
      calls.delete(itemId);
    };

    const finishEventCall = (itemIdValue: unknown, argumentsValue: unknown): void => {
      const itemId = nonEmptyString(itemIdValue);
      if (itemId) closeCall(itemId, argumentsValue);
    };

    const finishBeforeFinalCall = (toolCallId: string): void => {
      for (const [itemId, call] of calls) {
        if (call.toolCallId === toolCallId) closeCall(itemId);
      }
    };

    const handleRawEvent = (event: Record<string, unknown>): void => {
      if (event.type === 'response.output_item.added') {
        const item = asRecord(event.item);
        if (item?.type === 'function_call') startCall(item);
        return;
      }
      if (event.type === 'response.function_call_arguments.delta') {
        const itemId = nonEmptyString(event.item_id);
        const call = itemId ? calls.get(itemId) : undefined;
        if (call && typeof event.delta === 'string') append(call, event.delta);
        return;
      }
      if (event.type === 'response.function_call_arguments.done') {
        finishEventCall(event.item_id, event.arguments);
        return;
      }
      if (event.type === 'response.output_item.done') {
        const item = asRecord(event.item);
        if (item?.type !== 'function_call') return;
        finishEventCall(item.id, item.arguments);
      }
    };

    return new TransformStream<TextStreamPart<TOOLS>, TextStreamPart<TOOLS>>({
      start(nextController) {
        controller = nextController;
      },
      transform(part, nextController) {
        if (part.type === 'tool-call') {
          // The provider's completed call normally follows the raw done event;
          // closing here too keeps a late timer from emitting a delta after
          // the part has already moved to input-available.
          finishBeforeFinalCall(part.toolCallId);
          nextController.enqueue(part);
          return;
        }
        if (part.type !== 'raw') {
          nextController.enqueue(part);
          return;
        }
        const event = asRecord(part.rawValue);
        if (event) handleRawEvent(event);
        nextController.enqueue(part);
      },
      flush() {
        for (const call of calls.values()) emitPending(call);
        calls.clear();
        closed = true;
      },
    });
  };
}
