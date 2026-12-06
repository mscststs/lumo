import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { DEFAULT_MAX_STEPS } from '@/lib/settings/max-steps';
import {
  DEFAULT_COMPACTION_SETTINGS,
  KEEP_RECENT_TOKEN_PRESETS,
  MAX_COMPACTION_TOKENS,
  MIN_KEEP_RECENT_TOKENS,
} from '@/lib/ai/compaction';
import {
  DEFAULT_TURN_NOTIFICATION,
  TURN_NOTIFICATION_MODES,
  type TurnNotificationMode,
} from '@/lib/settings/turn-notification';
import {
  CLOSE_PANEL_BEHAVIORS,
  DEFAULT_CLOSE_PANEL_BEHAVIOR,
  type ClosePanelBehavior,
} from '@/lib/settings/close-panel';
import {
  DEFAULT_RUNNING_BADGE,
  RUNNING_BADGE_MODES,
  type RunningBadgeMode,
} from '@/lib/settings/running-badge';
import { storage } from '@/lib/platform/storage';
import { isUnkernelSupported, type ShellEngine } from '@/lib/shell/engine';
import { MaxStepsField } from './components/MaxStepsField';
import { ReserveField } from './components/ReserveField';
import { TokenBudgetField } from './components/TokenBudgetField';
import { SettingRow } from './components/SettingRow';
import { SettingsGroup } from './components/SettingsGroup';
import { SettingsHeader } from './components/SettingsHeader';
import type { CompactionSettings } from '@/types';

/**
 * How a reply runs once it is sent: the tool-loop budget, when the user is told
 * it finished, and how the context window is kept from filling up.
 *
 * These used to sit inside Personalization, which is about how Lumo *looks* and
 * how the composer behaves — none of them change the interface, they change what
 * the agent is allowed to do. Storage is unchanged: all of it still lives in
 * `UISettings`, so nothing has to be migrated.
 */
