import { describe, it, expect, vi, afterEach } from 'vitest';
import { createProvider } from '@/lib/ai/provider-runtime';
import {
  canFetchModels,
  isCommandCodeVendor,
  normalizeProviderVendor,
  normalizeProvider,
  normalizeSessionHeader,
  providerBaseUrlPlaceholder,
  providerBrandIdOf,
  resolveBaseUrl,
  resolveModelListRequest,
  resolveModelsUrl,
  resolveProviderSessionHeader,
  resolveProviderSessionId,
} from '@/lib/ai/provider-type';
import { providerBrandProtocols } from '@/lib/ai/provider-endpoints';
import { commandCodeBaseUrl, deriveCommandCodeSession } from '@/lib/ai/commandcode';
import {
  modelSupportsProviderProtocol,
  parseModelList,
} from '@/lib/ai/provider-models';
import { generateCompactionSummary } from '@/lib/ai';
import type { ModelConfig, ProviderConfig } from '@/types';

function provider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'p1',
    name: 'CommandCode',
    type: 'openai-chat',
    vendor: 'commandcode',
    apiKey: 'cmd-key',
    models: [],
    ...overrides,
  };
}

function model(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return { id: 'm1', modelId: 'deepseek/deepseek-v4-flash', displayName: 'DeepSeek', isVision: false, ...overrides };
}

async function sessionHeader(
  resolved: Awaited<ReturnType<typeof createProvider>>,
): Promise<string | null> {
  const config = (resolved.model as unknown as { config?: { headers?: unknown } }).config;
  const headers = config?.headers;
  const raw = typeof headers === 'function' ? await headers() : headers;
  return new Headers(raw as HeadersInit | undefined).get('CommandCode-Session-Id');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CommandCode vendor', () => {
  it('keeps the vendor, maps its brand and exposes only served protocols', () => {
    expect(normalizeProviderVendor('commandcode')).toBe('commandcode');
    expect(isCommandCodeVendor(provider())).toBe(true);
    expect(providerBrandIdOf({ vendor: 'commandcode', type: 'openai-chat' })).toBe('commandcode');
    expect(providerBrandProtocols('commandcode')).toEqual([
      'openai-chat',
      'openai-responses',
      'anthropic',
    ]);
  });

  it('uses one base URL for all three protocols', () => {
    for (const type of ['openai-chat', 'openai-responses', 'anthropic'] as const) {
      expect(resolveBaseUrl(provider({ type }))).toBe('https://api.commandcode.ai/provider/v1');
      expect(providerBaseUrlPlaceholder('commandcode', type)).toBe(
        'https://api.commandcode.ai/provider/v1',
      );
    }
    expect(commandCodeBaseUrl()).toBe('https://api.commandcode.ai/provider/v1');
  });

  it('lets a typed base URL win and derives the model list beside the protocol path', () => {
    expect(resolveBaseUrl(provider({ baseUrl: 'https://proxy.internal/cc/v1' }))).toBe(
      'https://proxy.internal/cc/v1',
    );
    expect(resolveModelsUrl(provider())).toBe('https://api.commandcode.ai/provider/v1/models');
    expect(canFetchModels({ vendor: 'commandcode', type: 'anthropic' })).toBe(true);
    expect(
      resolveModelListRequest({
        vendor: 'commandcode',
        type: 'anthropic',
        baseUrl: '',
        apiKey: ' cmd-key ',
      }),
    ).toEqual({
      url: 'https://api.commandcode.ai/provider/v1/models',
      headers: { Authorization: 'Bearer cmd-key' },
    });
  });
});

