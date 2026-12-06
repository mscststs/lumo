/**
 * @vitest-environment jsdom
 *
 * The write policy of the composer draft hook.
 *
 * These are the failure modes that are invisible in a manual test but ruin the
 * feature: writing the empty initial state over a stored draft, committing an
 * older draft after a newer one, and dropping the last keystroke because the
 * debounce had not fired when the panel went away.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { SAVE_DEBOUNCE_MS, useComposerDraft } from '@/store/useComposerDraft';
import type { ComposerDraft, ComposerDraftContent } from '@/lib/conversation/composer-draft';

vi.mock('@/lib/platform/window-id', () => ({ useWindowId: () => 7 }));

const mocks = vi.hoisted(() => ({
  load: vi.fn<(id: string) => Promise<ComposerDraft | null>>(),
  save: vi.fn<(id: string, content: ComposerDraftContent) => Promise<void>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
  prune: vi.fn(async () => 0),
}));

vi.mock('@/lib/conversation/draft-store', () => ({
  loadComposerDraft: (id: string) => mocks.load(id),
  saveComposerDraft: (id: string, content: ComposerDraftContent) => mocks.save(id, content),
  removeComposerDraft: (id: string) => mocks.remove(id),
  pruneComposerDrafts: () => mocks.prune(),
}));

const KEY = '7:1';

function content(text: string): ComposerDraftContent {
  return { text, images: [], textAttachments: [] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Waits past the debounce (real timers: React's scheduling is not faked). */
async function waitPastDebounce() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, SAVE_DEBOUNCE_MS + 25));
  });
}

/** Lets pending promise callbacks run without advancing wall-clock time. */
async function flushMicrotasks() {
  await act(async () => {});
}

beforeEach(() => {
  mocks.load.mockReset();
  mocks.save.mockReset();
  mocks.remove.mockReset();
  mocks.prune.mockClear();
  mocks.load.mockResolvedValue(null);
  mocks.save.mockResolvedValue();
  mocks.remove.mockResolvedValue();
});

