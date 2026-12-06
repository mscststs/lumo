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

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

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

const IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function baseProps() {
  return {
    isStreaming: false,
    canAcceptImages: true,
    onSend: vi.fn(),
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
    expect(view.getByText('quoted paragraph')).toBeTruthy();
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
