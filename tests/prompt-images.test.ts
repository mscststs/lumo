import { describe, it, expect } from 'vitest';
import { convertToModelMessages, type ModelMessage, type UIMessage } from 'ai';
import { z } from 'zod';
import { mcpToModelOutput } from '@/lib/mcp/registry';
import {
  projectPromptImages,
  type ImageProjectionContext,
} from '@/lib/ai/prompt-images';
import { pngHeader } from './helpers/image-header';

/**
 * The image projection is the only thing standing between a tool result and a
 * provider, so these tests are the contract: what the model can consume
 * (`capability`) and what the protocol can carry (`placement`) decide where each
 * image goes, and nothing else does.
 */

const RED_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** PNG signature + enough body to classify; the decoder only reads the header. */
const BLUE_PNG = `iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`;

const JPEG = '/9j/4AAQSkZJRg==';

/** A tool result's output, as `ai` types it (it does not re-export the name). */
type ToolResultOutput = Extract<ModelMessage, { role: 'tool' }>['content'][number] extends infer Part
  ? Part extends { output: infer Output }
    ? Output
    : never
  : never;

/** A `tool` message carrying one tool result. */
function toolMessage(output: ToolResultOutput, callId = 'call_1'): ModelMessage {
  return {
    role: 'tool',
    content: [{ type: 'tool-result', toolCallId: callId, toolName: 'shot', output }],
  } as ModelMessage;
}

/** A `content` tool output: [text, image] in whatever order the caller wants. */
function contentOutput(items: Array<Record<string, unknown>>) {
  return { type: 'content', value: items } as never;
}

function imagePart(data: string, mediaType = 'image/png') {
  return { type: 'file', mediaType, data: { type: 'data', data } };
}

const VISION_NATIVE: ImageProjectionContext = {
  capability: { vision: true, ocr: false },
  placement: 'tool-result',
};

const VISION_CHAT: ImageProjectionContext = {
  capability: { vision: true, ocr: false },
  placement: 'following-user-message',
};

const BLIND: ImageProjectionContext = {
  capability: { vision: false, ocr: false },
  placement: 'following-user-message',
};

function json(messages: readonly ModelMessage[]): string {
  return JSON.stringify(messages);
}

function toolImageMessage(): ModelMessage {
  return toolMessage(
    contentOutput([
      { type: 'file', mediaType: 'image/png', data: { type: 'data', data: RED_PNG } },
      { type: 'text', text: 'Screenshot captured' },
    ]),
  );
}

describe('tool images on a protocol that cannot carry them', () => {
  it('moves the image into one user message after the tool run', async () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'shoot' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'shot', input: {} }],
      },
      toolImageMessage(),
    ];

    const projected = await projectPromptImages({ ...VISION_CHAT, messages });

    const tool = projected.find((message) => message.role === 'tool')!;
    expect(json([tool])).toContain('Screenshot captured');
    expect(json([tool])).not.toContain(RED_PNG);

    const last = projected.at(-1)!;
    expect(last.role).toBe('user');
    expect(json([last])).toContain('returned the following image(s)');
    expect(json([last])).toContain(RED_PNG);
  });

  it('groups several parallel tool results into a single user message', async () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'shoot twice' },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'call_1', toolName: 'shot', input: {} },
          { type: 'tool-call', toolCallId: 'call_2', toolName: 'shot', input: {} },
        ],
      },
      toolMessage(contentOutput([imagePart(RED_PNG)]), 'call_1'),
      toolMessage(contentOutput([imagePart(BLUE_PNG)]), 'call_2'),
    ];

    const projected = await projectPromptImages({ ...VISION_CHAT, messages });

    const userMessages = projected.filter((message) => message.role === 'user');
    expect(userMessages).toHaveLength(2);
    expect(json(userMessages)).toContain(RED_PNG);
    expect(json(userMessages)).toContain(BLUE_PNG);
    // Injected after both tool results, not between them.
    expect(projected.at(-1)!.role).toBe('user');
  });

  it('keeps the caption when the image was the only content', async () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'shoot' },
      toolMessage(contentOutput([imagePart(RED_PNG)])),
    ];

    const projected = await projectPromptImages({ ...VISION_CHAT, messages });
    const tool = projected.find((message) => message.role === 'tool')!;

    expect(json([tool])).toContain('see the attached image');
    expect(json([tool])).not.toContain(RED_PNG);
  });
});

