/**
 * Page context attachments.
 *
 * A quick action fired from the right-click menu carries the identity of the
 * page it came from. Without it the model sees "translate this page" with no
 * idea which tab that is — and, worse, would guess a `tabId` when calling
 * `page_read` / `page_snapshot`, silently operating on whichever tab happens to
 * be active by the time the request lands.
 *
 * So every quick action ships a text attachment holding the tab id, title and
 * URL. `tabId` is the load-bearing field: it is the exact value the `page_*` and
 * `browser_*` MCP tools take, which turns the attachment from a display label
 * into an actionable handle.
 *
 * The rendered body is plain text rather than JSON so it reads naturally in the
 * transcript and stays cheap in tokens.
 */

import type { TextAttachment } from '@/types';

export interface PageContext {
  /** Chrome tab id — pass this straight to the `page_*` / `browser_*` tools. */
  tabId: number;
  title: string;
  url: string;
}

/** Marker prefix so the model can spot the block. Never shown in the UI. */
const PAGE_CONTEXT_HEADER = 'referenced browser tab';

/**
 * Renders a page context as the plain identity block stored on the attachment
 * and shown in the transcript's attachment card. Deliberately free of the
 * `[referenced browser tab]` marker and the tool-calling hint — those are for
 * the model only and are appended at serialisation time via
 * {@link formatPageContextForModel}, so the UI card stays clean prose.
 */
export function formatPageContext(context: PageContext): string {
  return [
    `tabId: ${context.tabId}`,
    `title: ${context.title}`,
    `url: ${context.url}`,
  ].join('\n');
}

/**
 * Renders a page context as the text the model receives, with the semantic
 * marker and the tool-calling convention prepended/appended.
 *
 * The trailing hint is what makes `tabId` usable: stating the calling
 * convention inline is far more reliable than hoping the model infers that the
 * number matches the `tabId` parameter of the page tools.
 */
export function formatPageContextForModel(context: PageContext): string {
  return [
    `[${PAGE_CONTEXT_HEADER}]`,
    formatPageContext(context),
    '',
    `Use tabId ${context.tabId} when calling page_* or browser_* tools so they act on this exact tab.`,
  ].join('\n');
}

/**
 * Builds the attachment chip shown in the input box and the transcript.
 *
 * `content` stays clean for the UI card; `modelText` carries the marker and
 * tool-calling hint that only the model should read (see
 * {@link serializeAttachmentForModel}).
 *
 * @param id Caller-supplied id so the caller owns uuid generation (this module
 *   stays pure and testable).
 * @param label Localised label for the chip, e.g. "Page".
 */
export function buildPageContextAttachment(
  id: string,
  context: PageContext,
  label: string,
): TextAttachment {
  return {
    id,
    kind: 'page-context',
    mediaType: 'text/plain',
    content: formatPageContext(context),
    modelText: formatPageContextForModel(context),
    // The title is the only part worth surfacing in a narrow chip; the URL is
    // usually too long to read at sidebar width and is one click away in the
    // expanded card.
    preview: context.title || context.url,
    label,
  };
}

/** Whether an attachment is a page context block. */
export function isPageContextAttachment(attachment: TextAttachment): boolean {
  return attachment.kind === 'page-context';
}

/** First line of the rendered block: `tabId: 42`. */
const TAB_ID_LINE = /^tabId:[ \t]*(-?\d+)[ \t]*$/m;

/**
 * The tab an attachment names, or `null` when it names none.
 *
 * Read back out of the rendered block rather than carried in a second field: a
 * draft resumed from an older build, or one dragged between panels, arrives as
 * the persisted shape, and the block is the only thing every writer agrees on.
 */
export function pageContextTabId(attachment: TextAttachment): number | null {
  if (!isPageContextAttachment(attachment)) return null;
  const match = TAB_ID_LINE.exec(attachment.content);
  if (!match) return null;
  const tabId = Number(match[1]);
  return Number.isSafeInteger(tabId) ? tabId : null;
}

/**
 * Appends `attachment`, or **replaces** the page context already naming the same
 * tab.
 *
 * One chip per tab is the rule because the chip *is* the page identity: two of
 * them put the same `tabId` block in the prompt twice and show the user two
 * cards for one page. Replacing rather than ignoring is what lets a second
 * attach refresh a stale `title`/`url` — the tab may have navigated since the
 * first chip was made.
 *
 * The position of the replaced chip is kept, so the strip does not reshuffle
 * under the pointer; every other attachment kind is appended untouched.
 */
export function mergePageContextAttachment(
  attachments: readonly TextAttachment[],
  attachment: TextAttachment,
): TextAttachment[] {
  const tabId = pageContextTabId(attachment);
  if (tabId === null) return [...attachments, attachment];

  const index = attachments.findIndex((existing) => pageContextTabId(existing) === tabId);
  if (index === -1) return [...attachments, attachment];

  const merged = [...attachments];
  merged[index] = attachment;
  return merged;
}
