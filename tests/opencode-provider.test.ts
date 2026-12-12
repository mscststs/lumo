import { describe, it, expect } from 'vitest';
import { createProvider } from '@/lib/ai/provider-runtime';
import {
  isOpenCodeVendor,
  normalizeProvider,
  normalizeProviderVendor,
  providerBaseUrlCatalog,
  providerBaseUrlOptions,
  providerBaseUrlPlaceholder,
  providerBrandIdOf,
  resolveBaseUrl,
  resolveModelsUrl,
  resolveProviderSessionId,
} from '@/lib/ai/provider-type';
import {
  OPENCODE_CLIENT,
  deriveOpenCodeSession,
  openCodeBaseUrl,
  openCodeCatalogOf,
  openCodeModelsUrl,
} from '@/lib/ai/opencode';
import { switchProviderBrand, switchProviderProtocol } from '@/lib/ai/provider-form';
import type { ModelConfig, ProviderConfig } from '@/types';

/**
 * OpenCode is the one vendor whose endpoints do not follow `${baseUrl}/…`.
 *
 * Two failures are worth pinning down, because both are silent:
 * 1. the model-shot endpoint is a *sibling* of the protocol path, so a
 *    `${baseUrl}/models` fetch 404s instead of listing anything;
 * 2. the per-conversation routing headers are absent, so requests are
 *    attributed to nobody — which only surfaces as a wrong upstream answer.
 *
 * The header assertions read the SDK model's internal `config`. That is
 * white-box, but so is the existing reasoning-effort suite: the alternative is
 * issuing a real request, and the wire shape is exactly what is being checked.
 */

function provider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'p1',
    name: 'My Provider',
    type: 'openai-chat',
    apiKey: 'sk-test',
    models: [],
    ...overrides,
  };
}

function model(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { id: 'm1', modelId: 'gpt-4o', displayName: 'GPT-4o', isVision: false, ...overrides };
}

/** Request headers the SDK model will actually send, per its own config. */
function requestHeaders(resolved: Awaited<ReturnType<typeof createProvider>>): Record<string, string> {
  const config = (resolved.model as unknown as { config?: { headers?: unknown } }).config;
  const headers = config?.headers;
  if (typeof headers === 'function') return headers() as Record<string, string>;
  return (headers as Record<string, string>) ?? {};
}

/** URL the OpenAI Responses model resolves to. */
function responsesUrl(resolved: Awaited<ReturnType<typeof createProvider>>): string {
  const config = (resolved.model as unknown as { config?: { url?: unknown } }).config;
  return String(config?.url);
}

describe('normalizeProviderVendor', () => {
  it('preserves an absent vendor rather than materialising "custom"', () => {
    // Same rule as `reasoningEffort`: absence already *means* custom, and
    // writing it back would rewrite every stored provider on a plain read.
    expect(normalizeProviderVendor(undefined)).toBeUndefined();
  });

  it.each([
    ['custom', 'custom'],
    ['opencode', 'opencode'],
  ] as const)('keeps the known vendor %s', (input, expected) => {
    expect(normalizeProviderVendor(input)).toBe(expected);
  });

  it('degrades an unknown vendor to custom', () => {
    // A value from a build that knows a vendor this one doesn't must not be
    // forwarded as if it were understood.
    expect(normalizeProviderVendor('mystery-vendor')).toBe('custom');
  });

  it('leaves a provider without a brand identity-stable', () => {
    // The brand is derived when the form or a card needs it, so a plain read
    // does not rewrite untouched configs or hand React a new row identity.
    const stored = provider({ baseUrl: 'https://api.deepseek.com' });
    expect(normalizeProvider(stored)).toBe(stored);
    expect(providerBrandIdOf(stored)).toBe('deepseek');
  });

  it('adds the vendor a stale value does not name', () => {
    const normalized = normalizeProvider(provider({ vendor: 'mystery-vendor' as never }));
    expect(normalized.vendor).toBe('custom');
  });
});

describe('resolveBaseUrl', () => {
  it.each([
    ['openai-chat', 'https://opencode.ai/inference/openai/v1'],
    ['openai-responses', 'https://opencode.ai/inference/openai/v1'],
    ['anthropic', 'https://opencode.ai/inference/anthropic/v1'],
    ['google', 'https://opencode.ai/inference/google/v1beta'],
  ] as const)('derives the OpenCode %s endpoint', (type, expected) => {
    // The pay-as-you-go catalogue is the fallback: it is where every provider
    // stored before the subscription one existed already sends its requests.
    expect(resolveBaseUrl(provider({ vendor: 'opencode', type }))).toBe(expected);
  });

  it('lets a typed URL win over the derived one', () => {
    expect(
      resolveBaseUrl(provider({ vendor: 'opencode', baseUrl: 'https://proxy.internal/v1' })),
    ).toBe('https://proxy.internal/v1');
  });

  it('answers with nothing for a custom provider, leaving the SDK default', () => {
    expect(resolveBaseUrl(provider())).toBeUndefined();
  });
});

