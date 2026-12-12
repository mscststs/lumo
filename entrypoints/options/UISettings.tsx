import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useTheme, THEME_OPTIONS, SYSTEM_DARK_OPTIONS } from '@/lib/platform/theme';
import { DEFAULT_FONT_SIZE, FONT_SIZE_OPTIONS } from '@/lib/platform/font-size';
import { DEFAULT_PASTE_THRESHOLD } from '@/lib/settings/paste-threshold';
import {
  BUSY_SEND_BEHAVIORS,
  DEFAULT_BUSY_SEND,
  normalizeBusySend,
  type BusySendBehavior,
} from '@/lib/settings/busy-send';
import { DEFAULT_MESSAGE_TOOLBAR, normalizeMessageToolbar } from '@/lib/conversation/message-toolbar';
import {
  DEFAULT_PANEL_NEW_TAB_MODE,
  DEFAULT_PANEL_SCOPE_MODE,
  PANEL_NEW_TAB_MODES,
  PANEL_SCOPE_MODES,
  normalizePanelNewTabMode,
  panelChangeEffect,
  usesTabOwnedPanels,
  type PanelChangeEffect,
  type PanelNewTabMode,
  type PanelScopeMode,
} from '@/lib/settings/panel-scope-mode';
import {
  CHAT_SCROLL_MODES,
  DEFAULT_CHAT_SCROLL_MODE,
  normalizeChatScrollMode,
  type ChatScrollMode,
} from '@/lib/settings/chat-scroll';
import {
  DEFAULT_TAB_ATTACH_MODE,
  TAB_ATTACH_MODES,
  normalizeTabAttachMode,
  type TabAttachMode,
} from '@/lib/settings/tab-attach';
import {
  DEFAULT_RUNNING_BADGE,
  RUNNING_BADGE_MODES,
  normalizeRunningBadge,
  type RunningBadgeMode,
} from '@/lib/settings/running-badge';
import { storage } from '@/lib/platform/storage';
import { isTabOwnedInSession } from '@/lib/platform/panel-ownership';
import { useSidePanelPresence } from '@/lib/platform/side-panel-presence';
import { PasteThresholdField } from './components/PasteThresholdField';
import { PanelOwnershipDialog } from '@/components/settings/PanelOwnershipDialog';
import { SendKeyBadge } from './components/SendKeyBadge';
import { LanguagePicker } from '@/components/ui/language-picker';
import { SettingRow } from './components/SettingRow';
import { SettingsReveal } from './components/SettingsReveal';
import { SettingsGroup } from './components/SettingsGroup';
import { SettingsHeader } from './components/SettingsHeader';
import type {
  Theme,
  ResolvedTheme,
  FontSize,
  UISettings,
  MessageToolbarSettings,
  MessageActionVisibility,
  MessageActionToggle,
  MetricVisibility,
} from '@/types';
import { applyLanguage } from '@/i18n';