describe('tool images on a protocol that carries them natively', () => {
  it('keeps the image inside the tool result', async () => {
    const messages: ModelMessage[] = [toolImageMessage()];
    const projected = await projectPromptImages({ ...VISION_NATIVE, messages });

    expect(projected).toHaveLength(1);
    const tool = projected[0]!;
    expect(tool.role).toBe('tool');
    expect(json([tool])).toContain(RED_PNG);
  });

  it('retypes a payload from its bytes rather than its label', async () => {
    const messages: ModelMessage[] = [
      toolMessage(contentOutput([imagePart(JPEG, 'image/png')])),
    ];

    const projected = await projectPromptImages({ ...VISION_NATIVE, messages });
    const tool = projected[0]!;

    expect(json([tool])).toContain('image/jpeg');
    expect(json([tool])).not.toContain('image/png');
  });

  it('unwraps a data URL carried as a plain payload', async () => {
    const messages: ModelMessage[] = [
      toolMessage(
        contentOutput([imagePart(`data:image/png;base64,${RED_PNG}`, 'image/png')]),
      ),
    ];

    const projected = await projectPromptImages({ ...VISION_NATIVE, messages });
    const serialized = json(projected);

    expect(serialized).toContain(RED_PNG);
    expect(serialized).not.toContain('data:image');
  });
});

describe('a model that cannot see', () => {
  it('replaces images with a placeholder instead of moving them', async () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'shoot' },
      toolImageMessage(),
    ];

    const projected = await projectPromptImages({ ...BLIND, messages });

    expect(projected).toHaveLength(2);
    expect(json(projected)).not.toContain(RED_PNG);
    expect(json(projected)).toContain('does not support vision');
  });

  it('uses OCR text in place of the image', async () => {
    const messages: ModelMessage[] = [
      {
        role: 'user',
        content: [{ type: 'file', mediaType: 'image/jpeg', data: { type: 'data', data: JPEG } }],
      },
      toolImageMessage(),
    ];

    const projected = await projectPromptImages({
      ...BLIND,
      capability: { vision: false, ocr: true },
      describe: async (images) => images.map((_, index) => `description ${index}`),
      messages,
    });

    const serialized = json(projected);
    expect(serialized).toContain('[Image description: description 0]');
    expect(serialized).toContain('[Image description: description 1]');
    expect(serialized).not.toContain(RED_PNG);
  });

  it('falls back to a placeholder when the describer fails', async () => {
    const projected = await projectPromptImages({
      ...BLIND,
      capability: { vision: false, ocr: true },
      describe: async () => {
        throw new Error('provider down');
      },
      messages: [toolImageMessage()],
    });

    expect(json(projected)).toContain('Image recognition unavailable');
  });
});

describe('stored references', () => {
  const storedReference = () =>
    toolMessage(contentOutput([imagePart('lumo-blob:conv:msg:call:0', 'image/png')]));

  it('reads the reference and injects the bytes it resolves to', async () => {
    const read: string[] = [];
    const projected = await projectPromptImages({
      ...VISION_CHAT,
      source: {
        read: async (payload) => {
          read.push(payload);
          return { data: RED_PNG, mimeType: 'image/png' };
        },
      },
      messages: [storedReference()],
    });

    expect(read).toEqual(['lumo-blob:conv:msg:call:0']);
    expect(json(projected)).toContain(RED_PNG);
    expect(json(projected)).not.toContain('lumo-blob:');
  });

  it('reads each distinct reference once per pass', async () => {
    let reads = 0;
    await projectPromptImages({
      ...VISION_CHAT,
      source: {
        read: async () => {
          reads += 1;
          return { data: RED_PNG, mimeType: 'image/png' };
        },
      },
      messages: [storedReference(), storedReference()],
    });

    expect(reads).toBe(1);
  });

  it('degrades an unresolvable reference to a note, not to "not decodable"', async () => {
    const projected = await projectPromptImages({ ...VISION_CHAT, messages: [storedReference()] });
    const serialized = json(projected);

    expect(serialized).toContain('its bytes are not available');
    expect(serialized).not.toContain('lumo-blob:');
  });
});

