/**
 * Recovery of streamed tool arguments from Open Responses raw events.
 *
 * `@ai-sdk/open-responses` accumulates `function_call_arguments.delta` but
 * emits no `tool-input-start` / `tool-input-delta`, so a long `file_write` has
 * no card until its completed `tool-call`. These tests pin the stream-transform
 * contract: time coalescing, ordering, fallbacks and malformed starts. The
 * end-to-end loop lives in `responses-tool-input-loop.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import type { TextStreamPart, ToolSet } from 'ai';
import { responsesToolInputTransform } from '@/lib/ai/responses-tool-input';

type StreamPart = TextStreamPart<ToolSet>;
type Schedule = (callback: () => void, milliseconds: number) => () => void;

function raw(event: unknown): StreamPart {
  return { type: 'raw', rawValue: event } as StreamPart;
}
function added(item: Record<string, unknown>, index = 0): StreamPart {
  return raw({ type: 'response.output_item.added', output_index: index, item });
}
function delta(itemId: string, text: string): StreamPart {
  return raw({ type: 'response.function_call_arguments.delta', item_id: itemId, delta: text });
}
function done(item: Record<string, unknown>, index = 0): StreamPart {
  return raw({ type: 'response.output_item.done', output_index: index, item });
}
function argsDone(itemId: string, argumentsText: string): StreamPart {
  return raw({ type: 'response.function_call_arguments.done', item_id: itemId, arguments: argumentsText });
}
function callItem(itemId: string, callId: string, name = 'file_write'): Record<string, unknown> {
  return { type: 'function_call', id: itemId, call_id: callId, name, arguments: '' };
}

function manualSchedule() {
  const timers: Array<{ callback: () => void; cancelled: boolean; ms: number }> = [];
  const schedule: Schedule = (callback, milliseconds) => {
    const timer = { callback, cancelled: false, ms: milliseconds };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  return { timers, schedule };
}

/** Drain a transform's readable side while allowing incremental assertions. */
function watch(options: Parameters<typeof responsesToolInputTransform>[0] = {}) {
  const stream = responsesToolInputTransform<ToolSet>(options)({
    tools: {} as ToolSet,
    stopStream: () => {},
  });
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const out: StreamPart[] = [];
  let finished = false;
  const waiters = new Set<() => void>();
  const done = (async () => {
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        out.push(next.value);
        for (const wake of waiters) wake();
      }
    } finally {
      finished = true;
      for (const wake of waiters) wake();
    }
  })();
  const until = async (count: number): Promise<StreamPart[]> => {
    while (out.length < count && !finished) {
      await new Promise<void>((resolve) => waiters.add(resolve));
    }
    return out;
  };
  return {
    writer,
    out,
    until,
    async close() {
      await writer.close();
      await done;
      return out;
    },
  };
}

