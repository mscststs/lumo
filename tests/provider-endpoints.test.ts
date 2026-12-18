/**
 * The provider catalogue, and the things it is trusted with.
 *
 * The table exists because a base URL is not guessable: the same host serves a
 * different path per protocol and per plan, and getting it wrong is a 404 at
 * turn time. That makes it worth pinning down (a) that a brand only offers
 * protocols its own endpoints implement, (b) that every row's URL is shaped the
 * way its protocol's SDK expects, (c) that lookups are tolerant of what users
 * paste (case, a trailing slash) but never invent a match, and (d) that the
 * model-list exceptions are stated in data rather than guessed from the protocol.
 */
import { describe, it, expect } from 'vitest';
import {
  PROVIDER_BRANDS,
  PROVIDER_ENDPOINTS,
  providerBrandById,
  providerBrandDefaultEndpoint,
  providerBrandEndpoints,
  providerBrandIdOfUrl,
  providerBrandProtocols,
  providerBrands,
  providerDefaultBaseUrl,
  providerEndpointListsModels,
  providerEndpointOf,
} from '@/lib/ai/provider-endpoints';
import {
  canFetchModels,
  providerBaseUrlOptions,
  providerBrandIdOf,
  resolveModelListRequest,
} from '@/lib/ai/provider-type';

describe('the catalogue', () => {
  it('lists exactly the brands the project ships', () => {
    expect(providerBrands().map((brand) => brand.id)).toEqual([
      'custom',
      'opencode',
      'commandcode',
      'magpie',
      'deepseek',
    ]);
  });

  it('gives each brand a unique id and at least one endpoint', () => {
    const ids = PROVIDER_BRANDS.map((brand) => brand.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const brand of PROVIDER_BRANDS) {
      if (brand.freeform) continue;
      expect(brand.endpoints.length).toBeGreaterThan(0);
      // Nothing can be offered that the brand has nowhere to send.
      for (const type of providerBrandProtocols(brand.id)) {
        expect(providerBrandEndpoints(brand.id, type).length).toBeGreaterThan(0);
      }
    }
  });

  it('keeps every base URL fetchable and free of a trailing slash', () => {
    for (const endpoint of PROVIDER_ENDPOINTS) {
      expect(() => new URL(endpoint.baseUrl)).not.toThrow();
      // Magpie is a gateway the user runs, usually on plain HTTP and on their
      // own LAN address; everything hosted is HTTPS.
      if (providerBrandById(endpoint.brandId)?.vendor !== 'magpie') {
        expect(endpoint.baseUrl.startsWith('https://')).toBe(true);
      }
      expect(endpoint.baseUrl.endsWith('/')).toBe(false);
    }
  });

  it('gives the Anthropic protocol its version segment in the base', () => {
    // The Anthropic SDK appends only `/messages`, so a base without `/v1`
    // requests a path no host serves.
    for (const endpoint of PROVIDER_ENDPOINTS.filter((row) => row.type === 'anthropic')) {
      expect(endpoint.baseUrl.endsWith('/v1')).toBe(true);
    }
  });

  it('never repeats an address within one brand and protocol', () => {
    for (const brand of PROVIDER_BRANDS) {
      for (const type of providerBrandProtocols(brand.id)) {
        const urls = providerBrandEndpoints(brand.id, type).map((endpoint) => endpoint.baseUrl);
        expect(new Set(urls).size).toBe(urls.length);
      }
    }
  });

  it('declares each brand\u2019s protocols from its own endpoints', () => {
    expect(providerBrandProtocols('deepseek')).toEqual([
      'openai-chat',
      'openai-responses',
      'anthropic',
    ]);
    for (const id of ['custom', 'opencode', 'magpie']) {
      expect(providerBrandProtocols(id)).toEqual([
        'openai-chat',
        'openai-responses',
        'anthropic',
        'google',
      ]);
    }
  });

  it('keeps DeepSeek\u2019s paths as the docs spell them', () => {
    // Both OpenAI paths name the bare origin as `base_url` (the SDK appends
    // `/chat/completions` or `/responses`); Anthropic carries its own version.
    expect(providerBrandEndpoints('deepseek', 'openai-chat')[0]?.baseUrl).toBe(
      'https://api.deepseek.com',
    );
    expect(providerBrandEndpoints('deepseek', 'openai-responses')[0]?.baseUrl).toBe(
      'https://api.deepseek.com',
    );
    expect(providerBrandEndpoints('deepseek', 'anthropic')[0]?.baseUrl).toBe(
      'https://api.deepseek.com/anthropic/v1',
    );
  });
});

describe('looking an endpoint up', () => {
  it('recognises a saved URL regardless of case and trailing slash', () => {
    expect(providerEndpointOf('https://API.DeepSeek.com/')?.brandId).toBe('deepseek');
  });

  it('answers with nothing for a proxy or an empty field', () => {
    expect(providerEndpointOf('https://proxy.internal/v1')).toBeUndefined();
    expect(providerEndpointOf('   ')).toBeUndefined();
    expect(providerEndpointOf(undefined)).toBeUndefined();
  });

  it('separates the protocols that share one base', () => {
    // OpenCode answers Chat and Responses from one URL, so the type is what
    // tells the rows apart.
    expect(providerEndpointOf('https://opencode.ai/inference/openai/v1', 'openai-chat')?.type).toBe(
      'openai-chat',
    );
    expect(
      providerEndpointOf('https://opencode.ai/inference/openai/v1', 'openai-responses')?.type,
    ).toBe('openai-responses');
    expect(providerEndpointOf('https://opencode.ai/inference/openai/v1', 'anthropic')).toBeUndefined();
  });

  it('derives a brand from a legacy URL only when no brand is stored', () => {
    expect(providerBrandIdOfUrl('https://api.deepseek.com', 'openai-chat')).toBe('deepseek');
    expect(providerBrandIdOfUrl('https://proxy.internal/v1', 'openai-chat')).toBeUndefined();
    // A URL whose brand is no longer in the catalogue derives nothing.
    expect(providerBrandIdOfUrl('https://api.openai.com/v1', 'openai-chat')).toBeUndefined();
  });
});