describe('replayed transcript', () => {
  const tools = {
    page_screenshot: {
      description: 'shot',
      inputSchema: z.object({}),
      toModelOutput: mcpToModelOutput as never,
    },
  };

  /** A stored turn whose tool result kept only a blob reference. */
  const storedTranscript: UIMessage[] = [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'shoot the page' }] },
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

  it('re-reads the stored reference and injects it for the next request', async () => {
    const converted = await convertToModelMessages(storedTranscript, {
      tools: tools as never,
      ignoreIncompleteToolCalls: true,
    });

    // The conversion keeps the reference verbatim; only the projection knows it
    // can be read.
    expect(json(converted)).toContain('lumo-blob:conv:msg:call_1:0');

    const projected = await projectPromptImages({
      ...VISION_CHAT,
      source: { read: async () => ({ data: RED_PNG, mimeType: 'image/png' }) },
      messages: converted,
    });

    const serialized = json(projected);
    expect(serialized).toContain(RED_PNG);
    expect(serialized).not.toContain('lumo-blob:');
    // The previous turn is inside the default window, so it survives...
    const userMessages = projected.filter((message) => message.role === 'user');
    expect(userMessages).toHaveLength(3);
  });

  it('drops the same image once it falls outside the window', async () => {
    const converted = await convertToModelMessages(storedTranscript, {
      tools: tools as never,
      ignoreIncompleteToolCalls: true,
    });
    const followed = [
      ...converted,
      { role: 'user' as const, content: 'another question' },
    ] as ModelMessage[];

    const projected = await projectPromptImages({
      ...VISION_CHAT,
      historyTurns: 1,
      source: { read: async () => ({ data: RED_PNG, mimeType: 'image/png' }) },
      messages: followed,
    });

    expect(json(projected)).not.toContain(RED_PNG);
    expect(json(projected)).toContain('earlier image');
  });
});

describe('retention window', () => {
  /** Three turns, each with one screenshot, the last of which is the current ask. */
  function threeTurns(): ModelMessage[] {
    return [
      { role: 'user', content: 'first' },
      toolMessage(contentOutput([imagePart(RED_PNG)]), 'call_1'),
      { role: 'assistant', content: 'done one' },
      { role: 'user', content: 'second' },
      toolMessage(contentOutput([imagePart(BLUE_PNG)]), 'call_2'),
      { role: 'assistant', content: 'done two' },
      { role: 'user', content: 'third' },
    ];
  }

  it('keeps the previous turn and omits older tool images', async () => {
    const projected = await projectPromptImages({
      ...VISION_CHAT,
      historyTurns: 1,
      messages: threeTurns(),
    });
    const serialized = json(projected);

    expect(serialized).toContain(BLUE_PNG);
    expect(serialized).not.toContain(RED_PNG);
    expect(serialized).toContain('earlier image');
  });

  it('keeps every turn when the window is wide enough', async () => {
    const projected = await projectPromptImages({
      ...VISION_CHAT,
      historyTurns: 5,
      messages: threeTurns(),
    });

    expect(json(projected)).toContain(RED_PNG);
    expect(json(projected)).toContain(BLUE_PNG);
  });

  it('does not apply the window to a fragment', async () => {
    const projected = await projectPromptImages({
      ...VISION_CHAT,
      historyTurns: 0,
      applyHistoryWindow: false,
      messages: [toolImageMessage()],
    });

    expect(json(projected)).toContain(RED_PNG);
  });
});