describe('resolveModelsUrl', () => {
  it('uses the shared OpenCode list endpoint regardless of protocol', () => {
    for (const type of ['openai-chat', 'openai-responses', 'anthropic', 'google'] as const) {
      expect(resolveModelsUrl(provider({ vendor: 'opencode', type }))).toBe(
        'https://opencode.ai/inference/v1/models',
      );
    }
  });

  it('strips a typed Gemini base down to the shared list endpoint', () => {
    // The list is a sibling of the protocol paths, and Gemini's base carries an
    // extra `/v1beta` segment that has to go too — `${base}/models` is a 404.
    expect(
      resolveModelsUrl(
        provider({ vendor: 'opencode', type: 'google', baseUrl: openCodeBaseUrl('google', 'zen') }),
      ),
    ).toBe('https://opencode.ai/inference/v1/models');
  });

  it('derives the OpenCode list endpoint from a typed protocol URL', () => {
    // The failure this guards: appending `/models` to the Anthropic base gives
    // `https://opencode.ai/inference/models`, which 404s. The Anthropic base
    // carries its own `/v1`, which has to be stripped along with the rest.
    expect(
      resolveModelsUrl(
        provider({
          vendor: 'opencode',
          type: 'anthropic',
          baseUrl: openCodeBaseUrl('anthropic', 'zen'),
        }),
      ),
    ).toBe('https://opencode.ai/inference/v1/models');
  });

  it('keeps the catalogue a typed base points at', () => {
    // Both catalogues publish a list, and a Go key cannot read the other one:
    // the list has to follow the base URL rather than a hardcoded origin.
    expect(
      resolveModelsUrl(
        provider({
          vendor: 'opencode',
          type: 'anthropic',
          baseUrl: openCodeBaseUrl('anthropic', 'go'),
        }),
      ),
    ).toBe('https://opencode.ai/inference/go/v1/models');
  });

  it('keeps a self-hosted OpenCode subpath', () => {
    expect(
      resolveModelsUrl(
        provider({ vendor: 'opencode', baseUrl: 'https://host.example/oc/inference/openai/v1' }),
      ),
    ).toBe('https://host.example/oc/inference/v1/models');
  });

  it('keeps the historical derivation for a custom provider', () => {
    expect(resolveModelsUrl(provider({ baseUrl: 'https://api.example.com/v1' }))).toBe(
      'https://api.example.com/v1/models',
    );
  });

  it('does not double up when the URL already names /models', () => {
    expect(resolveModelsUrl(provider({ baseUrl: 'https://api.example.com/v1/models' }))).toBe(
      'https://api.example.com/v1/models',
    );
  });

  it('answers with nothing when a custom provider has no URL', () => {
    expect(resolveModelsUrl(provider())).toBeUndefined();
  });
});

describe('OpenCode session identity', () => {
  it('is deterministic for the same conversation', async () => {
    // Stability is the point: OpenCode routes on it, so a changing id would
    // scatter one conversation's requests.
    expect(await deriveOpenCodeSession('conv-1')).toBe(await deriveOpenCodeSession('conv-1'));
  });

  it('separates different conversations', async () => {
    expect(await deriveOpenCodeSession('conv-1')).not.toBe(await deriveOpenCodeSession('conv-2'));
  });

  it('is de-identified: the shape is OpenCode\'s, the value is not the seed', async () => {
    const session = await deriveOpenCodeSession('conv-1');
    expect(session).toMatch(/^ses_[0-9a-f]{64}$/);
    expect(session).not.toContain('conv-1');
  });

  it('resolves to nothing for a vendor that does not route per conversation', async () => {
    expect(await resolveProviderSessionId(provider(), 'conv-1')).toBeUndefined();
  });

  it('falls back to a stable per-provider id outside a conversation', async () => {
    // OCR runs without one, and a vendor routing on the session should still
    // see one consistent identity rather than a new one per call.
    const ocr = await resolveProviderSessionId(provider({ vendor: 'opencode' }));
    expect(ocr).toMatch(/^ses_[0-9a-f]{64}$/);
    expect(ocr).toBe(await resolveProviderSessionId(provider({ vendor: 'opencode' })));
  });

  it('derives a distinct session for compaction, keeping it routable but separate', async () => {
    // OpenCode rejects a request with no session header, so the summarizer must
    // send one. It is salted away from the live chat's session so the one-off
    // summary does not share its routing/cache affinity.
    const openCode = provider({ vendor: 'opencode' });
    const chat = await resolveProviderSessionId(openCode, 'conv-1');
    const compaction = await resolveProviderSessionId(openCode, 'conv-1:compaction');
    expect(compaction).toMatch(/^ses_[0-9a-f]{64}$/);
    expect(compaction).not.toBe(chat);
  });
});

