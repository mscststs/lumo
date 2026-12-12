/**
 * Whether a new chat starts with the page it belongs to already attached.
 *
 * Only meaningful with `panelScope: 'tab'`: a window-scoped panel is about the
 * window, not about a page, so there is no "current page" to attach and the
 * setting stays inert (its row is not even rendered — see `UISettings` in the
 * options page).
 *
 * - `'always'` (default) — when a tab-scoped panel shows a **blank, untouched**
 *   chat, the page it follows is put in the composer as the same `page-context`
 *   chip the `@` picker adds. The chip is the page *identity*
 *   (`tabId`/`title`/`url`), which is what makes `page_*` / `browser_*` tools act
 *   on that exact tab instead of on whichever tab happens to be active when the
 *   request lands (see `lib/conversation/page-context.ts`).
 * - `'never'` — the composer starts empty, as it did before this setting
 *   existed.
 *
 * "Untouched" is part of the rule, not a refinement of it: a restored draft owns
 * the composer, and seeding on top of it is how the chip kept reappearing after the
 * user deleted it.
 *
 * The attachment is a snapshot taken when the blank chat appears: navigating
 * afterwards leaves the chip pointing at the old URL, exactly like a `@`
 * mention. `tabId` stays valid, so the tools still reach the right tab.
 *
 * Free of i18next, React and `chrome.*` on purpose — `store/storage-schema.ts`
 * imports it, and that module is on the background worker's startup path.
 */

export type TabAttachMode = 'always' | 'never';

/**
 * Attaching by default: a tab-scoped panel exists to talk about *this* page, and
 * an agent asked "what is on this page" without the identity would guess a
 * `tabId` — the failure this setting prevents. The row is only offered in tab
 * scope, so a window-scoped install never sees the behaviour or the control.
 */
export const DEFAULT_TAB_ATTACH_MODE: TabAttachMode = 'always';

/** Every valid value, in display order, shared by the options dropdown. */
export const TAB_ATTACH_MODES: readonly TabAttachMode[] = ['always', 'never'];

/** Coerces a stored or imported value; anything unknown means the default. */
export function normalizeTabAttachMode(raw: unknown): TabAttachMode {
  return TAB_ATTACH_MODES.includes(raw as TabAttachMode)
    ? (raw as TabAttachMode)
    : DEFAULT_TAB_ATTACH_MODE;
}

/** The state one panel is in when the question "attach the page?" is asked. */
interface AutoAttachInput {
  mode: TabAttachMode;
  /** The tab this panel follows; `null` for a window-scoped panel. */
  tabId: number | null;
  /**
   * A blank chat **after** the conversation pointer has finished restoring.
   *
   * The restore is asynchronous and starts from `null`, so a panel that is
   * about to reopen a conversation looks blank for a moment. Treating that
   * moment as a new chat would attach a chip to the wrong conversation.
   */
  isNewChat: boolean;
  /**
   * The composer is mounted, which happens only once the stored draft has been
   * read (`useComposerDraft`) — before that there is nothing to attach to.
   */
  composerReady: boolean;
  /**
   * A draft was restored into the composer.
   *
   * A non-empty input is the user's own decision, and it may well *encode removing*
   * this very chip on an earlier visit — a draft records text and chips, not the
   * history of what was deleted. Seeding on top of it therefore overrides the
   * user (the chip came back every time the panel reopened), so it does not happen.
   */
  composerHasDraft: boolean;
  /**
   * A right-click action has already been sent into this blank chat.
   *
   * The chat stops being blank the moment the turn writes its conversation, but
   * that write is asynchronous — and so is the `chrome.tabs` read this hook does to
   * build the chip. Both can land after the action has sent and emptied the
   * composer, which put a page chip into the input of the chat it had just
   * summarised. Keying on the blank-chat epoch makes the two mutually exclusive by
   * state instead of by timing (`+` and `/new` start a new epoch, and earn a seed
   * again).
   */
  blankChatConsumed: boolean;
}

/**
 * Whether this panel should seed its composer with the page it follows.
 *
 * One function so the answer cannot be assembled differently in two places: the
 * sidebar asks it, and its unit test drives it directly. The composer precedence
 * is `新对话 < 草稿 < 右键拉起`, and this is the bottom of it: the seed yields to
 * whatever the user already has in the box. (A right-click action needs no rule
 * here — it never writes into the composer, see `quick-action-routing.ts`.)
 */
export function shouldAutoAttachTab(input: AutoAttachInput): boolean {
  return (
    input.mode === 'always' &&
    input.tabId !== null &&
    input.isNewChat &&
    input.composerReady &&
    !input.composerHasDraft &&
    !input.blankChatConsumed
  );
}