describe('the judgement order', () => {
  /** Three turns, the first of which is outside a one-turn window. */
  function history(): ModelMessage[] {
    return [
      { role: 'user', content: 'first' },
      toolMessage(contentOutput([imagePart(RED_PNG)]), 'call_1'),
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'second' },
      toolMessage(contentOutput([imagePart(BLUE_PNG)]), 'call_2'),
      { role: 'assistant', content: 'done again' },
      { role: 'user', content: 'third' },
    ];
  }

  it('omits an out-of-window image without describing it', async () => {
    const described: string[] = [];
    const projected = await projectPromptImages({
      ...BLIND,
      capability: { vision: false, ocr: true },
      historyTurns: 1,
      describe: async (images) => {
        described.push(...images.map((image) => image.mimeType));
        return images.map(() => 'described');
      },
      messages: history(),
    });

    const serialized = json(projected);
    expect(serialized).toContain('earlier image');
    // Scope runs first: the omitted image never reached the describer.
    expect(serialized).not.toContain(RED_PNG);
    expect(described).toHaveLength(1);
    expect(serialized).toContain('[Image description: described]');
  });

  it('omits an out-of-window image without resizing it', async () => {
    const resized: string[] = [];
    await projectPromptImages({
      ...VISION_NATIVE,
      historyTurns: 1,
      maxInlineBytes: 1,
      resize: async (image) => {
        resized.push(image.mimeType);
        return null;
      },
      messages: history(),
    });

    // Only the in-window screenshot is offered to the resizer.
    expect(resized).toHaveLength(1);
  });
});

describe('a top-level image media type', () => {
  it('is normalised like a fully-typed one', async () => {
    // The AI SDK accepts `mediaType: 'image'` and resolves the subtype from the
    // bytes at send time; a gate that only matched `image/…` would let it
    // through unvalidated.
    const messages: ModelMessage[] = [
      toolMessage(contentOutput([{ type: 'file', mediaType: 'image', data: { type: 'data', data: JPEG } }])),
    ];

    const projected = await projectPromptImages({ ...VISION_NATIVE, messages });
    expect(json(projected)).toContain('image/jpeg');
  });
});