describe('createProvider on OpenCode', () => {
  const openCode = (overrides: Partial<ProviderConfig> = {}) =>
    provider({ vendor: 'opencode', ...overrides });

  it.each(['openai-chat', 'openai-responses', 'anthropic', 'google'] as const)(
    'sends the client and session headers on %s',
    async (type) => {
      const sessionId = await deriveOpenCodeSession('conv-1');
      const headers = requestHeaders(await createProvider(openCode({ type }), model(), { sessionId }));
      expect(headers['x-opencode-client']).toBe(OPENCODE_CLIENT);
      expect(headers['x-opencode-session']).toBe(sessionId);
    },
  );

  it('omits the session header when no session is known', async () => {
    const headers = requestHeaders(await createProvider(openCode(), model()));
    expect(headers['x-opencode-client']).toBe(OPENCODE_CLIENT);
    expect(headers['x-opencode-session']).toBeUndefined();
  });

  it('sends no vendor headers for a custom provider', async () => {
    const headers = requestHeaders(await createProvider(provider(), model(), { sessionId: 'ses_x' }));
    expect(headers['x-opencode-client']).toBeUndefined();
    expect(headers['x-opencode-session']).toBeUndefined();
  });

  it('resolves the Responses URL onto the OpenCode path', async () => {
    expect(responsesUrl(await createProvider(openCode({ type: 'openai-responses' }), model()))).toBe(
      'https://opencode.ai/inference/openai/v1/responses',
    );
  });
});

describe('vendor helpers', () => {
  it('reports the vendor', () => {
    expect(isOpenCodeVendor(provider({ vendor: 'opencode' }))).toBe(true);
    expect(isOpenCodeVendor(provider())).toBe(false);
  });

  it('hints the derived endpoint as the placeholder', () => {
    expect(providerBaseUrlPlaceholder('opencode', 'anthropic')).toBe(
      'https://opencode.ai/inference/anthropic/v1',
    );
    // A custom provider is hinted at the first hosted row for the protocol, so
    // the hint and the picker can never disagree about what the default is.
    expect(providerBaseUrlPlaceholder('custom', 'anthropic')).toBe('https://api.deepseek.com/anthropic/v1');
    expect(providerBaseUrlPlaceholder('custom', 'openai-chat')).toBe('https://api.deepseek.com');
  });

  it('builds the OpenCode list URL from a base URL', () => {
    expect(openCodeModelsUrl('https://opencode.ai/inference/openai/v1')).toBe(
      'https://opencode.ai/inference/v1/models',
    );
  });
});

