/**
 * @vitest-environment jsdom
 *
 * The provider dialog's three-step cascade: brand → protocol → address.
 *
 * The risk this pins down is wiring, not logic. The brand row shows the stored
 * brand, or derives one for a config imported or edited before brands were
 * stored; the protocol row exists only when the brand serves several; and the
 * address list below is scoped to that brand's own hosts — that is where plans
 * live. All three are one-line mistakes that no unit test of the pure helpers
 * would catch, because the bug would be calling them with the wrong arguments.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import type { ProviderConfig } from '@/types';

vi.mock('react-i18next', async () => (await import('./helpers/mocks')).i18nMock());

const { ProviderDialog } = await import('@/entrypoints/options/models/ProviderDialog');

afterEach(cleanup);

function provider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'p1',
    name: 'Existing',
    type: 'openai-chat',
    apiKey: 'sk-test',
    models: [],
    ...overrides,
  };
}

function renderDialog(draft: ProviderConfig) {
  render(
    <ProviderDialog
      draft={draft}
      isExisting
      providers={[draft]}
      onSave={async () => {}}
      onClose={() => {}}
    />,
  );
  const byLabel = (key: string) => screen.getByRole('combobox', { name: key });
  return { dialog: screen.getByRole('dialog'), brand: byLabel('options.models.providerVendor') };
}

describe('ProviderDialog brand cascade', () => {
  it('derives the brand from the stored endpoint', () => {
    const { brand } = renderDialog(
      provider({ type: 'anthropic', baseUrl: 'https://api.deepseek.com/anthropic/v1' }),
    );
    // Not a stored field: a config imported or edited by hand still names a brand.
    expect(brand.textContent).toContain('DeepSeek');
  });

  it('refuses to name a brand whose endpoint speaks another protocol', () => {
    // Same URL, Chat Completions selected: the address would 404, so the picker
    // must not claim the provider is DeepSeek.
    const { brand } = renderDialog(
      provider({ baseUrl: 'https://api.deepseek.com/anthropic/v1' }),
    );
    expect(brand.textContent).toContain('options.models.vendors.custom.label');
  });

  it('shows Custom for an endpoint it does not know', () => {
    const { brand } = renderDialog(provider({ baseUrl: 'https://proxy.internal/v1' }));
    expect(brand.textContent).toContain('options.models.vendors.custom.label');
  });

  it('keeps the stored brand even when the address names another one', () => {
    // An edited address must not move the provider: the brand was picked first
    // and is what the protocol and address lists hang off.
    const { brand } = renderDialog(
      provider({ brand: 'deepseek', baseUrl: 'https://proxy.internal/v1' }),
    );
    expect(brand.textContent).toContain('DeepSeek');
  });

  it('offers the protocol field when the brand serves several', () => {
    renderDialog(provider({ brand: 'deepseek', baseUrl: 'https://api.deepseek.com' }));
    expect(
      screen.getByRole('combobox', { name: 'options.models.providerProtocol' }),
    ).toBeTruthy();
  });

  it('shows the automatic session header for vendors that define one', () => {
    for (const [brand, vendor, baseUrl, expected] of [
      ['opencode', 'opencode', 'https://opencode.ai/inference/go/openai/v1', 'x-opencode-session'],
      [
        'commandcode',
        'commandcode',
        'https://api.commandcode.ai/provider/v1',
        'CommandCode-Session-Id',
      ],
    ] as const) {
      renderDialog(provider({ brand, vendor, baseUrl }));
      fireEvent.click(screen.getByRole('button', { name: 'options.models.advanced' }));
      const input = screen.getByLabelText('options.models.sessionHeader') as HTMLInputElement;
      expect(input.value).toBe(expected);
      expect(input.disabled).toBe(true);
      cleanup();
    }
  });

  it('lets a custom provider configure its own session header', () => {
    renderDialog(provider({ brand: 'custom', vendor: 'custom', sessionHeader: 'x-gateway-session' }));
    fireEvent.click(screen.getByRole('button', { name: 'options.models.advanced' }));
    const input = screen.getByLabelText('options.models.sessionHeader') as HTMLInputElement;
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('x-gateway-session');
    fireEvent.change(input, { target: { value: 'x-next-session' } });
    expect(input.value).toBe('x-next-session');
  });

  it('scopes the address list to the brand of the selected provider', () => {
    const go = 'https://opencode.ai/inference/go/openai/v1';
    const { brand } = renderDialog(
      provider({ brand: 'opencode', vendor: 'opencode', baseUrl: go }),
    );
    expect(brand.textContent).toContain('opencode');

    // The brand's two plans, and nothing else: plans are addresses here.
    const address = screen.getByRole('combobox', { name: 'options.models.baseUrl' });
    fireEvent.click(address);
    const rows = screen.getAllByRole('option').map((row) => row.textContent);
    expect(rows).toHaveLength(2);
    expect(rows.join(' ')).toContain('options.models.baseUrlPresets.go.label');
    expect(rows.join(' ')).toContain('options.models.baseUrlPresets.zen.label');
    expect((address as HTMLInputElement).value).toBe(go);
  });
});
