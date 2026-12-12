/**
 * Panel routing for quick actions.
 *
 * When a quick action arrives from the right-click menu we must pick which chat
 * panel handles it, and whether it runs now or contributes to the composer.
 *
 * ## The precedence
 *
 * The rule is fixed by the click, in this order:
 *
 * 1. **The panel is executing** (`isBusy`: streaming or compacting) — or the
 *    action carries no prompt at all — then the click is written into the input
 *    box, where the user can see it and press send when the panel is free.
 * 2. **The panel is idle** — including a panel that is not open yet, which is the
 *    cold-open path — then it runs immediately. A click is a direct instruction
 *    about *this* page given a second ago, so it outranks both the blank chat and
 *    whatever draft the input happens to hold (`新对话 < 草稿 < 右键拉起`).
 *
 * "Runs" means exactly that: the prompt, the page identity and the selected text
 * travel to the turn as one message and **the composer is emptied**. Leaving text
 * or chips behind would attach them to the user's next message as if they were
 * still pending, and the page chip in particular would be a second copy of the
 * identity the action already carried.
 *
 * So the only panel state that stops an immediate send is `isBusy`. Input content
 * never does — that is what made "Summarize this page" degrade into text typed
 * into the box.
 *
 * Within that, prefer the panel that can answer now: rightmost first, since the
 * rightmost panel is the primary one the user's eye is on. A draft is used only
 * to choose where a *prefill* lands (chips are additive there, so an empty input
 * is the more polite target).
 *
 * "Rightmost first" is ascending **logical index**, not ascending slot. The two
 * used to be the same thing, but panels can be reordered, so a panel's slot says
 * where its data lives while its logical index says where it sits (see
 * `panel-order.ts`). Routing is about what the user is looking at, so it must
 * follow position — otherwise dragging a panel would silently change which one
 * the context menu talks to.
 */

export interface PanelRoutingState {
  /** Storage slot — the panel's identity, and what the caller routes back to. */
  slot: number;
  /**
   * Position from the right: 0 is the primary (rightmost) panel.
   *
   * Derived from the panel order rather than from `slot`, so a reordered layout
   * routes to the panel the user actually sees on the right.
   */
  logicalIndex: number;
  /**
   * The panel is *executing* — streaming a reply or compacting.
   *
   * The one state that turns a right-click action into a prefill. It is the
   * panel's own notion of "busy", not just "has an open stream": a compaction is
   * equally not a moment to start another turn.
   */
  isBusy: boolean;
  /**
   * The panel's input holds something the user put there — typed text, images,
   * or chips the user added themselves.
   *
   * Deliberately not "holds anything at all": the page chip a tab-scoped panel
   * seeds itself with is the panel's identity, not a draft. It decides where a
   * *prefill* lands; it must never decide whether a prompt-carrying action runs
   * (counting it did, and every menu click degraded into typing).
   */
  hasUserContent: boolean;
}

/**
 * `send` — run it as its own turn now, and empty the composer.
 * `prefill` — write it into the composer instead (the panel is executing, or the
 * action carries no question to ask).
 */
export type QuickActionDelivery = 'send' | 'prefill';

interface QuickActionRoute {
  /**
   * The chosen panel's slot, or `undefined` when there were no panels to choose
   * from. The caller decides the fallback, since only it knows which panels have
   * actually mounted.
   */
  slot: number | undefined;
  delivery: QuickActionDelivery;
}

/**
 * Chooses the panel and delivery mode for a quick action.
 *
 * @param panels One entry per *visible* panel, in any order.
 * @param canAutoSend Whether the action carries a prompt that may be sent
 *   without user confirmation.
 */
export function routeQuickAction(
  panels: readonly PanelRoutingState[],
  canAutoSend: boolean,
): QuickActionRoute {
  // Rightmost first: the rightmost panel is the primary one, so ascending
  // logical index is the preference order in every tier below. Ties break on
  // slot to keep the outcome deterministic.
  const ordered = [...panels].sort(
    (a, b) => a.logicalIndex - b.logicalIndex || a.slot - b.slot,
  );

  if (canAutoSend) {
    // A prompt-carrying action runs as soon as *some* panel is idle. Its input may
    // hold anything at all — a draft does not delay the click, it goes with the
    // emptied composer once the action is sent.
    const idle = ordered.find((panel) => !panel.isBusy);
    if (idle) return { slot: idle.slot, delivery: 'send' };
  }

  // Either the action has nothing to send, or every panel is executing: the click
  // goes into an input. Prefer one with no user content, because the prompt and
  // its chips then read as the only thing there.
  const emptyInput = ordered.find((panel) => !panel.hasUserContent);
  if (emptyInput) {
    return { slot: emptyInput.slot, delivery: 'prefill' };
  }

  return { slot: ordered[0]?.slot, delivery: 'prefill' };
}
