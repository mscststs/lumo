import { Suspense, lazy, useState, useEffect, useCallback } from 'react';
import { ThemeInit } from '@/lib/platform/theme';
import { AppDirection } from '@/components/direction-provider';
import { FontSizeInit } from '@/lib/platform/font-size';
import { OptionsNav, isValidNav, type NavItem } from './OptionsNav';
import { ModelSettings } from './ModelSettings';
import { UISettingsPage } from './UISettings';
import { ExecutionSettingsPage } from './ExecutionSettings';
import { McpSettings } from './McpSettings';
import { OcrSettingsPage } from './OcrSettings';
import { SystemPromptSettingsPage } from './SystemPromptSettings';
import { CommandSettingsPage } from './CommandSettings';
import { MentionSettingsPage } from './MentionSettings';
import { FilesPage } from './files/FilesPage';
import { AboutPage } from './About';
import { DocsPage } from './docs/DocsPage';

/**
 * The debug view is a diagnostic tool, not part of the settings flow: it is the
 * one page big enough to matter and the one nobody opens by default, so it is
 * fetched only when selected instead of parsing with every settings visit.
 */
const ChatDebugPage = lazy(() =>
  import('./ChatDebug').then((module) => ({ default: module.ChatDebugPage })),
);

/**
 * The hash may carry a sub-view: `#files/skills`.
 *
 * Only the first segment selects a page. Sub-views own the rest, so a page can
 * deep-link into its own state without the sidebar having to know about it — and
 * a hash it does not recognise still lands on that page rather than on the
 * default one.
 */
function getNavFromHash(): NavItem {
  const [base] = window.location.hash.replace('#', '').split('/');
  return isValidNav(base) ? base : 'models';
}

function useHashNav() {
  const [activeNav, setActiveNav] = useState<NavItem>(getNavFromHash);

  useEffect(() => {
    const onHashChange = () => {
      setActiveNav(getNavFromHash());
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigate = useCallback((nav: NavItem) => {
    window.location.hash = nav;
    setActiveNav(nav);
  }, []);

  return { activeNav, navigate };
}

export default function App() {
  const { activeNav, navigate } = useHashNav();

  return (
    <AppDirection>
    <div className="flex h-dvh w-full bg-background">
      <ThemeInit />
      <FontSizeInit />
      <OptionsNav activeNav={activeNav} onNavigate={navigate} />

      {/* Main Content */}
      <main
        id="options-main"
        // The inset grows with the navigation, not on its own schedule: below
        // `md` the rail is 56px wide, so the pane keeps the tighter `p-4`; from
        // `md` up the 224px label column is back and the extra `p-6` gutter
        // keeps the settings column from looking pressed against it.
        //
        // `relative` is load-bearing, not decoration: `overflow-auto` only clips
        // absolutely positioned descendants whose containing block is this
        // element. Without a positioned ancestor their containing block is the
        // initial one, so a `sr-only` span inside a row escaped the scroller and
        // extended the *document*: a second scrollbar and a blank strip at the
        // bottom that grew as the window got shorter (`#ui`'s send-key badge).
        className="relative flex-1 overflow-auto scrollbar-lumo p-4 md:p-6 [scrollbar-gutter:stable]"
      >
        {activeNav === 'models' && <ModelSettings />}
        {activeNav === 'ocr' && <OcrSettingsPage />}
        {activeNav === 'systemPrompt' && <SystemPromptSettingsPage />}
        {activeNav === 'commands' && <CommandSettingsPage />}
        {activeNav === 'mentions' && <MentionSettingsPage />}
        {activeNav === 'mcp' && <McpSettings />}
        {activeNav === 'files' && <FilesPage />}
        {activeNav === 'ui' && <UISettingsPage />}
        {activeNav === 'execution' && <ExecutionSettingsPage />}
        {activeNav === 'chatDebug' && (
          <Suspense fallback={null}>
            <ChatDebugPage />
          </Suspense>
        )}
        {activeNav === 'about' && <AboutPage />}
        {activeNav === 'docs' && <DocsPage />}
      </main>
    </div>
    </AppDirection>
  );
}
