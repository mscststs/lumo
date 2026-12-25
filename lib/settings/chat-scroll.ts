/**
 * How the transcript scrolls.
 *
 * Both modes follow the output as it streams; they differ only in where a new
 * question lands when it is sent:
 *
 * - `'auto'` (default) — the historical behaviour: the list sticks to the
 *   bottom, so the newest message is always in view.
 *   Implemented by `use-stick-to-bottom`; see `components/chat/useChatScroll.ts`.
 * - `'anchor'` — the question is placed at the top of the viewport, its reply
 *   is rendered below, and the view keeps following the reply from there. While
 *   the reply fits on screen the question stays at the top; once it outgrows the
 *   viewport the transcript follows the newest tokens like `'auto'`, and a
 *   manual upward scroll releases the follow until the reader returns to the end
 *   or sends again.
 *
 * Free of i18next and browser APIs on purpose — `store/storage-schema.ts`
 * imports it, and that module is on the background worker's startup path.
 */

export type ChatScrollMode = 'auto' | 'anchor';

export const DEFAULT_CHAT_SCROLL_MODE: ChatScrollMode = 'auto';

/** Every valid value, in display order, shared by the options dropdown. */
export const CHAT_SCROLL_MODES: readonly ChatScrollMode[] = ['auto', 'anchor'];

/**
 * Coerces a stored or imported value into a mode.
 *
 * A config written before this setting existed, or a hand-edited export, must
 * land on `'auto'` — the behaviour every existing install already has.
 */
export function normalizeChatScrollMode(raw: unknown): ChatScrollMode {
  return CHAT_SCROLL_MODES.includes(raw as ChatScrollMode)
    ? (raw as ChatScrollMode)
    : DEFAULT_CHAT_SCROLL_MODE;
}

/** Geometry needed to place an anchored transcript. */
interface AnchorLayoutMetrics {
  /** Visible height of the transcript element. */
  clientHeight: number;
  /**
   * Height the messages alone occupy — i.e. what the content element measures
   * *without* the bottom spacer the anchored mode reserves.
   */
  naturalHeight: number;
  /**
   * The anchor message's top edge, expressed in the transcript's *scroll*
   * coordinates (`scrollTop + rect distance from the content's top edge`).
   */
  anchorTop: number;
  /** Space kept above the viewport top edge, matching the list's own padding. */
  topPadding?: number;
}

interface AnchorLayout {
  /**
   * Room to reserve below the transcript so the anchor can reach the top with
   * the list's padding intact. Shrinks to zero as the reply fills the view.
   */
  spacerHeight: number;
  /** Offset that puts the anchor's top edge at the viewport top. */
  scrollTop: number;
}

/**
 * Where an anchored transcript should sit.
 *
 * A question cannot be scrolled to the top while there is nothing beneath it —
 * the browser clamps to `scrollHeight - clientHeight`, which is precisely why a
 * freshly sent message would otherwise stay glued to the bottom. So the mode
 * reserves exactly the missing room below the transcript (`spacerHeight`),
 * including the top padding the anchor should keep. Once it is applied, the
 * highest reachable offset *is* `scrollTop` — pinning the question at the top
 * and following the end of the reply are the same offset while the reply fits.
 *
 * The spacer is deliberately derived from the *current* height: as the reply
 * grows it drains by the same amount, so the view follows without jitter, and
 * it refills when the transcript shortens, so the browser never clamps the
 * question off the top edge.
 */
export function computeAnchorLayout({
  clientHeight,
  naturalHeight,
  anchorTop,
  topPadding = 0,
}: AnchorLayoutMetrics): AnchorLayout {
  const spaceBelowAnchor = Math.max(0, naturalHeight - anchorTop);
  return {
    spacerHeight: Math.max(0, clientHeight - topPadding - spaceBelowAnchor),
    scrollTop: Math.max(0, anchorTop - topPadding),
  };
}
