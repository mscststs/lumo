/**
 * Open a stored file in a single reusable preview tab.
 *
 * Preview pages are identified by their complete URL, including the encoded file
 * name. Keeping this behaviour in one place makes Agent, sidebar, and options
 * page previews behave identically.
 */

import { fileStorage } from '@/lib/files/storage';

interface FilePreviewTabResult {
  url: string;
  tab: chrome.tabs.Tab;
  reused: boolean;
}

/**
 * Calls for the same preview URL are serialized within an extension context.
 * Without this guard, two nearly simultaneous tool calls can both observe that
 * no tab exists and create duplicate preview tabs.
 */
const inFlightPreviews = new Map<string, Promise<FilePreviewTabResult>>();

export function filePreviewUrl(name: string): string {
  return chrome.runtime.getURL(`/preview.html?file=${encodeURIComponent(name)}`);
}

async function focusPreviewTab(tab: chrome.tabs.Tab): Promise<void> {
  if (tab.id == null) {
    throw new Error('Preview tab has no id');
  }

  await chrome.tabs.update(tab.id, { active: true });
  if (tab.windowId != null) {
    await chrome.windows.update(tab.windowId, { focused: true });
  }
}

async function openPreviewTab(url: string): Promise<FilePreviewTabResult> {
  let tabs: chrome.tabs.Tab[];
  try {
    tabs = await chrome.tabs.query({ url });
  } catch {
    // Creating the tab is still a useful fallback if querying tabs is
    // temporarily unavailable. Normal extension contexts have the `tabs`
    // permission, so this is only for degraded browser/API environments.
    tabs = [];
  }

  const existing = tabs.find((tab) => tab.id != null);
  if (existing) {
    try {
      await focusPreviewTab(existing);
      return { url, tab: existing, reused: true };
    } catch {
      // The tab may have been closed between query and update. Creating a new
      // tab is then correct; the next query will no longer find the stale tab.
    }
  }

  const created = await chrome.tabs.create({ url, active: true });
  return { url, tab: created, reused: false };
}

/**
 * Scratch path an HTML message attachment is previewed from.
 *
 * Attachments are message content, not library documents, and the preview page
 * reads a path. The path is derived from the attachment id so repeated preview
 * clicks reuse one tab (the tab URL is the path) instead of piling up copies,
 * and it lives under `tmp/`, which is hidden from the library, mentions and
 * backups and is pruned by the scratch retention pass.
 */
export function attachmentPreviewPath(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'attachment';
  return `tmp/attachment-preview-${safe}.html`;
}

/**
 * Render an HTML attachment from a transcript in the preview tab.
 *
 * The transcript itself only ever shows the source: HTML rendered inline in a
 * privileged extension document is untrusted DOM with access to the panel's
 * layout. The preview tab renders it inside the manifest sandbox page instead.
 */
export async function openHtmlAttachmentPreview(id: string, content: string): Promise<FilePreviewTabResult> {
  const name = attachmentPreviewPath(id);
  await fileStorage.writeFile(name, content, { mimeType: 'text/html' });
  return openFilePreview(name);
}

export async function openFilePreview(name: string): Promise<FilePreviewTabResult> {
  const url = filePreviewUrl(name);
  const pending = inFlightPreviews.get(url);
  if (pending) return pending;

  const request = openPreviewTab(url);
  inFlightPreviews.set(url, request);

  try {
    return await request;
  } finally {
    if (inFlightPreviews.get(url) === request) {
      inFlightPreviews.delete(url);
    }
  }
}
