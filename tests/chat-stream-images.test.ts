import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { LanguageModelV4StreamPart, LanguageModelV4Usage } from '@ai-sdk/provider';
import type { ModelMessage, UIMessage } from 'ai';
import { base64FromBytes } from '@/lib/shared/encoding';
import type { ModelConfig, OcrSettings, ProviderConfig } from '@/types';
import type { ImageProjectionContext } from '@/lib/ai';

/**
 * `chatStream`'s image wiring, end to end.
 *
 * The unit tests cover the policy and the request bodies separately; what they
 * cannot cover is the assembly: history conversion, the injected reference
 * reader, the resize implementation the turn actually hands down, the OCR
 * describer, and the fact that a resumed prompt is not re-windowed. Those are
 * the seams this file pins, with the provider and the MCP registry stubbed so a
 * real turn can run in Node.
 */

const RED_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const JPEG = '/9j/4AAQSkZJRg==';

const holder = vi.hoisted(() => ({
  model: undefined as unknown,
  prompts: [] as unknown[],
}));

vi.mock('@/lib/ai/provider-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/provider-runtime')>()),
  createProvider: () => ({ model: holder.model }),
}));

vi.mock('@/lib/mcp', () => ({
  mcpRegistry: { getAllAITools: () => ({}) },
}));

vi.mock('@/lib/tools/catalog', () => ({
  buildConversionToolSet: () => ({}),
}));

vi.mock('@/lib/ai/ocr', () => ({
  ocrImages: async (requests: unknown[]) =>
    requests.map(() => ({ text: 'a described screenshot', cached: false })),
}));

let ocrSettings: OcrSettings;
let providers: ProviderConfig[];

vi.mock('@/lib/platform/storage', () => ({
  storage: {
    getOcrSettings: async () => ocrSettings,
    getProviders: async () => providers,
  },
}));

const { chatStream } = await import('@/lib/ai/chat');

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
} satisfies LanguageModelV4Usage;

const TEXT_STEP: LanguageModelV4StreamPart[] = [
  { type: 'text-start', id: '0' },
  { type: 'text-delta', id: '0', delta: 'ok' },
  { type: 'text-end', id: '0' },
  { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: USAGE },
];

function scriptModel(): void {
  holder.prompts = [];
  holder.model = new MockLanguageModelV4({
    doStream: async (options) => {
      holder.prompts.push(options.prompt);
      return {
        stream: simulateReadableStream({
          chunks: TEXT_STEP,
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
      };
    },
  });
}

const provider = (type: ProviderConfig['type']): ProviderConfig => ({
  id: 'p1',
  name: 'P',
  type,
  apiKey: 'k',
  models: [{ id: 'm1', modelId: 'm', displayName: 'M', isVision: true }],
});

/** A stored turn whose tool result keeps only a blob reference. */
function historyWithStoredImage(): UIMessage[] {
  return [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'shoot' }] },
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        {
          type: 'tool-page_screenshot',
          toolCallId: 'call_1',
          state: 'output-available',
          input: {},
          output: {
            content: [{ type: 'image', data: 'lumo-blob:conv:msg:call_1:0', mimeType: 'image/png' }],
            isError: false,
          },
        } as never,
      ],
    },
    { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'what did it show?' }] },
  ];
}

interface RunOptions {
  providerType?: ProviderConfig['type'];
  model?: Partial<ModelConfig>;
  messages?: UIMessage[];
  imageSource?: NonNullable<ImageProjectionContext['source']>;
  resume?: Parameters<typeof chatStream>[0]['resume'];
}

async function run(options: RunOptions = {}): Promise<string> {
  const model: ModelConfig = {
    id: 'm1',
    modelId: 'm',
    displayName: 'M',
    isVision: true,
    ...options.model,
  };
  await chatStream({
    provider: provider(options.providerType ?? 'openai-chat'),
    model,
    messages: options.messages ?? historyWithStoredImage(),
    ...(options.imageSource ? { imageSource: options.imageSource } : {}),
    ...(options.resume ? { resume: options.resume } : {}),
    onUpdate: () => {},
    onFinish: () => {},
    onError: () => {},
  });
  return JSON.stringify(holder.prompts[0]);
}