export function ExecutionSettingsPage() {
  const { t } = useTranslation();
  const [maxSteps, setMaxSteps] = useState(DEFAULT_MAX_STEPS);
  const [turnNotification, setTurnNotification] = useState<TurnNotificationMode>(
    DEFAULT_TURN_NOTIFICATION,
  );
  const [closePanelBehavior, setClosePanelBehavior] = useState<ClosePanelBehavior>(
    DEFAULT_CLOSE_PANEL_BEHAVIOR,
  );
  const [runningBadge, setRunningBadge] = useState<RunningBadgeMode>(DEFAULT_RUNNING_BADGE);
  const [compaction, setCompaction] = useState<CompactionSettings>(DEFAULT_COMPACTION_SETTINGS);
  const [programmaticTools, setProgrammaticTools] = useState(false);
  const [shellEngine, setShellEngine] = useState<ShellEngine>('just-bash');
  const [unkernelAvailable] = useState(() => isUnkernelSupported());

  useEffect(() => {
    storage.getUISettings().then((settings) => {
      setMaxSteps(settings.maxSteps);
      setTurnNotification(settings.turnNotification ?? DEFAULT_TURN_NOTIFICATION);
      setClosePanelBehavior(settings.closePanelBehavior ?? DEFAULT_CLOSE_PANEL_BEHAVIOR);
      setRunningBadge(settings.runningBadge ?? DEFAULT_RUNNING_BADGE);
      setCompaction(settings.compaction ?? DEFAULT_COMPACTION_SETTINGS);
      setProgrammaticTools(settings.programmaticTools === true);
      setShellEngine(settings.shellEngine);
    });
  }, []);

  const handleMaxStepsChange = async (steps: number) => {
    setMaxSteps(steps);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, maxSteps: steps });
  };

  const handleTurnNotificationChange = async (val: string) => {
    const mode = val as TurnNotificationMode;
    setTurnNotification(mode);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, turnNotification: mode });
  };

  const handleClosePanelBehaviorChange = async (val: string) => {
    const behavior: ClosePanelBehavior = val === 'stop' ? 'stop' : 'continue';
    setClosePanelBehavior(behavior);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, closePanelBehavior: behavior });
  };

  const handleRunningBadgeChange = async (val: string) => {
    const mode = RUNNING_BADGE_MODES.includes(val as RunningBadgeMode)
      ? (val as RunningBadgeMode)
      : DEFAULT_RUNNING_BADGE;
    setRunningBadge(mode);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, runningBadge: mode });
  };

  const handleProgrammaticToolsChange = async (checked: boolean) => {
    setProgrammaticTools(checked);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, programmaticTools: checked });
  };

  const handleShellEngineChange = async (value: string) => {
    const engine: ShellEngine = value === 'unkernel' ? 'unkernel' : 'just-bash';
    setShellEngine(engine);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, shellEngine: engine });
  };

  const updateCompaction = async (patch: Partial<CompactionSettings>) => {
    const next = { ...compaction, ...patch };
    setCompaction(next);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, compaction: next });
  };

  return (
    <div className="max-w-2xl">
      <SettingsHeader
        title={t('options.execution.title')}
        description={t('options.execution.description')}
      />

      <div className="space-y-8">
        {/* What one reply is allowed to do, and how the user hears about it. */}
        <SettingsGroup title={t('options.execution.groupRun')}>
          <SettingRow
            label={t('options.execution.maxSteps')}
            description={t('options.execution.maxStepsDesc')}
          >
            <MaxStepsField value={maxSteps} onChange={handleMaxStepsChange} />
          </SettingRow>

          <SettingRow
            label={t('options.execution.turnNotification')}
            description={t('options.execution.turnNotificationDesc')}
          >
            <Select value={turnNotification} onValueChange={handleTurnNotificationChange}>
              <SelectTrigger
                className="w-40"
                aria-label={t('options.execution.turnNotification')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TURN_NOTIFICATION_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {t(`options.execution.turnNotification_${mode}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow
            label={t('options.execution.closePanel')}
            description={t('options.execution.closePanelDesc')}
          >
            <Select value={closePanelBehavior} onValueChange={handleClosePanelBehaviorChange}>
              <SelectTrigger
                className="w-40"
                aria-label={t('options.execution.closePanel')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CLOSE_PANEL_BEHAVIORS.map((behavior) => (
                  <SelectItem key={behavior} value={behavior}>
                    {t(`options.execution.closePanel_${behavior}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>

          <SettingRow
            label={t('options.execution.runningBadge')}
            description={t('options.execution.runningBadgeDesc')}
          >
            <Select value={runningBadge} onValueChange={handleRunningBadgeChange}>
              <SelectTrigger
                className="w-40"
                aria-label={t('options.execution.runningBadge')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RUNNING_BADGE_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {t(`options.execution.runningBadge_${mode}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
        </SettingsGroup>

        {/* Context compaction: keeps long chats inside the model window. */}
        <SettingsGroup title={t('options.execution.groupCompaction')}>
          <SettingRow
            label={t('options.execution.compactionEnabled')}
            description={t('options.execution.compactionEnabledDesc')}
          >
            <Switch
              checked={compaction.enabled}
              onCheckedChange={(checked) => void updateCompaction({ enabled: checked })}
              aria-label={t('options.execution.compactionEnabled')}
            />
          </SettingRow>

          {/* Budgets only matter while compaction is on — hide them otherwise. */}
          {compaction.enabled && (
            <>
              <SettingRow
                label={t('options.execution.compactionReserve')}
                description={t('options.execution.compactionReserveDesc')}
              >
                <ReserveField
                  value={compaction.reserve}
                  onChange={(value) => void updateCompaction({ reserve: value })}
                />
              </SettingRow>

              <SettingRow label={t('options.execution.compactionKeepRecent')}>
                <TokenBudgetField
                  value={compaction.keepRecentTokens}
                  onChange={(value) => void updateCompaction({ keepRecentTokens: value })}
                  presets={KEEP_RECENT_TOKEN_PRESETS}
                  min={MIN_KEEP_RECENT_TOKENS}
                  max={MAX_COMPACTION_TOKENS}
                  ariaLabel={t('options.execution.compactionKeepRecent')}
                  placeholder="20000"
                />
              </SettingRow>
            </>
          )}
        </SettingsGroup>

        {/* Experimental shell mode. */}
        <SettingsGroup title={t('options.execution.groupExperimental')}>
          <SettingRow
            label={t('options.execution.programmaticTools')}
            doc="programmatic-tools"
          >
            <Switch
              checked={programmaticTools}
              onCheckedChange={(checked) => void handleProgrammaticToolsChange(checked)}
              aria-label={t('options.execution.programmaticTools')}
            />
          </SettingRow>
          {/* The engine only exists while programmatic tools owns the `sh`
              tool, and only where the host can run the VM (offscreen + JSPI).
              Hiding the row is honest: a disabled control would advertise a
              capability this browser — or this mode — does not have. */}
          {unkernelAvailable && programmaticTools && (
            <SettingRow
              label={t('options.execution.shellEngine')}
              description={t('options.execution.shellEngineDesc')}
            >
              <Select
                value={shellEngine}
                onValueChange={(value) => void handleShellEngineChange(value)}
              >
                <SelectTrigger
                  className="w-40"
                  aria-label={t('options.execution.shellEngine')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="just-bash">just-bash</SelectItem>
                  <SelectItem value="unkernel">unkernel</SelectItem>
                </SelectContent>
              </Select>
            </SettingRow>
          )}
        </SettingsGroup>
      </div>
    </div>
  );
}
