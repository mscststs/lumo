/**
 * End-to-end wiring for Responses tool-input recovery.
 *
 * The transform unit tests live in `responses-tool-input.test.ts`; this file
 * checks that `provider-runtime` flags only Responses models and that the agent
 * loop turns the recovered deltas into a live `file_write` card while executing
 * the complete input.
 */
import { describe, expect, it } from 'vitest';
import { createOpenResponses } from '@ai-sdk/open-responses';
import { isToolUIPart, tool } from 'ai';
import { z } from 'zod';
import type { ChatMessagePart, ModelConfig, ProviderConfig } from '@/types';
import { runAgentLoop } from '@/lib/ai';
import { createProvider } from '@/lib/ai/provider-runtime';
import { visionChatImages } from './helpers/image-context';

describe('provider wiring', () => {
  it('flags raw tool-input recovery only on openai-responses', async () => {
    const provider = (type: ProviderConfig['type']): ProviderConfig => ({
      id: 'p',
      name: 'P',
      type,
      apiKey: 'test',
      models: [],
    });
    const model: ModelConfig = {
      id: 'm',
      modelId: 'fake-model',
      displayName: 'Fake',
      isVision: false,
    };
    expect((await createProvider(provider('openai-responses'), model)).rawToolInput).toBe(true);
    for (const type of ['openai-chat', 'anthropic', 'google'] as const) {
      expect('rawToolInput' in (await createProvider(provider(type), model)), type).toBe(false);
    }
  });
});

describe('runAgentLoop over Responses SSE', () => {
  const BASE = { id: 'resp', created_at: 1, model: 'fake-model' };
  function sse(events: unknown[]): Response {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) {
          const record = event as { type: string };
          controller.enqueue(
            encoder.encode(`event: ${record.type}\ndata: ${JSON.stringify(event)}\n\n`),
          );
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  it('shows file_write streaming and executes the complete input', async () => {
    const content = 'line of file content\n'.repeat(80);
    const argumentsText = JSON.stringify({ content, name: 'large.txt' });
    const events: unknown[] = [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'function_call', id: 'fc', call_id: 'call-1', name: 'file_write', arguments: '' },
      },
      ...Array.from({ length: Math.ceil(argumentsText.length / 17) }, (_, index) => ({
        type: 'response.function_call_arguments.delta',
        item_id: 'fc',
        output_index: 0,
        delta: argumentsText.slice(index * 17, index * 17 + 17),
      })),
      {
        type: 'response.function_call_arguments.done',
        item_id: 'fc',
        output_index: 0,
        arguments: argumentsText,
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          type: 'function_call',
          id: 'fc',
          call_id: 'call-1',
          name: 'file_write',
          arguments: argumentsText,
        },
      },
      {
        type: 'response.completed',
        response: { ...BASE, usage: { input_tokens: 1, output_tokens: 1 }, incomplete_details: null },
      },
    ];
    let executed: { name: string; content: string } | undefined;
    const writeTool = tool({
      description: 'write a file',
      inputSchema: z.object({ name: z.string(), content: z.string() }),
      execute: async (input) => {
        executed = input;
        return { success: true, name: input.name };
      },
    });
    const textEvents: unknown[] = [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg-1', role: 'assistant', content: [] },
      },
      { type: 'response.output_text.delta', item_id: 'msg-1', output_index: 0, delta: 'done' },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'message', id: 'msg-1', role: 'assistant', content: [] },
      },
      {
        type: 'response.completed',
        response: { ...BASE, usage: { input_tokens: 1, output_tokens: 1 }, incomplete_details: null },
      },
    ];
    let request = 0;
    const provider = createOpenResponses({
      name: 'open-responses',
      url: 'http://unit.test/v1/responses',
      apiKey: 'test',
      fetch: async () => sse(request++ === 0 ? events : textEvents),
    });
    const updates: ChatMessagePart[][] = [];
    const result = await runAgentLoop({
      imageContext: visionChatImages,
      model: provider('fake-model'),
      rawToolInput: true,
      tools: { file_write: writeTool },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'write the file' }] }],
      onUpdate: (parts) => updates.push(parts),
    });

    const streaming = updates.filter((parts) =>
      parts.some((part) => isToolUIPart(part) && part.state === 'input-streaming'),
    );
    expect(streaming.length).toBeGreaterThan(0);
    const toolPart = result.parts.find((part) => isToolUIPart(part));
    expect(toolPart?.state).toBe('output-available');
    expect(executed).toEqual({ name: 'large.txt', content });
    expect(result.parts.some((part) => isToolUIPart(part) && part.state === 'output-available')).toBe(true);
  });
});