describe('useComposerDraft', () => {
  it('restores the stored draft for its own window and slot', async () => {
    mocks.load.mockResolvedValue({
      id: KEY,
      text: 'in progress',
      images: ['data:image/png;base64,AA'],
      textAttachments: [],
      updatedAt: 1,
    });

    const { result } = renderHook(() => useComposerDraft({ slot: 1 }));
    await flushMicrotasks();

    expect(mocks.load).toHaveBeenCalledWith(KEY);
    expect(result.current.isReady).toBe(true);
    expect(result.current.draft?.text).toBe('in progress');
    expect(result.current.hasDraft()).toBe(true);
  });

  it('still becomes ready when the read fails', async () => {
    mocks.load.mockRejectedValue(new Error('db closed'));

    const { result } = renderHook(() => useComposerDraft({ slot: 1 }));
    await flushMicrotasks();

    // A failed read must not leave the panel without a composer forever.
    expect(result.current.isReady).toBe(true);
    expect(result.current.draft).toBeNull();
    expect(result.current.hasDraft()).toBe(false);
  });

  it('never writes before the stored draft has been read', async () => {
    const pending = deferred<ComposerDraft | null>();
    mocks.load.mockReturnValue(pending.promise);

    const { result } = renderHook(() => useComposerDraft({ slot: 1 }));
    act(() => result.current.save(content('typed too early')));
    await waitPastDebounce();

    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();

    // Once the read lands, even the debounced write is dropped: this call
    // predates the composer, so it cannot describe real user input.
    await act(async () => {
      pending.resolve({
        id: KEY,
        text: 'stored',
        images: [],
        textAttachments: [],
        updatedAt: 1,
      });
    });
    await waitPastDebounce();

    expect(mocks.save).not.toHaveBeenCalled();
    expect(result.current.draft?.text).toBe('stored');
    expect(result.current.hasDraft()).toBe(true);
  });

  it('writes nothing until the draft actually changes', async () => {
    mocks.load.mockResolvedValue({
      id: KEY,
      text: 'untouched',
      images: [],
      textAttachments: [],
      updatedAt: 1,
    });

    const { result } = renderHook(() => useComposerDraft({ slot: 1 }));
    await flushMicrotasks();
    await waitPastDebounce();

    // A restored draft is already on disk; rewriting it would only extend the
    // age that eventually retires it.
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(result.current.hasDraft()).toBe(true);
  });

  it('coalesces a burst of edits into one write of the newest content', async () => {
    const { result } = renderHook(() => useComposerDraft({ slot: 1 }));
    await flushMicrotasks();

    act(() => {
      result.current.save(content('a'));
      result.current.save(content('ab'));
      result.current.save(content('abc'));
    });
    await waitPastDebounce();

    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith(KEY, content('abc'));
  });

  it('deletes the record when the composer empties', async () => {
    const { result } = renderHook(() => useComposerDraft({ slot: 1 }));
    await flushMicrotasks();

    act(() => result.current.save(content('sent')));
    await waitPastDebounce();
    act(() => result.current.save(content('   ')));
    await waitPastDebounce();

    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.remove).toHaveBeenCalledWith(KEY);
  });

  it('flushes the pending edit when the document is hidden', async () => {
    const { result } = renderHook(() => useComposerDraft({ slot: 1 }));
    await flushMicrotasks();

    act(() => result.current.save(content('closed too fast')));
    expect(mocks.save).not.toHaveBeenCalled();

    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flushMicrotasks();

    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith(KEY, content('closed too fast'));
    visibility.mockRestore();
  });

  it('commits immediately when the caller forces a flush', async () => {
    const { result } = renderHook(() => useComposerDraft({ slot: 1 }));
    await flushMicrotasks();

    // `/exit` closes the document; starting the write before it goes away is
    // the whole reason this is exposed.
    act(() => result.current.save(content('/exit')));
    act(() => result.current.flush());
    await flushMicrotasks();

    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith(KEY, content('/exit'));
  });

  it('flushes the pending edit on unmount', async () => {
    const { result, unmount } = renderHook(() => useComposerDraft({ slot: 1 }));
    await flushMicrotasks();

    act(() => result.current.save(content('panel collapsed')));
    unmount();
    await flushMicrotasks();

    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith(KEY, content('panel collapsed'));
  });

  it('keeps writes ordered so an older draft cannot land last', async () => {
    const { result } = renderHook(() => useComposerDraft({ slot: 1 }));
    await flushMicrotasks();

    const first = deferred<void>();
    mocks.save.mockReturnValueOnce(first.promise);

    act(() => result.current.save(content('first')));
    await waitPastDebounce();
    expect(mocks.save).toHaveBeenCalledTimes(1);

    // The second edit arrives while the first write is still open: it must not
    // start a second transaction that could commit before the first.
    act(() => result.current.save(content('second')));
    await waitPastDebounce();
    expect(mocks.save).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.resolve();
      await first.promise;
    });
    await flushMicrotasks();

    expect(mocks.save).toHaveBeenCalledTimes(2);
    expect(mocks.save.mock.calls[1]?.[1]).toEqual(content('second'));
  });

  /*
   * A panel can leave the screen with messages still queued behind a running
   * turn. The composer is unmounting, so `append` is the only path left: it
   * merges them into the stored draft instead of letting the user's text vanish
   * with the layout.
   */

  it('appends queued messages to the stored draft', async () => {
    mocks.load.mockResolvedValue({
      id: KEY,
      text: 'half written',
      images: [],
      textAttachments: [],
      updatedAt: 1,
    });

    const { result } = renderHook(() => useComposerDraft({ slot: 1 }));
    await flushMicrotasks();

    act(() =>
      result.current.append([
        content('queued one'),
        { text: 'queued two', images: ['data:image/png;base64,BB'], textAttachments: [] },
      ]),
    );
    await flushMicrotasks();

    // The draft the user was writing comes first: the messages they queued later
    // were written later, and that order is the one they would type in.
    expect(mocks.save).toHaveBeenLastCalledWith(KEY, {
      text: 'half written\n\nqueued one\n\nqueued two',
      images: ['data:image/png;base64,BB'],
      textAttachments: [],
    });
  });

  it('does nothing before the stored draft has been read', async () => {
    const pending = deferred<ComposerDraft | null>();
    mocks.load.mockReturnValue(pending.promise);

    const { result } = renderHook(() => useComposerDraft({ slot: 1 }));
    act(() => result.current.append([content('queued')]));
    await flushMicrotasks();

    // Writing here would overwrite a draft this tab has not read yet.
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });
});
