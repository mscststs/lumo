// @vitest-environment jsdom
/**
 * Toolbar badge: the count, its formatting, and the paint.
 *
 * The count policy is pure so it can be asserted directly; the paint is checked
 * against a fake `chrome.action` because the real one only exists in the worker.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  DEFAULT_RUNNING_BADGE,
  RUNNING_BADGE_MODES,
  countBadgedTurns,
  formatBadgeText,
  normalizeRunningBadge,
} from '@/lib/settings/running-badge';
import { BADGE_BACKGROUND_COLOR, BADGE_TEXT_COLOR, applyBadge, badgeTooltip } from '@/lib/turn-host/badge';

describe('running badge policy', () => {
  it('defaults to showing only background work', () => {
    expect(DEFAULT_RUNNING_BADGE).toBe('background');
    expect(RUNNING_BADGE_MODES).toEqual(['background', 'always', 'never']);
  });

  it('coerces unknown stored values to the default', () => {
    expect(normalizeRunningBadge(undefined)).toBe('background');
    expect(normalizeRunningBadge('sometimes')).toBe('background');
    expect(normalizeRunningBadge('always')).toBe('always');
    expect(normalizeRunningBadge('never')).toBe('never');
  });

  it('counts only turns the user cannot see in the default mode', () => {
    // The caller passes running turns only (that is what the host collects), so
    // the filter here is visibility, not liveness.
    const turns = [
      { conversationId: 'watched', attached: true },
      { conversationId: 'abc', attached: false },
      { conversationId: 'def', attached: false },
    ];
    expect(countBadgedTurns('background', turns)).toBe(2);
    expect(countBadgedTurns('always', turns)).toBe(3);
    expect(countBadgedTurns('never', turns)).toBe(0);
  });

  it('counts conversations, not slots, so a duplicate reference is one unit of work', () => {
    // Two slots can hold the same conversation id for a moment (an orphan and the
    // view that adopted it). The badge answers "how many replies", and a
    // conversation has one — the history list's dots are keyed the same way, which
    // is what keeps the two numbers from drifting apart.
    const turns = [
      { conversationId: 'abc', attached: false },
      { conversationId: 'abc', attached: false },
      { conversationId: 'def', attached: false },
    ];
    expect(countBadgedTurns('background', turns)).toBe(2);
  });

  it('formats a glanceable number', () => {
    expect(formatBadgeText(0)).toBe('');
    expect(formatBadgeText(-2)).toBe('');
    expect(formatBadgeText(Number.NaN)).toBe('');
    expect(formatBadgeText(1)).toBe('1');
    expect(formatBadgeText(9)).toBe('9');
    expect(formatBadgeText(10)).toBe('9+');
    expect(formatBadgeText(3.7)).toBe('3');
  });
});

interface ActionCalls {
  text: string[];
  background: string[];
  textColor: string[];
  titles: string[];
}

function fakeAction() {
  const calls: ActionCalls = { text: [], background: [], textColor: [], titles: [] };
  const action = {
    setBadgeText: vi.fn(({ text }: { text: string }) => void calls.text.push(text)),
    setBadgeBackgroundColor: vi.fn(({ color }: { color: string }) => void calls.background.push(color)),
    setBadgeTextColor: vi.fn(({ color }: { color: string }) => void calls.textColor.push(color)),
    setTitle: vi.fn(({ title }: { title: string }) => void calls.titles.push(title)),
  };
  return { action, calls };
}

describe('toolbar badge paint', () => {
  beforeEach(() => {
    vi.stubGlobal('chrome', {
      i18n: {
        getMessage: (key: string, substitutions?: string[]) =>
          key === 'actionRunningTitle'
            ? `RUNNING:${substitutions?.[0] ?? ''}`
            : key === 'actionTitle'
              ? 'OPEN'
              : '',
      },
    });
  });

  it('paints the count with the extension accent', async () => {
    const { action, calls } = fakeAction();
    applyBadge(3, action);
    await Promise.resolve();

    expect(calls.text).toEqual(['3']);
    expect(calls.background).toEqual([BADGE_BACKGROUND_COLOR]);
    expect(calls.textColor).toEqual([BADGE_TEXT_COLOR]);
    expect(calls.titles).toEqual(['RUNNING:3']);
  });

  it('clears the text and restores the default tooltip at zero', async () => {
    const { action, calls } = fakeAction();
    applyBadge(0, action);
    await Promise.resolve();

    expect(calls.text).toEqual(['']);
    expect(calls.background).toEqual([]);
    expect(calls.textColor).toEqual([]);
    expect(calls.titles).toEqual(['OPEN']);
  });

  it('caps the number at 9+', async () => {
    const { action, calls } = fakeAction();
    applyBadge(42, action);
    await Promise.resolve();
    expect(calls.text).toEqual(['9+']);
    expect(calls.titles).toEqual(['RUNNING:42']);
  });

  it('survives a browser without setBadgeTextColor or without any action API', () => {
    const partial = { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() };
    expect(() => applyBadge(1, partial)).not.toThrow();
    expect(partial.setBadgeText).toHaveBeenCalledWith({ text: '1' });

    expect(() => applyBadge(1, undefined)).not.toThrow();
  });

  it('falls back to a plain tooltip when the locale has no running title', () => {
    vi.stubGlobal('chrome', { i18n: { getMessage: () => '' } });
    expect(badgeTooltip(2)).toBe('Lumo — 2 running');
    expect(badgeTooltip(0)).toBe('');
  });
});