describe('CommandCode session identity', () => {
  it('is deterministic, de-identified and printable ASCII within the length limit', async () => {
    const session = await deriveCommandCodeSession('conv-1');
    expect(session).toMatch(/^cc_[0-9a-f]{64}$/);
    expect(session).not.toContain('conv-1');
    expect(session).toBe(await deriveCommandCodeSession('conv-1'));
    expect(session).not.toBe(await deriveCommandCodeSession('conv-2'));
    expect(session.length).toBeLessThanOrEqual(256);
  });

  it('keeps one session per conversation, including compaction, and falls back per provider', async () => {
    const commandCode = provider();
    const chat = await resolveProviderSessionId(commandCode, 'conv-1');
    const compaction = await resolveProviderSessionId(commandCode, 'conv-1', 'compaction');
    expect(compaction).toBe(chat);
    expect(await resolveProviderSessionId(commandCode)).toBe(
      await resolveProviderSessionId(commandCode),
    );
    expect(await resolveProviderSessionId(provider({ vendor: 'custom' }), 'conv-1')).toBeUndefined();
  });

  it('attaches CommandCode-Session-Id on all three protocols', async () => {
    const sessionId = await deriveCommandCodeSession('conv-1');
    for (const type of ['openai-chat', 'openai-responses', 'anthropic'] as const) {
      const header = await sessionHeader(
        await createProvider(provider({ type }), model(), { sessionId }),
      );
      expect(header).toBe(sessionId);
    }
  });

  it('omits the session header when no session is known', async () => {
    expect(await sessionHeader(await createProvider(provider(), model()))).toBeNull();
    expect(resolveProviderSessionHeader({ vendor: 'commandcode' })).toBe(
      'CommandCode-Session-Id',
    );
    // A stale editable header is ignored and normalised away for the built-in vendor.
    expect(resolveProviderSessionHeader({ vendor: 'commandcode', sessionHeader: 'x-custom' })).toBe(
      'CommandCode-Session-Id',
    );
    expect(normalizeProvider(provider({ sessionHeader: 'x-custom' })).sessionHeader).toBeUndefined();
    expect(normalizeSessionHeader(' x-session-id ')).toBe('x-session-id');
  });

  it('sends the same session on a compaction summary as the conversation', async () => {
    const sessions: Array<string | undefined> = [];
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      const value = new Headers(init?.headers as HeadersInit | undefined).get(
        'CommandCode-Session-Id',
      );
      sessions.push(value ?? undefined);
      return new Response(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          created: 0,
          model: 'deepseek/deepseek-v4-flash',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'SUMMARY' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await generateCompactionSummary({
      provider: provider(),
      model: model(),
      messages: [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi', state: 'done' }], timestamp: 1 },
      ],
      conversationId: 'conv-1',
    });

    expect(result.text).toBe('SUMMARY');
    expect(sessions).toEqual([await resolveProviderSessionId(provider(), 'conv-1')]);
  });
});

describe('CommandCode model list', () => {
  const payload = {
    object: 'list',
    data: [
      {
        id: 'claude-sonnet-4-6',
        object: 'model',
        name: 'Claude Sonnet 4.6',
        context_length: 1000000,
        supported_endpoints: ['/messages'],
      },
      {
        id: 'deepseek/deepseek-v4-flash',
        object: 'model',
        name: 'DeepSeek V4 Flash (latest)',
        context_length: 1000000,
        supported_endpoints: ['/chat/completions', '/responses', '/messages'],
      },
    ],
  };

  it('reads the display name, context window and supported endpoints it publishes', () => {
    const models = parseModelList(payload);
    expect(models.map((entry) => entry.id)).toEqual([
      'claude-sonnet-4-6',
      'deepseek/deepseek-v4-flash',
    ]);
    expect(models[0]).toEqual({
      id: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet 4.6',
      contextWindow: 1000000,
      supportedEndpoints: ['/messages'],
    });
  });

  it('filters models by the provider protocol only when routes are declared', () => {
    const [claude, deepseek] = parseModelList(payload);
    expect(modelSupportsProviderProtocol(claude!, 'anthropic')).toBe(true);
    expect(modelSupportsProviderProtocol(claude!, 'openai-chat')).toBe(false);
    expect(modelSupportsProviderProtocol(claude!, 'openai-responses')).toBe(false);
    expect(modelSupportsProviderProtocol(deepseek!, 'openai-responses')).toBe(true);
    expect(modelSupportsProviderProtocol(deepseek!, 'google')).toBe(true);
    expect(modelSupportsProviderProtocol({ id: 'plain-model' }, 'openai-chat')).toBe(true);
  });
});
