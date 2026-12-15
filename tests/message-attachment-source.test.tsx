// @vitest-environment jsdom
/**
 * An HTML attachment in the transcript is shown as source, and previewing it
 * leaves the panel.
 *
 * The fragment comes from an arbitrary page (a drag or a paste), so the card must
 * never install it as DOM in the privileged side panel: a dropped fragment can
 * restyle or frame the panel even when CSP blocks its scripts. Preview is the
 * preview tab's job, where the manifest sandbox page renders it behind an opaque
 * origin.
 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { installChrome } from './helpers/mocks';
import { fileStorage } from '@/lib/files/storage';
import { buildUserMessage } from '@/lib/conversation/user-message';
import type { TextAttachment } from '@/types';

vi.mock('react-i18next', async () => (await import('./helpers/mocks')).i18nMock({ language: 'en-US' }));

const { MessageBubble } = await import('@/components/chat/MessageBubble');

const HTML = '<style>body{display:none}</style><img src="https://example.test/p.png"><b>kept</b>';

const ATTACHMENT: TextAttachment = {
  id: 'att-1',
  mediaType: 'text/html',
  content: HTML,
  preview: 'kept',
};

function renderMessage() {
  return render(
    <MessageBubble
      message={buildUserMessage({
        id: 'm1',
        text: '',
        images: [],
        textAttachments: [ATTACHMENT],
        timestamp: 0,
      })}
    />,
  );
}

function expand() {
  // The header's accessible name carries the label and the preview line.
  fireEvent.click(screen.getByText('HTML'));
}

afterEach(async () => {
  cleanup();
  await fileStorage.clearFiles();
  vi.unstubAllGlobals();
});

describe('HTML transcript attachment', () => {
  it('expands to its source without installing the markup in the panel', () => {
    const { container } = renderMessage();
    expand();

    screen.getByText(HTML);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('style')).toBeNull();
  });

  it('previews the attachment in the preview tab with its mime type intact', async () => {
    const tabsCreate = vi.fn().mockResolvedValue({ id: 3, windowId: 1 });
    installChrome({
      extra: {
        tabs: {
          query: vi.fn().mockResolvedValue([]),
          create: tabsCreate,
          update: vi.fn(),
        },
        windows: { update: vi.fn() },
      },
    });

    renderMessage();
    expand();
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.files.preview' }));

    await waitFor(() => expect(tabsCreate).toHaveBeenCalledTimes(1));
    const url = tabsCreate.mock.calls[0]?.[0]?.url as string;
    const file = decodeURIComponent(url.split('file=')[1] ?? '');
    expect(file.startsWith('tmp/attachment-preview-')).toBe(true);

    const metadata = await fileStorage.getMetadata(file);
    expect(metadata?.mimeType).toBe('text/html');
    expect(metadata?.size).toBe(new TextEncoder().encode(HTML).length);
  });
});
