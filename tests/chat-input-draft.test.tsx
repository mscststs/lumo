/**
 * @vitest-environment jsdom
 *
 * The composer's half of draft persistence: a restored draft becomes the input's
 * *initial* state, every edit is reported upwards, and sending reports the now
 * empty composer (which is what deletes the stored record).
 *
 * The mount-time report is deliberately absent: it would refresh the timestamp
 * of a draft the user has not touched, keeping it past its retention window.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup, act } from '@testing-library/react';
import { ChatInput } from '@/components/chat/ChatInput';
import type { UISettings, TextAttachment } from '@/types';

vi.mock('react-i18next', async () => (await import('./helpers/mocks')).i18nMock());

const settings = { pasteThreshold: 500, sendKey: 'enter' } as UISettings;

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getUISettings: async () => settings,
    getMentionSettings: async () => ({ enabled: true, tabsEnabled: true, filesEnabled: true }),
  },
}));

vi.mock('@/store/useCommands', () => ({
  useEnabledCommands: () => [],
  useCommandSettings: () => ({
    settings: { enabled: true, applyTiming: 'send', userCommands: [], disabledBuiltins: [] },
    isLoaded: true,
    setSettings: async () => {},
  }),
}));

vi.mock('@/lib/platform/use-storage-watch', () => ({
  useStorageWatch: () => {},
}));

const ATTACHMENT: TextAttachment = {
  id: 'attachment-1',
  kind: 'text',
  mediaType: 'text/plain',
  content: 'quoted paragraph',
  preview: 'quoted paragraph',
};

/** The page chip a tab-scoped panel seeds itself with. */
const SEEDED: TextAttachment = {
  id: 'seeded-1',
  kind: 'page-context',
  mediaType: 'text/plain',
  content: 'tabId: 7',
  preview: 'Page',
};

const IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/**
 * `onSend` reports acceptance, so the stub has to say yes: a refusal is what keeps
 * the composer's content in place, and that has its own case below.
 */
function baseProps() {
  return {
    isStreaming: false,
    onSend: vi.fn(() => true),
    onStop: vi.fn(),
    isInternalDrag: false,
  };
}

// Vitest runs with globals disabled, so Testing Library cannot register its own
// cleanup; without this every test sees the previous test's composer too.
afterEach(cleanup);