beforeEach(() => {
  scriptModel();
  ocrSettings = { enabled: false, providerId: '', modelId: '', prompt: '' };
  providers = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('history replay', () => {
  it('reads the stored reference and injects it as a user message on chat completions', async () => {
    const read: string[] = [];
    const prompt = await run({
      imageSource: {
        read: async (payload) => {
          read.push(payload);
          return { data: RED_PNG, mimeType: 'image/png' };
        },
      },
    });

    expect(read).toEqual(['lumo-blob:conv:msg:call_1:0']);
    expect(prompt).toContain(RED_PNG);
    expect(prompt).toContain('returned the following image(s)');
    expect(prompt).not.toContain('lumo-blob:');
    // The tool message itself carries no image bytes.
    const messages = JSON.parse(prompt) as ModelMessage[];
    const tool = messages.find((message) => message.role === 'tool')!;
    expect(JSON.stringify(tool)).not.toContain(RED_PNG);
  });

  it('keeps it inside the tool result on a protocol that carries it', async () => {
    const prompt = await run({
      providerType: 'anthropic',
      imageSource: { read: async () => ({ data: RED_PNG, mimeType: 'image/png' }) },
    });

    const messages = JSON.parse(prompt) as ModelMessage[];
    const tool = messages.find((message) => message.role === 'tool')!;
    expect(JSON.stringify(tool)).toContain(RED_PNG);
    expect(prompt).not.toContain('returned the following image(s)');
  });

  it('degrades to text when the reference cannot be read', async () => {
    const prompt = await run({ imageSource: { read: async () => null } });
    expect(prompt).not.toContain(RED_PNG);
    expect(prompt).toContain('its bytes are not available');
  });

  it('is unaffected by a missing reader', async () => {
    // The debug page and tests may call `chatStream` without a store.
    const prompt = await run();
    expect(prompt).not.toContain('lumo-blob:');
  });
});

describe('resize wiring', () => {
  it('scales an over-budget image with the browser implementation', async () => {
    // A real PNG header followed by enough bytes to blow the budget. The whole
    // payload must be valid base64: the sniff reads the header, the decoder reads
    // everything, and `atob` rejects data after the padding character.
    const bytes = new Uint8Array(4_000_000);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const big = base64FromBytes(bytes);
    const canvases: Array<{ width: number; height: number }> = [];
    vi.stubGlobal('createImageBitmap', async () => ({
      width: 4000,
      height: 3000,
      close: () => {},
    }));
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(
          public width: number,
          public height: number,
        ) {
          canvases.push({ width, height });
        }
        getContext() {
          return { fillStyle: '', fillRect: () => {}, drawImage: () => {} };
        }
        async convertToBlob(options: { type: string }) {
          return new Blob([new Uint8Array(64)], { type: options.type });
        }
      },
    );

    const messages = historyWithStoredImage();
    (messages[1]!.parts[0] as unknown as { output: unknown }).output = {
      content: [{ type: 'image', data: big, mimeType: 'image/png' }],
      isError: false,
    };

    const prompt = await run({ messages });

    expect(prompt).toContain('resized from 4000x3000 to 2000x1500');
    expect(canvases[0]).toEqual({ width: 2000, height: 1500 });
    expect(prompt).not.toContain(big);
  });
});

describe('a model that cannot see', () => {
  it('describes the image when OCR resolves', async () => {
    providers = [
      {
        ...provider('openai-chat'),
        models: [{ id: 'ocr', modelId: 'ocr', displayName: 'OCR', isVision: true }],
      },
    ];
    ocrSettings = { enabled: true, providerId: 'p1', modelId: 'ocr', prompt: '' };

    const prompt = await run({
      model: { isVision: false },
      imageSource: { read: async () => ({ data: RED_PNG, mimeType: 'image/png' }) },
    });

    expect(prompt).toContain('[Image description: a described screenshot]');
    expect(prompt).not.toContain(RED_PNG);
  });

  it('says so when OCR is off', async () => {
    const prompt = await run({
      model: { isVision: false },
      imageSource: { read: async () => ({ data: RED_PNG, mimeType: 'image/png' }) },
    });

    expect(prompt).toContain('does not support vision');
    expect(prompt).not.toContain(RED_PNG);
  });
});

describe('a resumed prompt', () => {
  it('is not re-windowed, so the previous turn\'s image survives', async () => {
    scriptModel();
    const resumeMessages: ModelMessage[] = [
      { role: 'user', content: 'first' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'old', toolName: 'shot', input: {} }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'old',
            toolName: 'shot',
            output: {
              type: 'content',
              value: [{ type: 'file', mediaType: 'image/png', data: { type: 'data', data: RED_PNG } }],
            },
          },
        ],
      },
      { role: 'user', content: 'second' },
      { role: 'user', content: 'steered mid-turn' },
    ];

    const prompt = await run({
      resume: { modelMessages: resumeMessages, parts: [], fingerprint: 'fp' },
      providerType: 'anthropic',
    });

    expect(prompt).toContain(RED_PNG);
    expect(prompt).not.toContain('earlier image');
  });
});

describe('wire shape', () => {
  it('has no image part left as a top-level media type', async () => {
    const messages = historyWithStoredImage();
    // A server may declare only the top-level segment; the SDK resolves the
    // subtype from the bytes, so the gate has to catch this shape too.
    (messages[1]!.parts[0] as unknown as { output: unknown }).output = {
      content: [{ type: 'image' as const, data: JPEG, mimeType: 'image' }],
      isError: false,
    };

    const prompt = await run({
      messages,
      imageSource: { read: async () => null },
      providerType: 'anthropic',
    });
    expect(prompt).toContain('image/jpeg');
  });
});
