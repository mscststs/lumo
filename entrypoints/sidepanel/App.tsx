import { useEffect } from 'react';
import { ThemeInit } from '@/lib/platform/theme';
import { FontSizeInit } from '@/lib/platform/font-size';
import { emitEvent } from '@/lib/platform/event-bus';
import { WindowIdContext, useWindowIdInit } from '@/lib/platform/window-id';
import { usePanelScope, usePanelScopeSync } from '@/lib/hooks/use-panel-scope';
import { scopeKey } from '@/lib/platform/panel-scope';
import { SplitView } from '@/components/chat/SplitView';
import { AppDirection } from '@/components/direction-provider';

/**
 * Sidepanel root — sets up theme and hands the chat UI to SplitView.
 *
 * Quick actions from the right-click menu are consumed by SplitView itself (via
 * `useContextMenuPending`), because choosing which panel handles an action
 * requires reading every panel's live state — knowledge that only SplitView has.
 *
 * The panel is the only context that knows its own liveness, so it announces
 * open/close over the event bus. Consumers (e.g. the options page's drag
 * affordance) otherwise could only infer it from focus events, which are not
 * fired the moment the panel opens.
 *
 * ## Scope
 *
 * The window is resolved first, then the scope (window or the active tab) is
 * derived from it and the `panelScope` setting. Nothing renders until both are
 * known, and the chat tree is keyed by the scope so a scope change remounts the
 * layout instead of swapping conversations under a live panel. The old panels'
 * unmount is what tells the host to keep their turns running: see
 * `useChatStream`'s teardown.
 */
export default function App() {
  const windowId = useWindowIdInit();
  usePanelScopeSync(windowId);
  const scope = usePanelScope();

  useEffect(() => {
    /*
     * "Open" means on screen, not merely alive.
     *
     * A window-owned panel is either shown or gone, so mount and pagehide were a
     * faithful pair. A tab-owned one (see `lib/platform/panel-ownership.ts`) stays
     * loaded while another tab is in front of it, so visibility is what the events
     * have to follow from here.
     *
     * Presence does not read this as truth: it re-probes `runtime.getContexts`,
     * which counts hidden documents on purpose
     * (`lib/platform/side-panel-presence.ts`). These events are the *trigger*, and
     * saying "closed" the moment a panel leaves the screen is what keeps the
     * trigger honest.
     */
    let announced: 'opened' | 'closed' | null = null;
    const announce = (next: 'opened' | 'closed') => {
      if (announced === next) return;
      announced = next;
      emitEvent(next === 'opened' ? 'sidepanel:opened' : 'sidepanel:closed', {});
    };
    const syncVisibility = () =>
      announce(document.visibilityState === 'visible' ? 'opened' : 'closed');

    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    // `pagehide` is the last reliable moment the document is still alive; the
    // `beforeunload` guard makes the pair idempotent.
    const announceClosed = () => announce('closed');
    window.addEventListener('pagehide', announceClosed);
    window.addEventListener('beforeunload', announceClosed);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('pagehide', announceClosed);
      window.removeEventListener('beforeunload', announceClosed);
    };
  }, []);

  return (
    <AppDirection>
    <WindowIdContext.Provider value={windowId}>
      <div className="h-dvh w-full bg-background overflow-hidden">
        <ThemeInit />
        <FontSizeInit />
        {scope && <SplitView key={scopeKey(scope)} />}
      </div>
    </WindowIdContext.Provider>
    </AppDirection>
  );
}
