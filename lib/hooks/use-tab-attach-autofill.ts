/**
 * Seeds a blank chat with the page its tab-scoped panel follows.
 *
 * The rule — *when* to attach — is `shouldAutoAttachTab` in
 * `lib/settings/tab-attach.ts`; this hook is the machinery around it: reading
 * the setting live, resolving the tab's title/URL, and making sure one blank
 * chat is seeded exactly once.
 *
 * ## Why the seeding is one-shot per blank chat
 *
 * The chip is the user's to remove, and removing it must not be undone by the
 * next render. A "blank chat epoch" (bumped by `+` / `/new`) is therefore
 * claimed *before* the asynchronous tab read: a cancelled or failed read burns
 * that epoch instead of arming a retry, so the composer can never end up in a
 * fight with the panel over a chip the user deleted.
 *
 * ## Why the attachment can safely be additive
 *
 * Nothing here touches text, images or other chips, and the composer itself
 * collapses page contexts for one tab (`mergePageContextAttachment`). So a
 * restored draft that already carries the chip, or a second seed after `+`, both
 * converge on one chip per tab rather than stacking duplicates.
 *
 * Additive is not the same as unconditional, though: the seed only happens on a
 * composer that is **still untouched** (`shouldAutoAttachTab`). A restored draft
 * owns the composer, and a seed on top of it is what made the chip come back after
 * the user deleted it.
 *
 * A right-click action owns the outcome: it carries this page's identity itself,
 * so once it has sent, the chat is no longer blank and must not receive the chip at
 * all — not even from a seed whose `chrome.tabs` read was already in flight when
 * the action ran. That is what `blankChatConsumed` says; `+` and `/new` start a new
 * blank chat, and earn a seed again.
 *
 * Known boundary, shared with `@` mentions: the chip is a snapshot. Navigating
 * the tab afterwards leaves the old `title`/`url` on it; `tabId` still points at
 * the right tab, so `page_*` / `browser_*` calls keep working.
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { v4 as uuidv4 } from 'uuid';
import { buildPageContextAttachment } from '@/lib/conversation/page-context';
import type { PanelScope } from '@/lib/platform/panel-scope';
import { readTabPageContext } from '@/lib/platform/tab-identity';
import { storage } from '@/lib/platform/storage';
import { useStorageWatch } from '@/lib/platform/use-storage-watch';
import {
  DEFAULT_TAB_ATTACH_MODE,
  normalizeTabAttachMode,
  shouldAutoAttachTab,
  type TabAttachMode,
} from '@/lib/settings/tab-attach';
import type { TextAttachment, UISettings } from '@/types';

interface UseTabAttachAutofillOptions {
  /** The published scope; `null` until the panel root has resolved it. */
  scope: PanelScope | null;
  /** A blank chat, **after** the conversation pointer has finished restoring. */
  isNewChat: boolean;
  /** The composer is mounted (the stored draft has been read). */
  composerReady: boolean;
  /**
   * Which blank chat this is. `+` and `/new` bump it, so each new chat is its own
   * seed — while a seed the user removed stays removed for the current one.
   */
  newChatEpoch: number;
  /**
   * Hands the chip to the composer; must be cheap and safe to call twice.
   *
   * The composer records it as *system-seeded*, so quick-action routing does not
   * mistake it for something the user would lose.
   */
  attach: (attachment: TextAttachment) => void;
  /** The composer already holds a restored draft. */
  composerHasDraft: boolean;
  /** A right-click action has already been sent into this blank chat. */
  blankChatConsumed: boolean;
}

export function useTabAttachAutofill(options: UseTabAttachAutofillOptions): void {
  const {
    scope,
    isNewChat,
    composerReady,
    newChatEpoch,
    attach,
    composerHasDraft,
    blankChatConsumed,
  } = options;
  const { t } = useTranslation();

  /**
   * `null` until the settings blob has been read.
   *
   * Unknown is not the default: seeding on the shipped `'always'` before the
   * stored value arrives would attach a chip for an install that turned the
   * feature off — and the read is what the whole effect is gated on.
   */
  const [mode, setMode] = useState<TabAttachMode | null>(null);

  useEffect(() => {
    let cancelled = false;
    void storage
      .getUISettings()
      .then((stored) => {
        if (!cancelled) setMode(normalizeTabAttachMode(stored.attachTabToInput));
      })
      .catch((error) => {
        // An unreadable settings blob falls back to the shipped default, which is
        // the only answer available — not a silent "assume the user disabled it".
        console.error('[Lumo] Failed to load the tab-attach setting:', error);
        if (!cancelled) setMode(DEFAULT_TAB_ATTACH_MODE);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useStorageWatch<UISettings>('uiSettings', (next) => {
    if (next) setMode(normalizeTabAttachMode(next.attachTabToInput));
  });

  /**
   * The callback in a ref so the effect below does not re-run on every keystroke:
   * the composer rebuilds its handle whenever its content changes, and a
   * dependency on that identity would restart the seed each time.
   */
  const attachRef = useRef(attach);
  attachRef.current = attach;

  /** The blank chat already seeded. `null` until the first seed is attempted. */
  const seededEpochRef = useRef<number | null>(null);

  const tabId = scope?.tabId ?? null;

  useEffect(() => {
    if (mode === null) return;
    if (
      !shouldAutoAttachTab({
        mode,
        tabId,
        isNewChat,
        composerReady,
        composerHasDraft,
        blankChatConsumed,
      })
    ) {
      return;
    }
    if (tabId === null) return;
    if (seededEpochRef.current === newChatEpoch) return;
    // Claimed before the read: a tab that vanished must not re-arm the same
    // blank chat, because the next render would attach behind the user's back.
    seededEpochRef.current = newChatEpoch;

    let cancelled = false;
    void readTabPageContext(tabId).then((context) => {
      if (cancelled || !context) return;
      attachRef.current(
        buildPageContextAttachment(uuidv4(), context, t('mentions.label.tab')),
      );
    });

    return () => {
      cancelled = true;
    };
  }, [
    mode,
    tabId,
    isNewChat,
    composerReady,
    newChatEpoch,
    composerHasDraft,
    blankChatConsumed,
    t,
  ]);
}
