/**
 * `mcp call --output` promises a file whose content matches its extension.
 *
 * The incident: `page_screenshot --output tmp/ticket_filled.png` failed, the
 * command wrote the tool's *text* to the image path (or wrote an error result at
 * all), and the later `file_read` of that `.png` sent the text to a provider as
 * `image/png`. The provider answered `400102: The image or video format is not
 * supported`, which reads like a vision problem and is not one.
 *
 * These tests pin the new contract:
 *  - an image path is only written when the tool returned image bytes;
 *  - a failed call writes nothing, not even its error message;
 *  - non-image paths keep the text behaviour.
 */

import { describe, expect, it } from 'vitest';
import { runMcpCli, type McpCliFs } from '@/lib/shell/mcp-cli';
import type {
  NormalizedToolResult,
  ToolGateway,
  ToolServerSummary,
  ToolSummary,
} from '@/lib/tools/gateway';
import { bytesFromBase64, base64FromBytes } from '@/lib/shared/encoding';

const PNG_BYTES = bytesFromBase64(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
);

function createFs() {
  const files = new Map<string, Uint8Array | string>();
  const fs: McpCliFs = {
    resolvePath: (_base, path) => path,
    mkdir: async () => undefined,
    writeFile: async (path, content) => {
      files.set(path, content);
    },
  };
  return { fs, files };
}

/** A gateway with one tool whose result each test supplies. */
function createGateway(result: NormalizedToolResult): ToolGateway {
  const server: ToolServerSummary = {
    id: 'page-interact',
    name: 'Page',
    status: 'connected',
    enabled: true,
    builtin: true,
    toolCount: 1,
  };
  const tool: ToolSummary = {
    name: 'page_screenshot',
    description: 'Screenshot',
    inputSchema: { type: 'object' },
  };
  return {
    listServers: () => [server],
    listTools: () => [tool],
    resolveServer: () => server,
    resolveTool: () => tool,
    invoke: async () => result,
  };
}

async function cli(result: NormalizedToolResult, args: string[]) {
  const { fs, files } = createFs();
  const outcome = await runMcpCli(args, {
    gateway: createGateway(result),
    fs,
    cwd: '/',
    stdin: '',
  });
  return { ...outcome, files };
}

describe('mcp call --output', () => {
  it('writes image bytes when the path names an image', async () => {
    const result = await cli(
      {
        content: [
          { type: 'image', data: base64FromBytes(PNG_BYTES), mimeType: 'image/png' },
          { type: 'text', text: 'Screenshot captured (png, viewport)' },
        ],
        isError: false,
      },
      ['call', 'page-interact.page_screenshot', '{}', '--output', 'tmp/shot.png'],
    );

    expect(result.exitCode).toBe(0);
    const written = result.files.get('tmp/shot.png');
    expect(written).toBeInstanceOf(Uint8Array);
    expect(Array.from(written as Uint8Array)).toEqual(Array.from(PNG_BYTES));
  });

  it('refuses to write text into an image path', async () => {
    // The screenshot failed and returned only its error message. Writing that
    // to `shot.png` is what produced the fake image.
    const result = await cli(
      { content: [{ type: 'text', text: 'Element not found: #submit' }], isError: false },
      ['call', 'page-interact.page_screenshot', '{}', '--output', 'tmp/shot.png'],
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('expects image bytes');
    expect(result.stderr).toContain('Element not found');
    expect(result.files.has('tmp/shot.png')).toBe(false);
  });

  it('writes nothing for a failed call, including its error text', async () => {
    const result = await cli(
      { content: [{ type: 'text', text: 'captureVisibleTab failed' }], isError: true },
      ['call', 'page-interact.page_screenshot', '{}', '--output', 'tmp/shot.png'],
    );

    expect(result.exitCode).toBe(1);
    expect(result.files.has('tmp/shot.png')).toBe(false);
  });

  it('keeps writing text for a non-image path', async () => {
    const result = await cli(
      { content: [{ type: 'text', text: 'ok' }], isError: false },
      ['call', 'page-interact.page_screenshot', '{}', '--output', 'notes.txt'],
    );

    expect(result.exitCode).toBe(0);
    expect(result.files.get('notes.txt')).toBe('ok');
  });

  it('writes the first image when the tool captured several', async () => {
    const other = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const result = await cli(
      {
        content: [
          { type: 'image', data: base64FromBytes(PNG_BYTES), mimeType: 'image/png' },
          { type: 'image', data: base64FromBytes(other), mimeType: 'image/jpeg' },
        ],
        isError: false,
      },
      ['call', 'page-interact.page_screenshot', '{}', '--output', 'tmp/shot.png'],
    );

    expect(result.exitCode).toBe(0);
    expect(Array.from(result.files.get('tmp/shot.png') as Uint8Array)).toEqual(Array.from(PNG_BYTES));
    // The spill still parks both images in tmp/ for the caller to reuse.
    expect([...result.files.keys()].filter((path) => path.startsWith('/tmp/mcp-'))).toHaveLength(2);
  });

  it('omits an image part whose payload is not an image', async () => {
    const result = await cli(
      {
        content: [{ type: 'image', data: base64FromBytes(new TextEncoder().encode('nope')), mimeType: 'image/png' }],
        isError: false,
      },
      ['call', 'page-interact.page_screenshot', '{}', '--output', 'tmp/shot.png'],
    );

    expect(result.exitCode).toBe(1);
    expect(result.files.has('tmp/shot.png')).toBe(false);
  });
});

