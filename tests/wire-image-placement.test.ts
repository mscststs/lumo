import { describe, it, expect } from 'vitest';
import type { ModelMessage } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenResponses } from '@ai-sdk/open-responses';
import { projectPromptImages, type ImageProjectionContext } from '@/lib/ai/prompt-images';
import { toolImagePlacement } from '@/lib/ai/wire-profile';

/**
 * The protocol facts, pinned at the request body.
 *
 * `toolImagePlacement` claims three things about three SDKs: chat completions
 * cannot carry an image inside a `tool` message, the Responses API can
 * (`function_call_output` → `input_image`), and Anthropic can (`tool_result` →
 * `image`). Each is asserted against the body the SDK actually builds, because
 * that is the only place the claim can be wrong without anyone noticing.
 */

const RED_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** One assistant tool call followed by its result. */
function promptWithToolImage(): ModelMessage[] {
  return [
    { role: 'user', content: [{ type: 'text', text: 'shoot' }] },
    {
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'shot', input: {} }],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call_1',
          toolName: 'shot',
          output: {
            type: 'content',
            value: [
              { type: 'text', text: 'Screenshot captured' },
              { type: 'file', mediaType: 'image/png', data: { type: 'data', data: RED_PNG } },
            ],
          },
        },
      ],
    },
  ];
}

/** Capture the JSON body one `doGenerate` call sends. */
function captureFetch(body: unknown) {
  const captured: { body?: unknown } = {};
  const fetch = (async (_url: string, init: { body?: string }) => {
    captured.body = JSON.parse(init.body ?? '{}');
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof globalThis.fetch;
  return { captured, fetch };
}

async function projectFor(type: 'openai-chat' | 'openai-responses' | 'anthropic' | 'google') {
  const context: ImageProjectionContext = {
    capability: { vision: true, ocr: false },
    placement: toolImagePlacement(type),
  };
  return projectPromptImages({ ...context, messages: promptWithToolImage() });
}

describe('openai-chat', () => {
  it('carries the tool image in a user message, never in the tool message', async () => {
    const prompt = await projectFor('openai-chat');
    const { captured, fetch } = captureFetch({
      id: 'x',
      created: 0,
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });

    const provider = createOpenAI({ apiKey: 'k', baseURL: 'http://fake.test/v1', fetch });
    await provider.chat('m').doGenerate({
      prompt: prompt as never,
      headers: {},
      abortSignal: undefined,
    });

    const body = JSON.stringify(captured.body);
    expect(body).toContain('image_url');
    const messages = (captured.body as { messages: Array<Record<string, unknown>> }).messages;
    const toolMessages = messages.filter((message) => message.role === 'tool');
    expect(toolMessages).toHaveLength(1);
    expect(JSON.stringify(toolMessages)).toContain('Screenshot captured');
    expect(JSON.stringify(toolMessages)).not.toContain('image_url');
    expect(messages.at(-1)?.role).toBe('user');
  });
});

describe('openai-responses', () => {
  it('keeps the tool image inside function_call_output', async () => {
    const prompt = await projectFor('openai-responses');
    const { captured, fetch } = captureFetch({ id: 'x', created_at: 0, model: 'm', output: [] });

    const provider = createOpenResponses({
      name: 'open-responses',
      url: 'http://fake.test/v1/responses',
      apiKey: 'k',
      fetch,
    });
    await provider.languageModel('m').doGenerate({
      prompt: prompt as never,
      headers: {},
      abortSignal: undefined,
    });

    const body = JSON.stringify(captured.body);
    expect(body).toContain('function_call_output');
    expect(body).toContain('input_image');
    expect(body).not.toContain('"role":"user","content":[{"type":"text","text":"The assistant used a tool');
  });
});

describe('google', () => {
  it('keeps the tool image inline in the function response', async () => {
    // Gemini carries it either inside `functionResponse.parts` (models that
    // accept them) or as a sibling `inlineData` part (the legacy path); both
    // preserve the bytes, which is what `tool-result` placement claims.
    const prompt = await projectFor('google');
    const { captured, fetch } = captureFetch({
      candidates: [
        { content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' },
      ],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    });

    const provider = createGoogleGenerativeAI({
      apiKey: 'k',
      baseURL: 'http://fake.test/v1beta',
      fetch,
    });
    await provider.languageModel('gemini-2.5-flash').doGenerate({
      prompt: prompt as never,
      headers: {},
      abortSignal: undefined,
    });

    const body = JSON.stringify(captured.body);
    expect(body).toContain('inlineData');
    expect(body).toContain('image/png');
    // Not stringified: a JSON-encoded file part would carry the type name.
    expect(body).not.toContain('\\"type\\":\\"file\\"');
  });
});

describe('anthropic', () => {
  it('keeps the tool image inside the tool_result block', async () => {
    const prompt = await projectFor('anthropic');
    const { captured, fetch } = captureFetch({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'm',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });

    const provider = createAnthropic({ apiKey: 'k', baseURL: 'http://fake.test/v1', fetch });
    await provider.languageModel('m').doGenerate({
      prompt: prompt as never,
      headers: {},
      abortSignal: undefined,
    });

    const body = JSON.stringify(captured.body);
    expect(body).toContain('tool_result');
    expect(body).toContain('"type":"image"');
    expect(body).toContain('base64');
  });
});
