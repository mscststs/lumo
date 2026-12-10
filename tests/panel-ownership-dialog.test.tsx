// @vitest-environment jsdom
/**
 * The confirmation that stands between a panel-ownership change and its effect.
 *
 * Two effects, one question shape (`panelChangeEffect`): leaving tab-owned panels
 * reloads the extension, which closes every extension page and stops a streaming
 * reply; entering them closes the panel that is open right now. The rule worth
 * pinning is that nothing is written while the question is open — cancelling must
 * leave the stored pair and the control exactly as they were.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import {
  DEFAULT_PANEL_NEW_TAB_MODE,
  DEFAULT_PANEL_SCOPE_MODE,
  panelChangeEffect,
  usesTabOwnedPanels,
} from '@/lib/settings/panel-scope-mode';
import { PanelOwnershipDialog } from '@/entrypoints/options/components/PanelOwnershipDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

afterEach(cleanup);

describe('panelChangeEffect', () => {
  it('is silent while the session already matches the pair', () => {
    expect(
      panelChangeEffect(false, {
        panelScope: DEFAULT_PANEL_SCOPE_MODE,
        panelNewTab: DEFAULT_PANEL_NEW_TAB_MODE,
      }),
    ).toBeNull();
    expect(panelChangeEffect(false, { panelScope: 'tab', panelNewTab: 'sync' })).toBeNull();
    expect(
      panelChangeEffect(true, { panelScope: 'tab', panelNewTab: 'isolated' }),
    ).toBeNull();
  });

  it('enters tab-owned panels without a reload, but the open panel closes', () => {
    expect(panelChangeEffect(false, { panelScope: 'tab', panelNewTab: 'isolated' })).toBe(
      'close-panel',
    );
  });

  it('leaves them through the reload Chrome forces', () => {
    expect(panelChangeEffect(true, { panelScope: 'tab', panelNewTab: 'sync' })).toBe('reload');
    expect(panelChangeEffect(true, { panelScope: 'window', panelNewTab: 'isolated' })).toBe(
      'reload',
    );
    expect(panelChangeEffect(true, { panelScope: 'window', panelNewTab: 'sync' })).toBe('reload');
  });

  it('agrees with the predicate the worker applies', () => {
    for (const panelScope of ['window', 'tab'] as const) {
      for (const panelNewTab of ['isolated', 'sync'] as const) {
        const next = { panelScope, panelNewTab };
        // 'reload' is exactly "the session is tab-owned and the pair is not".
        expect(panelChangeEffect(true, next) === 'reload').toBe(!usesTabOwnedPanels(next));
      }
    }
  });
});

describe('PanelOwnershipDialog', () => {
  it('explains the reload when leaving, and marks the answer destructive', () => {
    render(
      <PanelOwnershipDialog open effect="reload" onCancel={() => {}} onConfirm={() => {}} />,
    );

    expect(screen.getByText('options.ui.panelNewTabReloadTitle')).toBeTruthy();
    expect(screen.getByText('options.ui.panelNewTabReloadWarning')).toBeTruthy();
    expect(screen.getByText('common.cancel')).toBeTruthy();
    const confirm = screen.getByText('options.ui.panelNewTabReloadConfirm');
    expect(confirm.className).toContain('bg-destructive');
  });

  it('explains the panel that closes when entering, without the reload warning', () => {
    render(
      <PanelOwnershipDialog open effect="close-panel" onCancel={() => {}} onConfirm={() => {}} />,
    );

    expect(screen.getByText('options.ui.panelNewTabEnterTitle')).toBeTruthy();
    expect(screen.getByText('options.ui.panelNewTabEnterWarning')).toBeTruthy();
    expect(screen.queryByText('options.ui.panelNewTabReloadWarning')).toBeNull();
    const confirm = screen.getByText('options.ui.panelNewTabEnterConfirm');
    expect(confirm.className).not.toContain('bg-destructive');
  });

  it('reports cancel and confirm separately', () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(
      <PanelOwnershipDialog open effect="reload" onCancel={onCancel} onConfirm={onConfirm} />,
    );

    fireEvent.click(screen.getByText('common.cancel'));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('options.ui.panelNewTabReloadConfirm'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('treats Esc (the dialog closing itself) as cancel', () => {
    const onCancel = vi.fn();
    render(
      <PanelOwnershipDialog open effect="close-panel" onCancel={onCancel} onConfirm={() => {}} />,
    );

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalled();
  });
});
