/**
 * The one offscreen document this extension is allowed.
 *
 * Chrome permits a single offscreen document per extension, and Lumo already
 * uses it for the Linux VM. The turn host lives in the same document for the same
 * reason the VM does: it must survive the side panel, and it needs DOM APIs the
 * service worker does not have.
 *
 * Creation is idempotent and race-safe: two panels opening at once both call
 * `hasDocument()` first, and the loser of a `createDocument` race re-checks
 * instead of surfacing a spurious "already exists" error.
 */

export const OFFSCREEN_PAGE = 'offscreen.html';

/** True when this platform can host the runtime at all (Chrome/Edge 109+). */
export function canHostOffscreenDocument(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.offscreen?.createDocument);
}

/**
 * The reasons list is a declaration of *why* the document exists; Chrome shows
 * it to the user in extension details. Both runtimes live here, so the
 * justification names both.
 */
const OFFSCREEN_JUSTIFICATION =
  'Run the assistant turn runtime and the sandboxed Linux VM in the background.';

/**
 * Whether this code is running *inside* the offscreen document.
 *
 * The document is the one extension context with `chrome.runtime` and no other
 * `chrome.*` surface, so the path check is the reliable signal; it is also what
 * keeps tests (which run on `http://localhost/`) from being misdetected.
 */
export function isOffscreenHost(): boolean {
  return (
    typeof location !== 'undefined' &&
    typeof chrome !== 'undefined' &&
    Boolean(chrome.runtime) &&
    location.pathname.endsWith(`/${OFFSCREEN_PAGE}`)
  );
}

/** Create the document unless it already exists. */
export async function ensureOffscreenDocument(): Promise<void> {
  const offscreen = typeof chrome === 'undefined' ? undefined : chrome.offscreen;
  if (!offscreen) {
    throw new Error('This browser has no offscreen document API (Chrome/Edge 109+ required).');
  }
  if (await offscreen.hasDocument()) return;

  try {
    await offscreen.createDocument({
      url: OFFSCREEN_PAGE,
      reasons: [offscreen.Reason.WORKERS],
      justification: OFFSCREEN_JUSTIFICATION,
    });
  } catch (error) {
    // Two panels can race to create the one allowed document; the loser sees an
    // "already exists" rejection and can simply continue.
    if (!(await offscreen.hasDocument())) throw error;
  }
}