describe('an image over the byte budget', () => {
  /** A fake resizer that reports what it was asked and returns tiny bytes. */
  function fakeResizer(result: { data: string; mimeType: string } | null) {
    const calls: Array<{ image: { data: string; mimeType: string }; limits: { maxBytes: number; maxEdge: number } }> = [];
    return {
      calls,
      resize: async (
        image: { data: string; mimeType: string },
        limits: { maxBytes: number; maxEdge: number },
      ) => {
        calls.push({ image, limits });
        if (!result) return null;
        return {
          ...result,
          originalWidth: 4000,
          originalHeight: 3000,
          width: 2000,
          height: 1500,
        };
      },
    };
  }

  // A real PNG signature with trailing payload: over the budget below, still
  // decodable as a PNG (only the prefix is sniffed).
  const LARGE_PNG = `${BLUE_PNG}${'A'.repeat(400)}`;
  const BUDGET = 200;
  const big = () => toolMessage(contentOutput([imagePart(LARGE_PNG, 'image/png')]));

  it('sends the scaled image and says that it was scaled', async () => {
    // The fake must be internally consistent (JPEG bytes labelled JPEG): the
    // projection re-types every payload from its bytes, so a lying fixture would
    // be corrected on the next pass and look like a bug.
    const resizedBytes = JPEG;
    const { calls, resize } = fakeResizer({ data: resizedBytes, mimeType: 'image/jpeg' });

    const projected = await projectPromptImages({
      ...VISION_NATIVE,
      maxInlineBytes: BUDGET,
      resize,
      messages: [big()],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.limits).toEqual({ maxBytes: BUDGET, maxEdge: 2000 });
    const serialized = json(projected);
    expect(serialized).toContain(resizedBytes);
    expect(serialized).toContain('image/jpeg');
    expect(serialized).toContain('resized from 4000x3000 to 2000x1500');
  });

  it('carries the resize note on an injected image', async () => {
    const { resize } = fakeResizer({ data: JPEG, mimeType: 'image/jpeg' });

    const projected = await projectPromptImages({
      ...VISION_CHAT,
      maxInlineBytes: BUDGET,
      resize,
      messages: [big()],
    });

    const last = projected.at(-1)!;
    expect(last.role).toBe('user');
    expect(json([last])).toContain(JPEG);
    expect(json([last])).toContain('resized from');
  });

  it('falls back to a text note when the resize cannot help', async () => {
    const { resize } = fakeResizer(null);
    const projected = await projectPromptImages({
      ...VISION_NATIVE,
      maxInlineBytes: BUDGET,
      resize,
      messages: [big()],
    });

    expect(json(projected)).toContain('inline limit');
    expect(json(projected)).not.toContain(LARGE_PNG);
  });

  it('does not call the resizer for an image inside the budget', async () => {
    const { calls, resize } = fakeResizer({ data: JPEG, mimeType: 'image/jpeg' });
    await projectPromptImages({ ...VISION_NATIVE, resize, messages: [big()] });
    expect(calls).toHaveLength(0);
  });

  it('scales an image that only exceeds the edge limit', async () => {
    // 2811x1907 is a Retina screenshot: a few tens of KB as PNG, but the model
    // pays vision tokens per pixel, so the edge is a trigger on its own.
    const retina = pngHeader(2811, 1907, 40_000);
    const { calls, resize } = fakeResizer({ data: JPEG, mimeType: 'image/jpeg' });

    const projected = await projectPromptImages({
      ...VISION_NATIVE,
      resize,
      messages: [toolMessage(contentOutput([imagePart(retina, 'image/png')]))],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.limits).toEqual({ maxBytes: 3_500_000, maxEdge: 2000 });
    expect(json(projected)).toContain('resized from');
    expect(json(projected)).not.toContain(retina);
  });

  it('leaves an image that fits both limits untouched', async () => {
    const { calls, resize } = fakeResizer({ data: JPEG, mimeType: 'image/jpeg' });
    const projected = await projectPromptImages({
      ...VISION_NATIVE,
      resize,
      messages: [toolMessage(contentOutput([imagePart(pngHeader(1600, 1200), 'image/png')]))],
    });

    expect(calls).toHaveLength(0);
    expect(json(projected)).toContain(pngHeader(1600, 1200));
  });

  it('does not resize twice: the scaled image is already inside the budget', async () => {
    const { calls, resize } = fakeResizer({ data: JPEG, mimeType: 'image/jpeg' });
    const first = await projectPromptImages({
      ...VISION_NATIVE,
      maxInlineBytes: BUDGET,
      resize,
      messages: [big()],
    });
    const second = await projectPromptImages({
      ...VISION_NATIVE,
      maxInlineBytes: BUDGET,
      resize,
      messages: first,
    });

    expect(calls).toHaveLength(1);
    expect(second).toEqual(first);
  });
});

describe('size and shape guards', () => {
  it('degrades an image over the inline limit', async () => {
    const projected = await projectPromptImages({
      ...VISION_NATIVE,
      maxInlineBytes: 8,
      messages: [toolImageMessage()],
    });

    expect(json(projected)).toContain('inline limit');
    expect(json(projected)).not.toContain(RED_PNG);
  });

  it('leaves a remote URL for the provider to fetch', async () => {
    const remote = 'https://example.test/shot.png';
    const messages: ModelMessage[] = [
      toolMessage(contentOutput([imagePart(remote, 'image/png')])),
    ];

    const vision = await projectPromptImages({ ...VISION_NATIVE, messages });
    expect(json(vision)).toContain(remote);

    // A blind model cannot receive an image part at all; the URL survives as the
    // one honest thing left to read.
    const blind = await projectPromptImages({ ...BLIND, messages });
    expect(json(blind)).toContain(remote);
    expect(json(blind)).not.toContain('"type":"file"');
  });
});

describe('idempotency', () => {
  const cases: Array<[string, ImageProjectionContext]> = [
    ['chat vision', VISION_CHAT],
    ['native vision', VISION_NATIVE],
    ['blind', BLIND],
  ];

  for (const [label, context] of cases) {
    it(`projecting twice changes nothing (${label})`, async () => {
      const messages: ModelMessage[] = [
        { role: 'user', content: 'shoot' },
        toolImageMessage(),
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'and again' },
      ];

      const once = await projectPromptImages({ ...context, messages });
      const twice = await projectPromptImages({ ...context, messages: once });

      expect(twice).toEqual(once);
    });
  }

  it('returns the same array when the prompt has no images', async () => {
    const messages: ModelMessage[] = [{ role: 'user', content: 'no images here' }];
    expect(await projectPromptImages({ ...VISION_CHAT, messages })).toBe(messages);
  });
});
