// @vitest-environment jsdom
/**
 * `closePanelBehavior`: what a running turn does when its panel goes away.
 *
 * The setting is new, so the two cases that matter are the ones a stale config
 * and a hand-edited export produce: a missing value must land on "keep running"
 * (this build's design), and only the exact `'stop'` opts into the old
 * destructive behaviour.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  CLOSE_PANEL_BEHAVIORS,
  DEFAULT_CLOSE_PANEL_BEHAVIOR,
  normalizeClosePanelBehavior,
} from '@/lib/settings/close-panel';
import {
  DEFAULT_RUNNING_BADGE,
  countBadgedTurns,
  normalizeRunningBadge,
} from '@/lib/settings/running-badge';

const { storage } = await import('@/lib/platform/storage');

let storedUiSettings: Record<string, unknown> | undefined;

beforeEach(() => {
  storedUiSettings = undefined;
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) =>
          storedUiSettings === undefined ? {} : { [key]: storedUiSettings },
        set: async (values: Record<string, unknown>) => {
          if ('uiSettings' in values) storedUiSettings = values.uiSettings as Record<string, unknown>;
        },
      },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  });
});

describe('close panel behaviour', () => {
  it('defaults to keeping the turn running', () => {
    expect(DEFAULT_CLOSE_PANEL_BEHAVIOR).toBe('continue');
    expect(CLOSE_PANEL_BEHAVIORS).toEqual(['continue', 'stop']);
  });

  it('coerces anything that is not exactly "stop" to continue', () => {
    expect(normalizeClosePanelBehavior(undefined)).toBe('continue');
    expect(normalizeClosePanelBehavior(null)).toBe('continue');
    expect(normalizeClosePanelBehavior('forever')).toBe('continue');
    expect(normalizeClosePanelBehavior(true)).toBe('continue');
    expect(normalizeClosePanelBehavior('stop')).toBe('stop');
    expect(normalizeClosePanelBehavior('continue')).toBe('continue');
  });

  it('a stored config written before this field existed keeps the turn running', async () => {
    storedUiSettings = { theme: 'dark', fontSize: 14 };
    expect((await storage.getUISettings()).closePanelBehavior).toBe('continue');
  });

  it('round-trips an explicit choice through storage', async () => {
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, closePanelBehavior: 'stop' });
    expect((await storage.getUISettings()).closePanelBehavior).toBe('stop');
  });

  it('a stored config written before the badge setting existed shows background work', async () => {
    storedUiSettings = { theme: 'dark', closePanelBehavior: 'continue' };
    const settings = await storage.getUISettings();
    expect(settings.runningBadge).toBe(DEFAULT_RUNNING_BADGE);
    // And the default genuinely keeps visible turns out of the count.
    expect(
      countBadgedTurns(settings.runningBadge, [
        { isStreaming: true, isCompacting: false, panelVisible: true },
      ]),
    ).toBe(0);
  });

  it('stores an explicit badge mode', async () => {
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, runningBadge: 'always' });
    expect((await storage.getUISettings()).runningBadge).toBe('always');
    expect(normalizeRunningBadge('nonsense')).toBe(DEFAULT_RUNNING_BADGE);
  });
});
