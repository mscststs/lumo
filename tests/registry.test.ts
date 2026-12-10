import { describe, it, expect } from 'vitest';
import { normalizeToCallToolResult, mcpToModelOutput } from '@/lib/mcp/registry';

/** A 1x1 transparent PNG (valid but tiny), reused as the image fixture. */
const RED_PNG_DATA =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const DATA_URL = `data:image/png;base64,${RED_PNG_DATA}`;

describe('normalizeToCallToolResult', () => {
  it('reports a tool that produced nothing as a defect, not as an empty answer', () => {
    // `JSON.stringify(undefined) ?? ''` used to produce a *successful* result
    // whose text was empty — exactly what `mcp call page_screenshot '{"tabId":N}'`
    // printed while the model kept retrying it.
    expect(normalizeToCallToolResult(undefined, 'page_screenshot')).toEqual({
      content: [
        {
          type: 'text',
          text: expect.stringContaining('page_screenshot') as unknown as string,
        },
      ],
      isError: true,
    });
    const message = (normalizeToCallToolResult(null, 'page_screenshot').content[0] as unknown as { text: string }).text;
    expect(message).toContain('without returning a result');
  });

  it('says so when a tool returns an empty string', () => {
    expect(normalizeToCallToolResult('', 'echo')).toEqual({
      content: [{ type: 'text', text: '(the tool returned nothing)' }],
      isError: false,
    });
  });

  it('wraps plain text results', () => {
    expect(normalizeToCallToolResult('hello')).toEqual({
      content: [{ type: 'text', text: 'hello' }],
      isError: false,
    });
  });

  it('passes through existing CallToolResult values untouched', () => {
    const result = { content: [{ type: 'text', text: 'ok' }], isError: false };
    expect(normalizeToCallToolResult(result)).toBe(result);
  });

  it('marks error-shaped objects as errors', () => {
    expect(normalizeToCallToolResult({ error: 'boom' })).toEqual({
      content: [{ type: 'text', text: 'boom' }],
      isError: true,
    });
  });

  it('does not turn a data URL nested in an object into an image part', () => {
    // Results were once scanned recursively for `data:image/` strings. That
    // hijacked every tool which merely *reports* image URLs (`page_evaluate`
    // returning `img.src`) — the payload became an image part plus an
    // `[image NNKB]` placeholder, losing the data the caller asked for.
    // Images are opt-in now: emit a `content` array (see page_screenshot).
    const normalized = normalizeToCallToolResult({ success: true, dataUrl: DATA_URL, format: 'png' });
    expect(normalized.isError).toBe(false);
    expect(normalized.content).toEqual([
      { type: 'text', text: JSON.stringify({ success: true, dataUrl: DATA_URL, format: 'png' }) },
    ]);
    // `lib/ai/chat.ts` still keeps the base64 out of the model prompt; see
    // tests/image-pipeline.test.ts.
    expect(normalized.content[0]!.text).toContain(RED_PNG_DATA);
  });

  it('treats a bare data URL string as a single image part', () => {
    expect(normalizeToCallToolResult(DATA_URL)).toEqual({
      content: [{ type: 'image', data: RED_PNG_DATA, mimeType: 'image/png' }],
      isError: false,
    });
  });

  it('stringifies plain objects that carry no image', () => {
    expect(normalizeToCallToolResult({ a: 1, b: 'two' })).toEqual({
      content: [{ type: 'text', text: '{"a":1,"b":"two"}' }],
      isError: false,
    });
  });
});

describe('mcpToModelOutput', () => {
  it('converts image content into file content parts', () => {
    const output = mcpToModelOutput({
      toolCallId: 'call_1',
      input: {},
      output: {
        content: [
          { type: 'image', data: RED_PNG_DATA, mimeType: 'image/png' },
          { type: 'text', text: 'Screenshot captured (png)' },
        ],
        isError: false,
      },
    });

    expect(output).toEqual({
      type: 'content',
      value: [
        { type: 'file', mediaType: 'image/png', data: { type: 'data', data: RED_PNG_DATA } },
        { type: 'text', text: 'Screenshot captured (png)' },
      ],
    });
  });

  it('keeps the legacy json shape for text-only results', () => {
    const result = { content: [{ type: 'text', text: 'hi' }], isError: false };
    expect(mcpToModelOutput({ toolCallId: 'call_1', input: {}, output: result })).toEqual({
      type: 'json',
      value: result,
    });
  });

  it('unwraps a data URL instead of nesting it inside the data URL the API builds', () => {
    const output = mcpToModelOutput({
      toolCallId: 'call_1',
      input: {},
      output: {
        content: [{ type: 'image', data: DATA_URL, mimeType: 'image/png' }],
        isError: false,
      },
    });

    expect(output).toEqual({
      type: 'content',
      value: [{ type: 'file', mediaType: 'image/png', data: { type: 'data', data: RED_PNG_DATA } }],
    });
  });

  it('passes a stored blob reference through for the prompt projection', () => {
    // A replayed transcript carries `lumo-blob:<id>`, not bytes. Downgrading it
    // here as "not a decodable image" was wrong twice: the reference *is*
    // resolvable, and the model was told the screenshot was corrupt.
    const reference = 'lumo-blob:conv-1:msg-2:call_1:0';
    const output = mcpToModelOutput({
      toolCallId: 'call_1',
      input: {},
      output: {
        content: [{ type: 'image', data: reference, mimeType: 'image/png' }],
        isError: false,
      },
    });

    expect(output).toEqual({
      type: 'content',
      value: [
        { type: 'file', mediaType: 'image/png', data: { type: 'data', data: reference } },
      ],
    });
  });

  it('rejects an image part whose bytes are not an image', () => {
    // Serving whatever an `image` part claims is what turns a tool's error body
    // into a provider `400102`. The text shape keeps the request sendable.
    const output = mcpToModelOutput({
      toolCallId: 'call_1',
      input: {},
      output: {
        content: [
          { type: 'image', data: btoa('Element not found'), mimeType: 'image/png' },
          { type: 'text', text: 'element screenshot failed' },
        ],
        isError: false,
      },
    });

    expect(output).toEqual({
      type: 'content',
      value: [
        { type: 'text', text: '[image omitted: the payload is not a decodable image]' },
        { type: 'text', text: 'element screenshot failed' },
      ],
    });
  });

  it('keeps a remote image URL as text instead of fabricating bytes', () => {
    const output = mcpToModelOutput({
      toolCallId: 'call_1',
      input: {},
      output: {
        content: [{ type: 'image', data: 'https://example.test/shot.png', mimeType: 'image/png' }],
        isError: false,
      },
    });

    expect(output).toEqual({
      type: 'content',
      value: [{ type: 'text', text: 'https://example.test/shot.png' }],
    });
  });

  it('falls back to json for non-CallToolResult outputs', () => {
    expect(mcpToModelOutput({ toolCallId: 'call_1', input: {}, output: 'plain string' })).toEqual({
      type: 'json',
      value: 'plain string',
    });
  });
});