describe('model-list support', () => {
  it('is stated in the table, not inferred from the protocol', () => {
    // DeepSeek publishes a list under each of its paths.
    expect(providerEndpointListsModels('https://api.deepseek.com/anthropic/v1')).toBe(true);
    // An unknown host is left to a typed model id rather than a button that fails.
    expect(providerEndpointListsModels('https://proxy.internal/v1')).toBe(false);
  });

  it('decides the Anthropic protocol\u2019s fetch button, and only that protocol', () => {
    const anthropic = (baseUrl?: string) =>
      canFetchModels({ vendor: 'custom', type: 'anthropic', baseUrl });
    expect(anthropic('https://api.deepseek.com/anthropic/v1')).toBe(true);
    expect(anthropic(undefined)).toBe(false);
    expect(canFetchModels({ vendor: 'custom', type: 'openai-chat' })).toBe(true);
    expect(canFetchModels({ vendor: 'custom', type: 'google' })).toBe(true);
  });
});

describe('what the form is offered', () => {
  it('scopes addresses to the brand and protocol picked above them', () => {
    expect(providerBaseUrlOptions('deepseek', 'anthropic')).toEqual([
      { url: 'https://api.deepseek.com/anthropic/v1', brand: 'DeepSeek' },
    ]);
    // No fallback to another brand: a protocol DeepSeek does not serve has an
    // empty list rather than someone else's address.
    expect(providerBaseUrlOptions('deepseek', 'google')).toEqual([]);
  });

  it('leaves the freeform brands with nothing to pick', () => {
    expect(providerBaseUrlOptions('custom', 'openai-chat')).toEqual([]);
    expect(providerBaseUrlOptions('magpie', 'openai-chat')).toEqual([]);
  });

  it('offers OpenCode\u2019s two plans, subscription first', () => {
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
  });

  it('answers the protocol and endpoint a brand starts on', () => {
    expect(providerBrandDefaultEndpoint('deepseek')).toMatchObject({
      type: 'openai-chat',
      endpoint: { baseUrl: 'https://api.deepseek.com' },
    });
    expect(providerBrandDefaultEndpoint('opencode')?.endpoint.plan).toBe('go');
    expect(providerBrandDefaultEndpoint('no-such-brand')).toBeUndefined();
  });

  it('has a placeholder only for the addresses it knows', () => {
    // Custom's hint is the first hosted row for the protocol; protocols no
    // hosted brand serves have nothing to hint at.
    expect(providerDefaultBaseUrl('openai-responses')).toBe('https://api.deepseek.com');
    expect(providerDefaultBaseUrl('google')).toBe('');
  });
});

describe('the brand picker', () => {
  it('keeps the picked brand when the address no longer names it', () => {
    // The stored brand wins over the URL — that is what stops an address edit
    // from moving the provider to another brand.
    expect(
      providerBrandIdOf({
        brand: 'deepseek',
        vendor: 'custom',
        type: 'openai-chat',
        baseUrl: 'https://proxy.internal/v1',
      }),
    ).toBe('deepseek');
    // Without a stored brand the URL is all a legacy config has.
    expect(
      providerBrandIdOf({
        vendor: 'custom',
        type: 'openai-chat',
        baseUrl: 'https://api.deepseek.com',
      }),
    ).toBe('deepseek');
    expect(providerBrandIdOf({ type: 'openai-chat' })).toBe('custom');
  });

  it('does not trust a stored brand that cannot speak the stored protocol', () => {
    expect(
      providerBrandIdOf({
        brand: 'deepseek',
        vendor: 'custom',
        type: 'google',
        baseUrl: 'https://proxy.internal/v1',
      }),
    ).toBe('custom');
  });

  it('lets the implemented vendors win over a stored brand', () => {
    expect(providerBrandIdOf({ brand: 'deepseek', vendor: 'opencode', type: 'openai-chat' })).toBe(
      'opencode',
    );
    expect(providerBrandIdOf({ brand: 'deepseek', vendor: 'magpie', type: 'openai-chat' })).toBe(
      'magpie',
    );
  });
});

describe('the model-list request', () => {
  it('authenticates an Anthropic-compatible list both ways', () => {
    // Hosts disagree on the header (Bearer vs `x-api-key`) and a host ignores
    // the one it does not read, so both are sent rather than guessed.
    const request = resolveModelListRequest({
      vendor: 'custom',
      type: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic/v1',
      apiKey: ' sk-test ',
    });
    expect(request?.url).toBe('https://api.deepseek.com/anthropic/v1/models');
    expect(request?.headers.Authorization).toBe('Bearer sk-test');
    expect(request?.headers['x-api-key']).toBe('sk-test');
  });
});