describe('OpenCode catalogues', () => {
  it.each([
    ['openai-chat', 'go', 'https://opencode.ai/inference/go/openai/v1'],
    ['openai-responses', 'go', 'https://opencode.ai/inference/go/openai/v1'],
    ['anthropic', 'go', 'https://opencode.ai/inference/go/anthropic/v1'],
    ['google', 'go', 'https://opencode.ai/inference/go/google/v1beta'],
    ['openai-chat', 'zen', 'https://opencode.ai/inference/openai/v1'],
    ['openai-responses', 'zen', 'https://opencode.ai/inference/openai/v1'],
    ['anthropic', 'zen', 'https://opencode.ai/inference/anthropic/v1'],
    ['google', 'zen', 'https://opencode.ai/inference/google/v1beta'],
  ] as const)('spells the %s endpoint of the %s catalogue', (type, catalog, expected) => {
    expect(openCodeBaseUrl(type, catalog)).toBe(expected);
  });

  it('keeps a self-hosted origin when deriving either catalogue', () => {
    const origin = 'https://oc.internal:8443';
    expect(openCodeBaseUrl('openai-chat', 'go', origin)).toBe(
      'https://oc.internal:8443/inference/go/openai/v1',
    );
    expect(openCodeBaseUrl('google', 'zen', origin)).toBe(
      'https://oc.internal:8443/inference/google/v1beta',
    );
  });

  it('offers the subscription catalogue first, and only for OpenCode', () => {
    // The form's default comes from this order. Magpie and Custom take a typed
    // address, so their picker has nothing in it — never another brand's rows.
    expect(providerBaseUrlOptions('opencode', 'anthropic')).toEqual([
      {
        url: 'https://opencode.ai/inference/go/anthropic/v1',
        brand: 'OpenCode',
        plan: 'go',
      },
      {
        url: 'https://opencode.ai/inference/anthropic/v1',
        brand: 'OpenCode',
        plan: 'zen',
      },
    ]);
    expect(providerBaseUrlOptions('magpie', 'openai-chat')).toEqual([]);
    expect(providerBaseUrlOptions('custom', 'openai-chat')).toEqual([]);
  });

  it('reads the catalogue back off a saved URL', () => {
    expect(openCodeCatalogOf('https://opencode.ai/inference/go/openai/v1')).toBe('go');
    expect(openCodeCatalogOf('https://opencode.ai/inference/go/anthropic/v1/')).toBe('go');
    expect(openCodeCatalogOf('https://opencode.ai/inference/openai/v1')).toBe('zen');
    expect(openCodeCatalogOf('https://oc.example/self/inference/go')).toBe('go');
    expect(openCodeCatalogOf('https://proxy.internal/v1')).toBeUndefined();
    // Not attributable to a vendor that has no catalogues at all.
    expect(providerBaseUrlCatalog('custom', 'https://opencode.ai/inference/go/openai/v1')).toBe(
      undefined,
    );
    expect(providerBaseUrlCatalog('opencode', undefined)).toBeUndefined();
  });
});

describe('provider form switching', () => {
  it('answers all three cascade steps when a brand is picked', () => {
    expect(switchProviderBrand(provider({ vendor: 'custom', baseUrl: '' }), 'opencode')).toEqual({
      brand: 'opencode',
      vendor: 'opencode',
      type: 'openai-chat',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    });
    // A brand with no protocol/address of its own is a typed endpoint, and the
    // protocol resets to the catalogue's first.
    expect(switchProviderBrand(provider({ vendor: 'custom', baseUrl: '' }), 'deepseek')).toEqual({
      brand: 'deepseek',
      vendor: 'custom',
      type: 'openai-chat',
      baseUrl: 'https://api.deepseek.com',
    });
  });

  it('drops a known brand address when moving to a freeform brand', () => {
    const deepseek = provider({ brand: 'deepseek', baseUrl: 'https://api.deepseek.com' });
    expect(switchProviderBrand(deepseek, 'custom')).toEqual({
      brand: 'custom',
      vendor: 'custom',
      type: 'openai-chat',
      baseUrl: undefined,
    });
    expect(switchProviderBrand(deepseek, 'magpie')).toEqual({
      brand: 'magpie',
      vendor: 'magpie',
      type: 'openai-chat',
      baseUrl: undefined,
    });
  });

  it('keeps a hand-typed address when the brand becomes Custom', () => {
    // Nothing about a proxy URL names a brand, so there is nothing to drop.
    const proxy = provider({ baseUrl: 'https://proxy.internal/v1' });
    expect(switchProviderBrand(proxy, 'custom')).toEqual({
      brand: 'custom',
      vendor: 'custom',
      type: 'openai-chat',
      baseUrl: 'https://proxy.internal/v1',
    });
  });

  it('rebases the address within the brand when the protocol changes', () => {
    const go = provider({
      brand: 'opencode',
      vendor: 'opencode',
      type: 'openai-chat',
      baseUrl: openCodeBaseUrl('openai-chat', 'go'),
    });
    expect(switchProviderProtocol(go, 'google')).toEqual({
      type: 'google',
      baseUrl: 'https://opencode.ai/inference/go/google/v1beta',
    });
  });

  it('moves between a brand’s protocols without changing the brand', () => {
    const deepseek = provider({
      brand: 'deepseek',
      type: 'openai-chat',
      baseUrl: 'https://api.deepseek.com',
    });
    // The result names only the two fields it owns: brand and vendor are the
    // user's earlier choice and must not move here.
    expect(switchProviderProtocol(deepseek, 'anthropic')).toEqual({
      type: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic/v1',
    });
  });

  it('leaves a freeform brand’s typed address alone when the protocol changes', () => {
    const proxy = provider({ brand: 'custom', baseUrl: 'https://proxy.internal/v1' });
    expect(switchProviderProtocol(proxy, 'anthropic')).toEqual({ type: 'anthropic' });
  });
});
