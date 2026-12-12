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
 * it belongs beside the split-panel count — and the toolbar badge follows it for
 * the same reason: it reports what the sidebar is still doing.
 */
import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest';
import { render, screen, cleanup, within, waitFor } from '@testing-library/react';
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
  // The theme is the precondition for one row, so the mock has to be steerable
  // rather than hard-coded — otherwise the "hidden" branch is untestable.
  theme: 'system' as string,
  systemDarkTheme: 'midnight' as string,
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
  SYSTEM_DARK_OPTIONS: [{ value: 'midnight', labelKey: 'options.ui.themeMidnight' }],
  useTheme: () => ({
    theme: h.theme,
    setTheme: vi.fn(),
    systemDarkTheme: h.systemDarkTheme,
    setSystemDarkTheme: vi.fn(),
  }),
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
  panelScope: 'window',
  panelNewTab: 'sync',
  runningBadge: 'background',
};

h.state = settings;

afterEach(() => {
  cleanup();
  settings.compaction.enabled = true;
  settings.programmaticTools = true;
  settings.panelScope = 'window';
  settings.panelNewTab = 'sync';
  h.theme = 'system';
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
  // `offscreen` for the shell switch, `runtime.getContexts` for the panel-presence
  // probe and `storage.session` for the applied panel mode — the last two feed the
  // sidebar-state row, which disables both controls until the session is known.
  (globalThis as unknown as { chrome: unknown }).chrome = {
    offscreen: {},
    runtime: { getContexts: async () => [] },
    storage: { session: { get: async () => ({}), set: async () => {} } },
  };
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
    for (const key of EXECUTION_KEYS) await screen.findByText(key);
  });

  it('does not carry the toolbar badge row', async () => {
    render(<ExecutionSettingsPage />);
    await screen.findByText('options.execution.maxSteps');
    expect(screen.queryByText('options.execution.runningBadge')).toBeNull();
  });

  it('offers the shell backend select only while programmatic tools is on', async () => {
    render(<ExecutionSettingsPage />);
    await screen.findByRole('combobox', { name: 'options.execution.shellEngine' });

    cleanup();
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
    await screen.findByText('options.execution.maxStepsNever');
  });

  it('hides the compaction budgets while compaction is off', async () => {
    settings.compaction.enabled = false;

    render(<ExecutionSettingsPage />);
    await screen.findByText('options.execution.compactionEnabled');
    // `waitFor`, not a bare query: the rows leave through the same 150ms
    // collapse every revealed settings row uses, so they are still mounted for
    // one animation after the switch reports off.
    await waitFor(() => {
      expect(screen.queryByText('options.execution.compactionReserve')).toBeNull();
      expect(screen.queryByText('options.execution.compactionKeepRecent')).toBeNull();
    });
  });
});

describe('personalization page', () => {
  it('keeps the sidebar-state controls disabled until the session mode is known', async () => {
    const chromeStub = (globalThis as unknown as {
      chrome: { storage: { session: { get: () => Promise<Record<string, unknown>> } } };
    }).chrome;
    const read = chromeStub.storage.session.get;
    chromeStub.storage.session.get = () => new Promise(() => {});
    try {
      render(<UISettingsPage />);
      const scope = await screen.findByRole('combobox', { name: 'options.ui.panelScope' });
      expect((scope as HTMLButtonElement).disabled).toBe(true);
    } finally {
      chromeStub.storage.session.get = read;
    }
  });

  it('no longer carries execution rows', async () => {
    render(<UISettingsPage />);
    await screen.findByText('options.ui.title');
    // The composer rows it keeps, so a silent render failure cannot pass this.
    screen.getByText('options.ui.sendKey');
    screen.getByText('options.ui.ttftVisibility');
    screen.getByText('options.ui.throughputVisibility');
    // The sidebar's workspace rows: whose panel, then how many.
    screen.getByText('options.ui.panelScope');
    screen.getByText('options.ui.maxSplitPanels');
    // The toolbar badge reports work the closed panel can no longer show.
    screen.getByText('options.ui.runningBadge');
    for (const key of EXECUTION_KEYS) {
      expect(screen.queryByText(key)).toBeNull();
    }
  });

  it('splits the sidebar rows from the composer rows', async () => {
    render(<UISettingsPage />);
    const section = (key: string) => screen.getByText(key).closest('section') as HTMLElement;
    const sidebar = section('options.ui.groupSidebar');
    const chat = section('options.ui.groupChatInput');
    const SIDEBAR = ['options.ui.panelScope', 'options.ui.maxSplitPanels', 'options.ui.runningBadge'];
    const CHAT = [
      'options.ui.chatScrollMode',
      'options.ui.autoCollapseReasoning',
      'options.ui.sendKey',
      'options.ui.busySend',
      'options.ui.pasteThreshold',
    ];
    // Membership, both ways: a row missing from its group, or sitting in the
    // other one, is exactly the bug this guards.
    expect(SIDEBAR.filter((key) => !within(sidebar).queryByText(key))).toEqual([]);
    expect(CHAT.filter((key) => !within(chat).queryByText(key))).toEqual([]);
    expect(within(sidebar).queryByText('options.ui.chatScrollMode')).toBeNull();
    expect(within(chat).queryByText('options.ui.runningBadge')).toBeNull();
    // Reading order, top to bottom: each label's offset in the rendered text.
    const text = document.body.textContent ?? '';
    const offsets = [...SIDEBAR, ...CHAT].map((key) => text.indexOf(key));
    expect(offsets).not.toContain(-1);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
  });

  it('offers the system-dark palette only while the theme follows the system', async () => {
    h.theme = 'midnight';
    render(<UISettingsPage />);
    await screen.findByText('options.ui.theme');
    // An explicit palette already answers "which dark surface" itself, so the
    // row is unmounted rather than left disabled.
    expect(
      screen.queryByRole('combobox', { name: 'options.ui.systemDarkTheme' }),
    ).toBeNull();

    cleanup();
    h.theme = 'system';
    render(<UISettingsPage />);

    await screen.findByRole('combobox', { name: 'options.ui.systemDarkTheme' });
  });

  it('offers the new-tab row only while the panel follows the tab', async () => {
    render(<UISettingsPage />);
    await screen.findByText('options.ui.panelScope');
    // Window scope has no notion of "which tab owns the panel".
    expect(screen.queryByText('options.ui.panelNewTab')).toBeNull();
    expect(
      screen.queryByRole('combobox', { name: 'options.ui.panelNewTab' }),
    ).toBeNull();

    cleanup();
    settings.panelScope = 'tab';
    render(<UISettingsPage />);

    await screen.findByText('options.ui.panelNewTab');
    const row = await screen.findByRole('combobox', { name: 'options.ui.panelNewTab' });
    // Enabled only once the applied session mode is known: guessing would either
    // skip the reload question or ask it about a mode the session is not in.
    expect((row as HTMLButtonElement).disabled).toBe(false);
  });
});