describe('responsesToolInputTransform', () => {
  it('emits start immediately, first delta immediately, then coalesces by time', async () => {
    const { timers, schedule } = manualSchedule();
    const stream = watch({ flushIntervalMs: 100, schedule });

    await stream.writer.write(added(callItem('fc', 'call-1')));
    let out = await stream.until(2);
    expect(out[0]).toMatchObject({ type: 'tool-input-start', id: 'call-1', toolName: 'file_write' });

    await stream.writer.write(delta('fc', 'a'));
    out = await stream.until(4);
    expect(out[2]).toEqual({ type: 'tool-input-delta', id: 'call-1', delta: 'a' });
    expect(timers).toHaveLength(0);

    // Later deltas ride one window; no second timer is armed while it is open.
    await stream.writer.write(delta('fc', 'b'));
    await stream.writer.write(delta('fc', 'c'));
    await stream.until(6);
    expect(out.some((part) => part.type === 'tool-input-delta' && part.delta === 'bc')).toBe(false);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(100);

    timers[0]!.callback();
    out = await stream.until(7);
    expect(out[6]).toEqual({ type: 'tool-input-delta', id: 'call-1', delta: 'bc' });
    await stream.close();
    expect(timers[0]!.cancelled).toBe(false);
  });

  it('flushes pending synchronously before final done and ignores late deltas', async () => {
    const { timers, schedule } = manualSchedule();
    const stream = watch({ schedule });
    const full = JSON.stringify({ name: 'notes.md', content: 'hello' });

    await stream.writer.write(added(callItem('fc', 'call-1')));
    await stream.writer.write(delta('fc', '{"name"'));
    await stream.writer.write(delta('fc', ':"notes.md"'));
    await stream.until(5);
    expect(timers).toHaveLength(1);

    await stream.writer.write(done({ ...callItem('fc', 'call-1'), arguments: full }));
    const out = await stream.until(7);
    expect(timers[0]!.cancelled).toBe(true);
    // Pending flushes before the raw done event; the provider's final tool-call
    // will update the same part to input-available afterwards.
    expect(out[5]).toEqual({ type: 'tool-input-delta', id: 'call-1', delta: ':"notes.md"' });
    expect(out[6]).toMatchObject({ type: 'raw' });

    // A late delta after a completed call must not reopen input-streaming.
    await stream.writer.write(delta('fc', 'late'));
    await stream.until(8);
    expect(out.some((part) => part.type === 'tool-input-delta' && part.delta === 'late')).toBe(false);
    await stream.close();
  });

  it('uses the done arguments when a gateway omits all deltas', async () => {
    const full = JSON.stringify({ name: 'empty.md', content: 'whole' });
    const stream = watch();
    await stream.writer.write(added(callItem('fc', 'call-1')));
    await stream.writer.write(argsDone('fc', full));
    const out = await stream.until(4);
    expect(out[0]).toMatchObject({ type: 'tool-input-start', id: 'call-1' });
    expect(out[2]).toEqual({ type: 'tool-input-delta', id: 'call-1', delta: full });
    await stream.close();
  });

  it('caps a burst by pending characters and cancels that window', async () => {
    const { timers, schedule } = manualSchedule();
    const stream = watch({ maxPendingChars: 4, schedule });
    await stream.writer.write(added(callItem('fc', 'call-1')));
    await stream.writer.write(delta('fc', 'a')); // first delta: immediate
    await stream.writer.write(delta('fc', 'bc')); // pending, schedules window
    await stream.writer.write(delta('fc', 'de')); // reaches 4: flush now
    const out = await stream.until(7);
    expect(
      out
        .filter((part): part is Extract<StreamPart, { type: 'tool-input-delta' }> => part.type === 'tool-input-delta')
        .map((part) => part.delta),
    ).toEqual(['a', 'bcde']);
    expect(timers[0]!.cancelled).toBe(true);
    await stream.close();
  });

  it('keeps parallel calls apart and leaves custom tool calls to the adapter', async () => {
    const { timers, schedule } = manualSchedule();
    const stream = watch({ schedule });
    await stream.writer.write(added(callItem('fc1', 'call-1'), 0));
    await stream.writer.write(added(callItem('fc2', 'call-2'), 1));
    await stream.writer.write(delta('fc1', 'one'));
    await stream.writer.write(delta('fc2', 'two'));
    // Second delta per call arms its own window instead of flushing immediately.
    await stream.writer.write(delta('fc1', '!'));
    await stream.writer.write(delta('fc2', '?'));
    await stream.writer.write({ type: 'tool-input-start', id: 'custom-1', toolName: 'custom' } as StreamPart);
    await stream.until(11);
    expect(timers).toHaveLength(2);

    timers[1]!.callback();
    timers[0]!.callback();
    const out = await stream.until(13);
    expect(
      out
        .filter((part): part is Extract<StreamPart, { type: 'tool-input-delta' }> => part.type === 'tool-input-delta')
        .map((part) => [part.id, part.delta]),
    ).toEqual([
      ['call-1', 'one'],
      ['call-2', 'two'],
      ['call-2', '?'],
      ['call-1', '!'],
    ]);
    // The adapter's own custom_tool_call events pass through, with no synthesis.
    await stream.writer.write(raw({ type: 'response.output_item.added', item: { type: 'custom_tool_call', id: 'ct' } }));
    await stream.close();
  });

  it('skips malformed starts without throwing and still passes the raw event', async () => {
    const stream = watch();
    await stream.writer.write(added({ type: 'function_call', id: 'fc', call_id: '', name: 'file_write' }));
    await stream.writer.write(delta('fc', 'ignored'));
    const out = await stream.close();
    expect(out.every((part) => part.type === 'raw')).toBe(true);
    expect(out).toHaveLength(2);
  });

  it('flushes pending when the stream closes without a done event', async () => {
    const { timers, schedule } = manualSchedule();
    const stream = watch({ schedule });
    await stream.writer.write(added(callItem('fc', 'call-1')));
    await stream.writer.write(delta('fc', 'a'));
    await stream.writer.write(delta('fc', 'bc'));
    await stream.until(5);
    const out = await stream.close();
    expect(
      out
        .filter((part): part is Extract<StreamPart, { type: 'tool-input-delta' }> => part.type === 'tool-input-delta')
        .map((part) => part.delta),
    ).toEqual(['a', 'bc']);
    expect(timers[0]!.cancelled).toBe(true);
  });

  it('flushes pending before the final tool-call even without a raw done event', async () => {
    const { timers, schedule } = manualSchedule();
    const stream = watch({ schedule });
    await stream.writer.write(added(callItem('fc', 'call-1')));
    await stream.writer.write(delta('fc', 'a'));
    await stream.writer.write(delta('fc', 'bc'));
    await stream.until(5);
    const final = {
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'file_write',
      input: '{}',
    } as StreamPart;
    await stream.writer.write(final);
    const out = await stream.until(7);
    expect(out[5]).toEqual({ type: 'tool-input-delta', id: 'call-1', delta: 'bc' });
    expect(out[6]).toEqual(final);
    expect(timers[0]!.cancelled).toBe(true);
    await stream.close();
  });
});
