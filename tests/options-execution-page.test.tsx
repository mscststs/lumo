/**
 * @vitest-environment jsdom
 *
 * Cover for the Personalization / Execution split.
 *
 * The execution-side settings (tool step limit, end-of-turn notification,
 * context compaction, the experimental switch) used to live on the
 * Personalization page even though none of them change how Lumo looks. Moving
 * them is a pure re-parenting, so the thing worth guarding is exactly that: each
 * row renders on the page that owns it, and no longer on the page it left.
 *
 * The same rule settles where the panel *scope* goes: it describes the sidebar's
 * workspace (which tab a panel is about), not what the agent is allowed to do, so
 * it belongs beside the split-panel count.
 */
import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { DEFAULT_COMPACTION_SETTINGS } from '@/lib/ai/compaction';
import { DEFAULT_MAX_STEPS } from '@/lib/settings/max-steps';
import { DEFAULT_TURN_NOTIFICATION } from '@/lib/settings/turn-notification';
import { ExecutionSettingsPage } from '@/entrypoints/options/ExecutionSettings';
import { UISettingsPage } from '@/entrypoints/options/UISettings';
import { captureJspi, restoreJspi, setJspi } from './helpers/jspi';

// `vi.mock` factories are hoisted above the imports, so the shared fixtures have
// to be created through `vi.hoisted` and read lazily by the factory.
const h = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  setUISettings: vi.fn(async () => {}),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // Echo the key so assertions can target it without duplicating copy.
    t: (key: string, vars?: Record<string, unknown>) =>
      vars && 'steps' in vars ? `${key}:${vars.steps}` : key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getUISettings: async () => h.state,
    setUISettings: h.setUISettings,
  },
}));

// Personalization's chrome: theme state and language switching both reach for
// browser-side singletons that have no meaning under jsdom.
vi.mock('@/lib/platform/theme', () => ({
  THEME_OPTIONS: [{ value: 'system', labelKey: 'options.ui.themeSystem' }],
  useTheme: () => ({ theme: 'system', setTheme: vi.fn() }),
}));

vi.mock('@/i18n', () => ({ applyLanguage: vi.fn(async () => {}) }));

/** One stored `UISettings` record, the shape both pages read and write. */
const settings = {
  language: 'auto',
  theme: 'system',
  fontSize: 14,
  maxSplitPanels: 1,
  sendKey: 'enter',
  busySend: 'steer',
  pasteThreshold: 2000,
  maxSteps: DEFAULT_MAX_STEPS,
  autoCollapseReasoning: true,
  ttftVisibility: 'streaming',
  throughputVisibility: 'streaming',
  messageToolbar: { copy: 'all', regenerate: 'show', delete: 'all', usage: 'show', time: 'all' },
  compaction: { ...DEFAULT_COMPACTION_SETTINGS, enabled: true },
  turnNotification: DEFAULT_TURN_NOTIFICATION,
  programmaticTools: true,
  shellEngine: 'just-bash',
};

h.state = settings;

afterEach(() => {
  cleanup();
  settings.compaction.enabled = true;
  settings.programmaticTools = true;
});

const EXECUTION_KEYS = [
  'options.execution.maxSteps',
  'options.execution.turnNotification',
  'options.execution.compactionEnabled',
  'options.execution.compactionReserve',
  'options.execution.compactionKeepRecent',
  'options.execution.programmaticTools',
  'options.execution.shellEngine',
];

// The Linux switch only exists where the host can run the VM. jsdom has neither
// an offscreen API nor JSPI, so the test declares both; the capability probe
// itself is covered separately. `captureJspi()` first, so `restoreJspi()` puts
// back whatever this Node really has (22: none, 24: JSPI) instead of deleting it.
beforeAll(() => {
  captureJspi();
  setJspi(true);
  (globalThis as unknown as { chrome: unknown }).chrome = { offscreen: {} };
});

afterAll(() => {
  delete (globalThis as { chrome?: unknown }).chrome;
  restoreJspi();
});

describe('execution settings page', () => {
  it('does not carry the panel scope row', async () => {
    render(<ExecutionSettingsPage />);
    await screen.findByText('options.execution.maxSteps');
    expect(screen.queryByText('options.execution.panelScope')).toBeNull();
  });

  it('renders every execution row', async () => {
    render(<ExecutionSettingsPage />);
    for (const key of EXECUTION_KEYS) {
      expect(await screen.findByText(key)).toBeTruthy();
    }
  });

  it('offers the shell backend as a select while programmatic tools is on', async () => {
    render(<ExecutionSettingsPage />);
    expect(
      await screen.findByRole('combobox', { name: 'options.execution.shellEngine' }),
    ).toBeTruthy();
  });

  it('hides the shell backend select while programmatic tools is off', async () => {
    settings.programmaticTools = false;
    render(<ExecutionSettingsPage />);
    await screen.findByText('options.execution.programmaticTools');
    expect(screen.queryByRole('combobox', { name: 'options.execution.shellEngine' })).toBeNull();
  });

  it('links the experimental switch to the manual', async () => {
    render(<ExecutionSettingsPage />);
    const link = await screen.findByRole('link', { name: 'Programmatic tools' });
    expect(link.getAttribute('href')).toBe('#docs/programmatic-tools');
  });

  it('reads the tool step limit through the shared preset list', async () => {
    render(<ExecutionSettingsPage />);
    // `maxSteps` defaults to 0, which the field renders as "never pause".
    expect(await screen.findByText('options.execution.maxStepsNever')).toBeTruthy();
  });

  it('hides the compaction budgets while compaction is off', async () => {
    settings.compaction.enabled = false;

    render(<ExecutionSettingsPage />);
    await screen.findByText('options.execution.compactionEnabled');
    expect(screen.queryByText('options.execution.compactionReserve')).toBeNull();
    expect(screen.queryByText('options.execution.compactionKeepRecent')).toBeNull();
  });
});

describe('personalization page', () => {
  it('no longer carries execution rows', async () => {
    render(<UISettingsPage />);
    await screen.findByText('options.ui.title');
    // The composer rows it keeps, so a silent render failure cannot pass this.
    expect(screen.getByText('options.ui.sendKey')).toBeTruthy();
    expect(screen.getByText('options.ui.ttftVisibility')).toBeTruthy();
    expect(screen.getByText('options.ui.throughputVisibility')).toBeTruthy();
    // The sidebar's workspace rows: whose panel, then how many.
    expect(screen.getByText('options.ui.panelScope')).toBeTruthy();
    expect(screen.getByText('options.ui.maxSplitPanels')).toBeTruthy();
    for (const key of EXECUTION_KEYS) {
      expect(screen.queryByText(key)).toBeNull();
    }
  });
});