export function UISettingsPage() {
  const { t } = useTranslation();
  const { theme, setTheme, systemDarkTheme, setSystemDarkTheme } = useTheme();
  const [language, setLanguage] = useState<UISettings['language']>('auto');
  const [fontSize, setFontSize] = useState<FontSize>(DEFAULT_FONT_SIZE);
  const [maxSplitPanels, setMaxSplitPanels] = useState<UISettings['maxSplitPanels']>(1);
  const [runningBadge, setRunningBadge] = useState<RunningBadgeMode>(DEFAULT_RUNNING_BADGE);
  const [panelScope, setPanelScope] = useState<PanelScopeMode>(DEFAULT_PANEL_SCOPE_MODE);
  const [panelNewTab, setPanelNewTab] = useState<PanelNewTabMode>(DEFAULT_PANEL_NEW_TAB_MODE);
  const [attachTabToInput, setAttachTabToInput] = useState<TabAttachMode>(
    DEFAULT_TAB_ATTACH_MODE,
  );
  /**
   * Whether this browser session is already running tab-owned panels; `null`
   * until the session record has been read.
   *
   * Chrome cannot remove a tab's panel entry, so leaving that mode is deferred to
   * a reload (`lib/platform/panel-ownership.ts`). While it is `null` both controls
   * stay disabled instead of guessing: a guess would either skip the reload
   * question or ask it about a mode the session is not in.
   */
  const [sessionTabOwned, setSessionTabOwned] = useState<boolean | null>(null);
  /** Whether a side panel is on screen right now — see "unknown is not closed". */
  const panelOpen = useSidePanelPresence();
  /**
   * A panel-ownership change with a visible effect, waiting for the user's answer.
   * Nothing is written while it is pending, so cancelling is free.
   */
  const [pendingPanelChange, setPendingPanelChange] = useState<{
    next: { panelScope: PanelScopeMode; panelNewTab: PanelNewTabMode };
    effect: Exclude<PanelChangeEffect, null>;
  } | null>(null);
  const [sendKey, setSendKey] = useState<UISettings['sendKey']>('enter');
  const [busySend, setBusySend] = useState<BusySendBehavior>(DEFAULT_BUSY_SEND);
  const [chatScrollMode, setChatScrollMode] = useState<ChatScrollMode>(DEFAULT_CHAT_SCROLL_MODE);
  const [pasteThreshold, setPasteThreshold] = useState(DEFAULT_PASTE_THRESHOLD);
  const [autoCollapseReasoning, setAutoCollapseReasoning] = useState(true);
  const [ttftVisibility, setTtftVisibility] = useState<MetricVisibility>('streaming');
  const [throughputVisibility, setThroughputVisibility] =
    useState<MetricVisibility>('streaming');
  const [messageToolbar, setMessageToolbar] = useState<MessageToolbarSettings>(
    DEFAULT_MESSAGE_TOOLBAR,
  );

  useEffect(() => {
    void isTabOwnedInSession().then(setSessionTabOwned);
    storage.getUISettings().then((settings) => {
      setLanguage(settings.language);
      setFontSize(settings.fontSize ?? DEFAULT_FONT_SIZE);
      setMaxSplitPanels(settings.maxSplitPanels ?? 1);
      setRunningBadge(normalizeRunningBadge(settings.runningBadge));
      setPanelScope(settings.panelScope ?? DEFAULT_PANEL_SCOPE_MODE);
      setPanelNewTab(settings.panelNewTab ?? DEFAULT_PANEL_NEW_TAB_MODE);
      setAttachTabToInput(normalizeTabAttachMode(settings.attachTabToInput));
      setSendKey(settings.sendKey ?? 'enter');
      setBusySend(settings.busySend ?? DEFAULT_BUSY_SEND);
      setChatScrollMode(normalizeChatScrollMode(settings.chatScrollMode));
      setPasteThreshold(settings.pasteThreshold);
      setAutoCollapseReasoning(settings.autoCollapseReasoning);
      setTtftVisibility(settings.ttftVisibility ?? 'streaming');
      setThroughputVisibility(settings.throughputVisibility ?? 'streaming');
      setMessageToolbar(normalizeMessageToolbar(settings.messageToolbar));
    });
  }, []);

  const handleLanguageChange = async (value: UISettings['language']) => {
    setLanguage(value);
    await applyLanguage(value);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, language: value });
  };

  const handleThemeChange = async (val: string) => {
    await setTheme(val as Theme);
  };

  const handleSystemDarkThemeChange = async (val: string) => {
    await setSystemDarkTheme(val as ResolvedTheme);
  };

  const handleFontSizeChange = async (val: string) => {
    const size = Number(val) as FontSize;
    setFontSize(size);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, fontSize: size });
  };

  const handleMaxSplitPanelsChange = async (val: string) => {
    const panels = Number(val) as UISettings['maxSplitPanels'];
    setMaxSplitPanels(panels);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, maxSplitPanels: panels });
  };

  const handleRunningBadgeChange = async (val: string) => {
    const mode = normalizeRunningBadge(val);
    setRunningBadge(mode);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, runningBadge: mode });
  };

  /** Write the ownership pair; the worker applies it and reloads when it must. */
  const commitPanelSettings = async (next: {
    panelScope: PanelScopeMode;
    panelNewTab: PanelNewTabMode;
  }) => {
    setPanelScope(next.panelScope);
    setPanelNewTab(next.panelNewTab);
    // Optimistic, and the only value this page can honestly hold: entering is
    // applied live by the worker, and leaving ends in a reload that re-reads the
    // truth from `storage.session`.
    setSessionTabOwned(usesTabOwnedPanels(next));
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, ...next });
  };

  /**
   * Apply a change, asking first whenever the user would see it happen.
   *
   * Leaving tab-owned panels reloads the extension (and stops a streaming reply);
   * entering closes the panel that is open right now. Entering with nothing open
   * is silent — a confirmation about a panel the user cannot see is noise.
   */
  const requestPanelChange = async (next: {
    panelScope: PanelScopeMode;
    panelNewTab: PanelNewTabMode;
  }) => {
    // The controls are disabled until the session is known; this is the guard that
    // makes that a fact rather than an assumption.
    if (sessionTabOwned === null) return;
    const effect = panelChangeEffect(sessionTabOwned, next);
    if (effect === 'reload' || (effect === 'close-panel' && panelOpen === true)) {
      setPendingPanelChange({ next, effect });
      return;
    }
    await commitPanelSettings(next);
  };

  const handlePanelScopeChange = async (val: string) => {
    await requestPanelChange({
      panelScope: (val === 'tab' ? 'tab' : 'window') as PanelScopeMode,
      panelNewTab,
    });
  };

  const handlePanelNewTabChange = async (val: string) => {
    await requestPanelChange({
      panelScope,
      panelNewTab: normalizePanelNewTabMode(val),
    });
  };

  const handleAttachTabToInputChange = async (val: string) => {
    const mode = normalizeTabAttachMode(val);
    setAttachTabToInput(mode);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, attachTabToInput: mode });
  };

  const handleSendKeyChange = async (val: string) => {
    const key = val as UISettings['sendKey'];
    setSendKey(key);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, sendKey: key });
  };

  const handleBusySendChange = async (val: string) => {
    const behavior = normalizeBusySend(val);
    setBusySend(behavior);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, busySend: behavior });
  };

  const handleChatScrollModeChange = async (val: string) => {
    const mode = normalizeChatScrollMode(val);
    setChatScrollMode(mode);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, chatScrollMode: mode });
  };

  const handlePasteThresholdChange = async (threshold: number) => {
    setPasteThreshold(threshold);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, pasteThreshold: threshold });
  };

  /**
   * Two options, one stored boolean: the select exists to read like every other
   * row, not to widen the model.
   */
  const handleAutoCollapseReasoningChange = async (val: string) => {
    const collapse = val === 'collapse';
    setAutoCollapseReasoning(collapse);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, autoCollapseReasoning: collapse });
  };

  const handleMetricVisibilityChange = async (
    key: 'ttftVisibility' | 'throughputVisibility',
    value: string,
  ) => {
    const visibility = value as MetricVisibility;
    if (key === 'ttftVisibility') setTtftVisibility(visibility);
    else setThroughputVisibility(visibility);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, [key]: visibility });
  };

  const handleToolbarChange = async <K extends keyof MessageToolbarSettings>(
    key: K,
    value: MessageToolbarSettings[K],
  ) => {
    const next = { ...messageToolbar, [key]: value };
    setMessageToolbar(next);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, messageToolbar: next });
  };

  return (
    <div className="max-w-2xl">
      <SettingsHeader
        title={t('options.ui.title')}
        description={t('options.ui.description')}
      />

      <div className="space-y-8">
        {/* Extension-wide: applies everywhere Lumo renders. */}
        <SettingsGroup title={t('options.ui.groupGeneral')}>
          <SettingRow label={t('options.ui.language')}>
            <LanguagePicker value={language} onChange={handleLanguageChange} />
          </SettingRow>

          <SettingRow label={t('options.ui.theme')}>
            <Select value={theme} onValueChange={handleThemeChange}>
              <SelectTrigger className="w-40" aria-label={t('options.ui.theme')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {THEME_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {t(opt.labelKey)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>

          {/*
            Only `system` has a question here: which palette to paint when the
            OS turns dark. An explicit theme answers it itself, so the row is
            unmounted rather than disabled — a greyed-out control would advertise
            a choice that cannot take effect right now.
          */}
          <SettingsReveal show={theme === 'system'}>
            <SettingRow label={t('options.ui.systemDarkTheme')}>
              <Select
                value={systemDarkTheme}
                onValueChange={handleSystemDarkThemeChange}
              >
                <SelectTrigger
                  className="w-40"
                  aria-label={t('options.ui.systemDarkTheme')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SYSTEM_DARK_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {t(opt.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>
          </SettingsReveal>

          <SettingRow label={t('options.ui.fontSize')}>
            <Select value={String(fontSize)} onValueChange={handleFontSizeChange}>
              <SelectTrigger className="w-40" aria-label={t('options.ui.fontSize')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {FONT_SIZE_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={String(opt.value)}>
                    {t(opt.labelKey)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
        </SettingsGroup>

        {/*
          Whose panel it is, how many can sit side by side, and what the toolbar
          still reports once the panel is closed.
        */}
        <SettingsGroup title={t('options.ui.groupSidebar')}>
          <SettingRow
            label={t('options.ui.panelScope')}
            description={t('options.ui.panelScopeDesc')}
          >
            <Select value={panelScope} onValueChange={handlePanelScopeChange}>
              <SelectTrigger
                className="w-40"
                aria-label={t('options.ui.panelScope')}
                disabled={sessionTabOwned === null}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PANEL_SCOPE_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {t(`options.ui.panelScope_${mode}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>

          {/*
            Only while the panel follows the tab: with a window-scoped panel
            "which tab owns it" has no meaning, and the control would be dead
            weight. The stored value survives the switch, so coming back to tab
            scope restores the user's choice.

            Both tab-only rows share one reveal: they are one precondition, and
            two reveals would animate as two separate blocks.
          */}
          <SettingsReveal show={panelScope === 'tab'}>
            <SettingRow
              label={t('options.ui.panelNewTab')}
              description={t('options.ui.panelNewTabDesc')}
            >
              <Select value={panelNewTab} onValueChange={handlePanelNewTabChange}>
                <SelectTrigger
                  className="w-40"
                  aria-label={t('options.ui.panelNewTab')}
                  disabled={sessionTabOwned === null}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PANEL_NEW_TAB_MODES.map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {t(`options.ui.panelNewTab_${mode}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>

            <SettingRow
              label={t('options.ui.attachTabToInput')}
              description={t('options.ui.attachTabToInputDesc')}
            >
              <Select value={attachTabToInput} onValueChange={handleAttachTabToInputChange}>
                <SelectTrigger
                  className="w-40"
                  aria-label={t('options.ui.attachTabToInput')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TAB_ATTACH_MODES.map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {t(`options.ui.attachTabToInput_${mode}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>
          </SettingsReveal>

          <SettingRow
            label={t('options.ui.maxSplitPanels')}
            description={t('options.ui.maxSplitPanelsDesc')}
          >
            <Select value={String(maxSplitPanels)} onValueChange={handleMaxSplitPanelsChange}>
              <SelectTrigger className="w-40" aria-label={t('options.ui.maxSplitPanels')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="1">1</SelectItem>
                <SelectItem value="2">2</SelectItem>
                <SelectItem value="3">3</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>

          {/*
            The toolbar badge is how a closed panel keeps reporting work; it sits
            beside the split-panel count because both answer "what is the sidebar
            doing right now".
          */}
          <SettingRow
            label={t('options.ui.runningBadge')}
            description={t('options.ui.runningBadgeDesc')}
          >
            <Select value={runningBadge} onValueChange={handleRunningBadgeChange}>
              <SelectTrigger
                className="w-40"
                aria-label={t('options.ui.runningBadge')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RUNNING_BADGE_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {t(`options.ui.runningBadge_${mode}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
        </SettingsGroup>

        {/* How the transcript renders and what the composer does. */}
        <SettingsGroup title={t('options.ui.groupChatInput')}>
          <SettingRow
            label={t('options.ui.chatScrollMode')}
            description={t('options.ui.chatScrollModeDesc')}
          >
            <Select value={chatScrollMode} onValueChange={handleChatScrollModeChange}>
              <SelectTrigger className="w-40" aria-label={t('options.ui.chatScrollMode')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CHAT_SCROLL_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {t(`options.ui.chatScrollMode${mode === 'auto' ? 'Auto' : 'Anchor'}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow
            label={t('options.ui.autoCollapseReasoning')}
            description={t('options.ui.autoCollapseReasoningDesc')}
          >
            <Select
              value={autoCollapseReasoning ? 'collapse' : 'expand'}
              onValueChange={handleAutoCollapseReasoningChange}
            >
              <SelectTrigger
                className="w-40"
                aria-label={t('options.ui.autoCollapseReasoning')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="collapse">
                  {t('options.ui.autoCollapseReasoning_collapse')}
                </SelectItem>
                <SelectItem value="expand">
                  {t('options.ui.autoCollapseReasoning_expand')}
                </SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow label={t('options.ui.sendKey')} description={t('options.ui.sendKeyDesc')}>
            <Select value={sendKey} onValueChange={handleSendKeyChange}>
              <SelectTrigger className="w-40" aria-label={t('options.ui.sendKey')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="enter">
                  <SendKeyBadge value="enter" />
                </SelectItem>
                <SelectItem value="meta-enter">
                  <SendKeyBadge value="meta-enter" />
                </SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow
            label={t('options.ui.busySend')}
            description={t('options.ui.busySendDesc')}
          >
            <Select value={busySend} onValueChange={handleBusySendChange}>
              <SelectTrigger className="w-40" aria-label={t('options.ui.busySend')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BUSY_SEND_BEHAVIORS.map((behavior) => (
                  <SelectItem key={behavior} value={behavior}>
                    {t(`options.ui.busySend_${behavior}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow
            label={t('options.ui.pasteThreshold')}
            description={t('options.ui.pasteThresholdDesc')}
          >
            <PasteThresholdField
              value={pasteThreshold}
              onChange={handlePasteThresholdChange}
            />
          </SettingRow>
        </SettingsGroup>

        {/* Message toolbar action visibility. */}
        <SettingsGroup title={t('options.ui.groupMessageToolbar')}>
          <SettingRow label={t('options.ui.toolbarCopy')}>
            <Select
              value={messageToolbar.copy}
              onValueChange={(val) => handleToolbarChange('copy', val as MessageActionVisibility)}
            >
              <SelectTrigger className="w-40" aria-label={t('options.ui.toolbarCopy')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('options.ui.visibilityAll')}</SelectItem>
                <SelectItem value="assistant">{t('options.ui.visibilityAssistant')}</SelectItem>
                <SelectItem value="user">{t('options.ui.visibilityUser')}</SelectItem>
                <SelectItem value="hidden">{t('options.ui.visibilityHidden')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow label={t('options.ui.toolbarRegenerate')}>
            <Select
              value={messageToolbar.regenerate}
              onValueChange={(val) => handleToolbarChange('regenerate', val as MessageActionToggle)}
            >
              <SelectTrigger className="w-40" aria-label={t('options.ui.toolbarRegenerate')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="show">{t('options.ui.visibilityShow')}</SelectItem>
                <SelectItem value="hidden">{t('options.ui.visibilityHidden')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow label={t('options.ui.toolbarDelete')}>
            <Select
              value={messageToolbar.delete}
              onValueChange={(val) => handleToolbarChange('delete', val as MessageActionVisibility)}
            >
              <SelectTrigger className="w-40" aria-label={t('options.ui.toolbarDelete')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('options.ui.visibilityAll')}</SelectItem>
                <SelectItem value="assistant">{t('options.ui.visibilityAssistant')}</SelectItem>
                <SelectItem value="user">{t('options.ui.visibilityUser')}</SelectItem>
                <SelectItem value="hidden">{t('options.ui.visibilityHidden')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow label={t('options.ui.toolbarUsage')}>
            <Select
              value={messageToolbar.usage}
              onValueChange={(val) => handleToolbarChange('usage', val as MessageActionToggle)}
            >
              <SelectTrigger className="w-40" aria-label={t('options.ui.toolbarUsage')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="show">{t('options.ui.visibilityShow')}</SelectItem>
                <SelectItem value="hidden">{t('options.ui.visibilityHidden')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow label={t('options.ui.toolbarTime')}>
            <Select
              value={messageToolbar.time}
              onValueChange={(val) => handleToolbarChange('time', val as MessageActionVisibility)}
            >
              <SelectTrigger className="w-40" aria-label={t('options.ui.toolbarTime')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('options.ui.visibilityAll')}</SelectItem>
                <SelectItem value="assistant">{t('options.ui.visibilityAssistant')}</SelectItem>
                <SelectItem value="user">{t('options.ui.visibilityUser')}</SelectItem>
                <SelectItem value="hidden">{t('options.ui.visibilityHidden')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow label={t('options.ui.ttftVisibility')}>
            <Select
              value={ttftVisibility}
              onValueChange={(val) => handleMetricVisibilityChange('ttftVisibility', val)}
            >
              <SelectTrigger className="w-40" aria-label={t('options.ui.ttftVisibility')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="streaming">{t('options.ui.visibilityStreaming')}</SelectItem>
                <SelectItem value="hidden">{t('options.ui.visibilityHidden')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow label={t('options.ui.throughputVisibility')}>
            <Select
              value={throughputVisibility}
              onValueChange={(val) =>
                handleMetricVisibilityChange('throughputVisibility', val)
              }
            >
              <SelectTrigger
                className="w-40"
                aria-label={t('options.ui.throughputVisibility')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="streaming">{t('options.ui.visibilityStreaming')}</SelectItem>
                <SelectItem value="hidden">{t('options.ui.visibilityHidden')}</SelectItem>
              </SelectContent>
            </Select>
          </SettingRow>
        </SettingsGroup>
      </div>

      <PanelOwnershipDialog
        open={pendingPanelChange !== null}
        effect={pendingPanelChange?.effect ?? 'reload'}
        onCancel={() => setPendingPanelChange(null)}
        onConfirm={() => {
          const pending = pendingPanelChange;
          setPendingPanelChange(null);
          if (pending) void commitPanelSettings(pending.next);
        }}
      />
    </div>
  );
}
