import { describe, it, expect } from 'vitest';
import { createProvider } from '@/lib/ai/provider-runtime';
import {
  hasBuiltInSessionHeader,
  normalizeProvider,
  normalizeSessionHeader,
  resolveProviderSessionHeader,
  resolveProviderSessionId,
} from '@/lib/ai/provider-type';
import { OPENCODE_SESSION_HEADER } from '@/lib/ai/opencode';
import { COMMANDCODE_SESSION_HEADER } from '@/lib/ai/commandcode';
import { switchProviderBrand } from '@/lib/ai/provider-form';
import type { ModelConfig, ProviderConfig, ProviderType, ProviderVendor } from '@/types';

function provider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'p1',
    name: 'Gateway',
    type: 'openai-chat',
    vendor: 'custom',
    apiKey: 'k',
    models: [],
    ...overrides,
  };
}

function model(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { id: 'm1', modelId: 'gpt-4o', displayName: 'GPT-4o', isVision: false, ...overrides };
}

async function headerValue(
  resolved: Awaited<ReturnType<typeof createProvider>>,
  name: string,
): Promise<string | null> {
  const config = (resolved.model as unknown as { config?: { headers?: unknown } }).config;
  const raw = config?.headers;
  const headers = typeof raw === 'function' ? await raw() : raw;
  return new Headers(headers as HeadersInit | undefined).get(name);
}

describe('session header normalization', () => {
  it('accepts a trimmed HTTP token and rejects malformed or over-long names', () => {
    expect(normalizeSessionHeader(' x-session-id ')).toBe('x-session-id');
    expect(normalizeSessionHeader('X_Session.Id~1')).toBe('X_Session.Id~1');
    for (const value of [
      undefined,
      null,
      123,
      '',
      '   ',
      'bad header',
      'x:y',
      'x\nsession',
      'x'.repeat(257),
    ]) {
      expect(normalizeSessionHeader(value)).toBeUndefined();
    }
  });

  it('resolves vendor defaults over stale values, and editable headers for everyone else', () => {
    expect(hasBuiltInSessionHeader('opencode')).toBe(true);
    expect(hasBuiltInSessionHeader('commandcode')).toBe(true);
    expect(hasBuiltInSessionHeader('magpie')).toBe(false);
    expect(hasBuiltInSessionHeader('custom')).toBe(false);
    expect(resolveProviderSessionHeader({ vendor: 'opencode' })).toBe(OPENCODE_SESSION_HEADER);
    expect(
      resolveProviderSessionHeader({ vendor: 'opencode', sessionHeader: 'x-custom' }),
    ).toBe(OPENCODE_SESSION_HEADER);
    expect(resolveProviderSessionHeader({ vendor: 'commandcode', sessionHeader: 'x-custom' })).toBe(
      COMMANDCODE_SESSION_HEADER,
    );
    expect(
      resolveProviderSessionHeader({ vendor: 'magpie', sessionHeader: ' x-magpie-session ' }),
    ).toBe('x-magpie-session');
    expect(resolveProviderSessionHeader({ vendor: 'custom', sessionHeader: 'bad header' })).toBe(
      undefined,
    );
    expect(resolveProviderSessionHeader({ vendor: 'custom' })).toBeUndefined();
  });

  it('normalizes stored providers without touching untouched configs', () => {
    const untouched = provider();
    expect(normalizeProvider(untouched)).toBe(untouched);
    expect(normalizeProvider(provider({ sessionHeader: ' x-session-id ' })).sessionHeader).toBe(
      'x-session-id',
    );
    expect(normalizeProvider(provider({ sessionHeader: 'bad header' })).sessionHeader).toBe(
      undefined,
    );
    expect(
      normalizeProvider(provider({ vendor: 'opencode', sessionHeader: 'x-custom' })).sessionHeader,
    ).toBeUndefined();
  });

  it('clears a typed header when the brand cascade switches provider', () => {
    const draft = provider({ sessionHeader: 'x-gateway-session' });
    expect(switchProviderBrand(draft, 'magpie').sessionHeader).toBeUndefined();
    expect(switchProviderBrand(draft, 'commandcode').sessionHeader).toBeUndefined();
    expect(switchProviderBrand(draft, 'custom').sessionHeader).toBeUndefined();
  });
});

describe('configured session headers at request time', () => {
  it.each([
    ['openai-chat', 'openai-chat'],
    ['openai-responses', 'openai-responses'],
    ['anthropic', 'anthropic'],
    ['google', 'google'],
  ] as const)('sends the configured header on %s', async (_label, type) => {
    const configured = provider({ type: type as ProviderType, sessionHeader: 'x-session-id' });
    const sessionId = (await resolveProviderSessionId(configured, 'conv-1'))!;
    expect(sessionId).toMatch(/^ses_[0-9a-f]{64}$/);
    expect(
      await headerValue(await createProvider(configured, model(), { sessionId }), 'x-session-id'),
    ).toBe(sessionId);
  });

  it('works for Magpie once the user configures a header, and sends none otherwise', async () => {
    const magpie = provider({
      vendor: 'magpie' as ProviderVendor,
      type: 'anthropic',
      sessionHeader: 'x-magpie-session',
    });
    const sessionId = await resolveProviderSessionId(magpie, 'conv-1');
    expect(
      await headerValue(
        await createProvider(magpie, model(), { sessionId: sessionId ?? undefined }),
        'x-magpie-session',
      ),
    ).toBe(sessionId);

    const plainMagpie = provider({ vendor: 'magpie', type: 'anthropic' });
    expect(await resolveProviderSessionId(plainMagpie, 'conv-1')).toBeUndefined();
    expect(
      await headerValue(
        await createProvider(plainMagpie, model(), { sessionId: 'ses_x' }),
        'x-magpie-session',
      ),
    ).toBeNull();
  });

  it('keeps a configured session stable per conversation and across compaction', async () => {
    const configured = provider({ vendor: 'magpie', sessionHeader: 'x-session-id' });
    const chat = await resolveProviderSessionId(configured, 'conv-1');
    expect(await resolveProviderSessionId(configured, 'conv-1')).toBe(chat);
    expect(await resolveProviderSessionId(configured, 'conv-1', 'compaction')).toBe(chat);
    expect(await resolveProviderSessionId(configured, 'conv-2')).not.toBe(chat);
    expect(await resolveProviderSessionId(configured)).toBe(
      await resolveProviderSessionId(configured),
    );
    expect(await resolveProviderSessionId(configured)).toMatch(/^ses_[0-9a-f]{64}$/);
  });

  it('omits a session id when no header is configured', async () => {
    expect(await resolveProviderSessionId(provider(), 'conv-1')).toBeUndefined();
  });
});