describe('ChatInput drafts', () => {
  it('starts from the restored text, attachments and images', () => {
    const view = render(
      <ChatInput
        {...baseProps()}
        initialDraft={{ text: 'unfinished question', images: [IMAGE], textAttachments: [ATTACHMENT] }}
      />,
    );

    const textarea = view.container.querySelector('textarea')!;
    expect(textarea.value).toBe('unfinished question');
    view.getByText('quoted paragraph');
    expect(view.container.querySelectorAll('img')).toHaveLength(1);
  });

  it('does not report the restored draft on mount', () => {
    const onDraftChange = vi.fn();
    render(
      <ChatInput
        {...baseProps()}
        onDraftChange={onDraftChange}
        initialDraft={{ text: 'restored', images: [], textAttachments: [] }}
      />,
    );
    expect(onDraftChange).not.toHaveBeenCalled();
  });

  it('reports every edit so it can be persisted', () => {
    const onDraftChange = vi.fn();
    const view = render(
      <ChatInput
        {...baseProps()}
        onDraftChange={onDraftChange}
        initialDraft={{ text: '', images: [], textAttachments: [] }}
      />,
    );

    fireEvent.change(view.container.querySelector('textarea')!, {
      target: { value: 'half a thought' },
    });

    expect(onDraftChange).toHaveBeenCalledWith({
      text: 'half a thought',
      images: [],
      textAttachments: [],
    });
  });

  it('reports the emptied composer after a send, deleting the stored draft', () => {
    const onDraftChange = vi.fn();
    const props = baseProps();
    const view = render(
      <ChatInput
        {...props}
        onDraftChange={onDraftChange}
        initialDraft={{ text: 'send me', images: [IMAGE], textAttachments: [ATTACHMENT] }}
      />,
    );

    fireEvent.click(view.getByLabelText('sidebar.send'));

    expect(props.onSend).toHaveBeenCalledWith('send me', [IMAGE], [ATTACHMENT]);
    expect(onDraftChange).toHaveBeenLastCalledWith({
      text: '',
      images: [],
      textAttachments: [],
    });
  });

  it('keeps the draft when the panel refuses the send', () => {
    const onDraftChange = vi.fn();
    const props = baseProps();
    const view = render(
      <ChatInput
        {...props}
        onSend={vi.fn(() => false)}
        onDraftChange={onDraftChange}
        initialDraft={{ text: 'no model configured', images: [], textAttachments: [] }}
      />,
    );

    fireEvent.click(view.getByLabelText('sidebar.send'));

    // The turn was refused (nothing selected), so nothing was sent and nothing may
    // be destroyed: the text stays in the box and the stored draft stays on disk.
    expect(view.container.querySelector('textarea')!.value).toBe('no model configured');
    expect(onDraftChange).not.toHaveBeenCalled();
  });

  it('separates a page chip the panel seeded from content the user owns', () => {
    const ref = { current: null as null | import('@/components/chat/ChatInput').ChatInputHandle };
    const view = render(
      <ChatInput
        {...baseProps()}
        ref={(handle) => {
          ref.current = handle;
        }}
      />,
    );

    // The chip a tab-scoped panel attaches to its own blank chat is the panel's
    // identity, not something a send would destroy — so it must not read as a
    // draft, which is what used to stop every right-click action from running.
    act(() => ref.current!.addAutoContextAttachment(SEEDED));
    expect(ref.current!.hasContent()).toBe(true);
    expect(ref.current!.hasUserContent()).toBe(false);

    // A chip the user adds is theirs, and reads as content from then on.
    act(() => ref.current!.addTextAttachment(ATTACHMENT));
    expect(ref.current!.hasUserContent()).toBe(true);
    view.unmount();
  });

  it('empties the whole composer when a sent action takes it', () => {
    const onDraftChange = vi.fn();
    const ref = { current: null as null | import('@/components/chat/ChatInput').ChatInputHandle };
    render(
      <ChatInput
        {...baseProps()}
        ref={(handle) => {
          ref.current = handle;
        }}
        onDraftChange={onDraftChange}
        initialDraft={{ text: 'half a thought', images: [IMAGE], textAttachments: [ATTACHMENT] }}
      />,
    );

    act(() => {
      ref.current!.addAutoContextAttachment(SEEDED);
      ref.current!.clearComposer();
    });

    // Everything goes, not just the seeded chip: the click was the instruction,
    // and anything left behind would attach itself to the user's next message.
    expect(ref.current!.hasContent()).toBe(false);
    expect(ref.current!.hasUserContent()).toBe(false);
    // Reported synchronously, so an unmount cannot resurrect the replaced draft.
    expect(onDraftChange).toHaveBeenLastCalledWith({
      text: '',
      images: [],
      textAttachments: [],
    });
  });

  it('reports content added through the imperative handle (queued message returned)', () => {
    const onDraftChange = vi.fn();
    const ref = { current: null as null | import('@/components/chat/ChatInput').ChatInputHandle };
    render(
      <ChatInput
        {...baseProps()}
        ref={(handle) => {
          ref.current = handle;
        }}
        onDraftChange={onDraftChange}
        initialDraft={{ text: '', images: [], textAttachments: [] }}
      />,
    );

    act(() => ref.current!.prefill('withdrawn from the queue'));

    expect(onDraftChange).toHaveBeenLastCalledWith({
      text: 'withdrawn from the queue',
      images: [],
      textAttachments: [],
    });
  });
});
