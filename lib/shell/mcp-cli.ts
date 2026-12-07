/**
 * The `mcp` command's logic, independent of the shell that runs it.
 *
 * The command is a *discovery* interface, and discovery has to stay cheap for
 * the model:
 *
 *   mcp list
 *   mcp find <keyword>
 *   mcp tools <server>
 *   mcp describe <server>.<tool>
 *   mcp call <server>.<tool> '<json>' [--output path] [--quiet] [--raw] [--json]
 *
 * Tool schemas are never injected into the system prompt; `mcp describe` prints
 * the one the model needs, which keeps 31 built-ins plus every external server
 * from turning into tens of thousands of prompt tokens. Tool *names* are a
 * different budget and do get injected — see `lib/mcp/capability-index.ts`.
 *
 * Page-scoped servers (`webmcp:tab<id>`) carry a page identity. A list that
 * renders them as one more aggregate row hides the one thing that matters —
 * which page a tool belongs to — so each page gets its own header and its tool
 * names inline, and expanding it repeats the header.
 *
 * The module is split out of `mcp-command.ts` so the CLI can be driven without
 * a shell: the just-bash command is a thin adapter, and tests call `runMcpCli`
 * with a gateway and a minimal filesystem.
 */

import type { ExecResult } from 'just-bash/browser';
import {
  isTextPart,
  type NormalizedToolResult,
  type ToolGateway,
  type ToolServerSummary,
  type ToolSummary,
} from '@/lib/tools/gateway';
import { bytesFromBase64 } from '@/lib/shared/encoding';
import { IMAGE_EXTENSIONS } from '@/lib/files/image-types';
import {
  materializeToolImages,
  textOfContent,
  type ShellAttachment,
  type SpilledImage,
} from './images';

/** Extensions that make `--output` mean "write the image bytes". */
const IMAGE_OUTPUT_EXTENSIONS = new Set([...Object.values(IMAGE_EXTENSIONS), 'jpeg', 'avif']);

/** How many `mcp batch` lines may be in flight at once. */
const BATCH_CONCURRENCY = 4;

/** How many hits `mcp find` prints before it stops. */
const FIND_LIMIT = 8;

/** The filesystem surface `mcp` needs, satisfied by just-bash's IFileSystem. */
export interface McpCliFs {
  resolvePath(base: string, path: string): string;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  writeFile(path: string, content: Uint8Array | string): Promise<unknown>;
}

/** Everything one `mcp` invocation needs from its environment. */
export interface McpCliIo {
  gateway: ToolGateway;
  fs: McpCliFs;
  cwd: string;
  /** stdin, already decoded as UTF-8. */
  stdin: string;
  conversationId?: string;
  signal?: AbortSignal;
  /** Filled with images the model should see, in content order. */
  attachments?: ShellAttachment[];
}

/** Whether the requested output path names an image by extension. */
function isImageOutputPath(path: string): boolean {
  const base = path.split('/').pop() ?? path;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return false;
  return IMAGE_OUTPUT_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

function firstLine(value: string): string {
  const line = value.split('\n')[0] ?? '';
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

/** The page a page-scoped server represents, as one readable line. */
function pageLine(server: ToolServerSummary): string | undefined {
  const page = server.page;
  if (!page) return undefined;
  const where = [page.title, page.url].filter((part) => part.length > 0).join(' · ');
  return `  tab ${page.tabId}${where ? ` · ${where}` : ''}`;
}

/** One search hit, flattened so the caller does not need the server object. */
interface ToolMatch {
  server: string;
  name: string;
  description: string;
  score: number;
}

function scoreMatch(
  server: string,
  tool: { name: string; description: string },
  terms: string[],
): number {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (name === term) score += 100;
    else if (name.startsWith(term)) score += 40;
    // A term that is a whole identifier segment (`tabs` in `browser_tabs`) is a
    // much stronger signal than one that only appears inside a longer word.
    else if (name.split(/[^a-z0-9]+/).includes(term)) score += 30;
    else if (name.includes(term)) score += 20;
    if (description.includes(term)) score += 6;
  }
  if (server.toLowerCase().includes(terms.join(' '))) score += 4;
  return score;
}

/**
 * Rank tools by how well their name and description match a query.
 *
 * Deliberately not a search index: `mcp list` and the capability index already
 * name everything, so this only has to beat scanning a list by eye when the model
 * remembers "the thing that compares screenshots" without the tool name.
 */
function findTools(gateway: ToolGateway, query: string): ToolMatch[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];

  const matches: ToolMatch[] = [];
  for (const server of gateway.listServers()) {
    if (!server.enabled || server.toolCount === 0) continue;
    for (const tool of gateway.listTools(server.id)) {
      const score = scoreMatch(server.id, tool, terms);
      if (score === 0) continue;
      matches.push({ server: server.id, name: tool.name, description: tool.description, score });
    }
  }

  return matches
    .sort(
      (a, b) =>
        b.score - a.score ||
        `${a.server}.${a.name}`.localeCompare(`${b.server}.${b.name}`),
    )
    .slice(0, FIND_LIMIT);
}

function help(): ExecResult {
  return {
    stdout: [
      'Usage:',
      '  mcp list [--json]',
      '  mcp find <keyword> [--json]',
      '  mcp tools <server> [--json]',
      '  mcp describe <server>.<tool>',
      '  mcp call <server>.<tool> [<json>] [--params <json>] [--output <path>] [--quiet] [--raw] [--json]',
      '  mcp call --server <id> --tool <name> [--params <json>]',
      '  mcp batch < <jsonl>',
      '',
      'Notes:',
      '  - Parameters can be passed positionally, with --params, or on stdin.',
      '  - Images are written under tmp/ and printed as paths.',
      '  - --output writes image bytes when the path is an image (or the result is image-only);',
      '    otherwise it writes the text result.',
      '  - --quiet suppresses stdout, so --output can be used without echoing the payload.',
      '  - A tool failure sets a non-zero exit code and writes to stderr.',
    ].join('\n') + '\n',
    stderr: '',
    exitCode: 0,
  };
}

interface CallArgs {
  server?: string;
  tool?: string;
  params?: string;
  output?: string;
  raw: boolean;
  json: boolean;
  quiet: boolean;
  positional: string[];
}

function parseCallArgs(args: string[]): CallArgs {
  const parsed: CallArgs = { raw: false, json: false, quiet: false, positional: [] };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    switch (arg) {
      case '--server':
      case '-s':
        parsed.server = args[++i];
        break;
      case '--tool':
      case '-t':
        parsed.tool = args[++i];
        break;
      case '--params':
      case '-p':
        parsed.params = args[++i];
        break;
      case '--output':
      case '-o':
        parsed.output = args[++i];
        break;
      case '--raw':
        parsed.raw = true;
        break;
      case '--json':
        parsed.json = true;
        break;
      case '--quiet':
      case '-q':
        parsed.quiet = true;
        break;
      case '--':
        parsed.positional.push(...args.slice(i + 1));
        i = args.length;
        break;
      default:
        parsed.positional.push(arg);
    }
  }

  if (!parsed.server || !parsed.tool) {
    const target = parsed.positional.shift();
    if (target) {
      const dot = target.indexOf('.');
      if (dot > 0) {
        parsed.server = parsed.server ?? target.slice(0, dot);
        parsed.tool = parsed.tool ?? target.slice(dot + 1);
      }
    }
  }
  if (!parsed.params && parsed.positional.length > 0) {
    parsed.params = parsed.positional.shift();
  }
  return parsed;
}

async function writeOutput(io: McpCliIo, path: string, data: string | Uint8Array): Promise<string> {
  const absolute = io.fs.resolvePath(io.cwd, path);
  const parent = absolute.slice(0, absolute.lastIndexOf('/')) || '/';
  await io.fs.mkdir(parent, { recursive: true }).catch(() => undefined);
  await io.fs.writeFile(absolute, data);
  return absolute;
}

interface CallOutcome {
  isError: boolean;
  content: NormalizedToolResult;
  images: SpilledImage[];
  text: string;
  attachments: ShellAttachment[];
}

async function callTool(
  io: McpCliIo,
  serverQuery: string,
  toolQuery: string,
  params: unknown,
): Promise<CallOutcome> {
  const server = io.gateway.resolveServer(serverQuery);
  const definition = io.gateway.resolveTool(server.id, toolQuery);
  const result = await io.gateway.invoke(server.id, definition.name, params, {
    ...(io.conversationId ? { conversationId: io.conversationId } : {}),
    ...(io.signal ? { signal: io.signal } : {}),
  });

  const materialized = await materializeToolImages(io.fs, result.content, { attach: true });

  const textParts: string[] = [];
  if (result.structuredContent !== undefined && !materialized.content.some(isTextPart)) {
    textParts.push(JSON.stringify(result.structuredContent));
  }
  // `textOfContent` renders text parts verbatim and images as `[image] path`,
  // so a pipeline can see where a screenshot landed.
  const rendered = textOfContent(materialized.content);
  if (rendered.length > 0) textParts.push(rendered);
  if (textParts.length === 0 && materialized.content.length > 0) {
    textParts.push(JSON.stringify(materialized.content));
  }

  const text = textParts.join('\n');
  return {
    isError: result.isError,
    content: { ...result, content: materialized.content },
    images: materialized.images,
    text,
    attachments: materialized.attachments,
  };
}

/**
 * Honour `--output`.
 *
 * `--output` is a promise about the file's content, and the promise is made by
 * the path's extension. When that extension names an image, the caller asked for
 * bytes; writing the tool's text (or an error message) there produces a `.png`
 * that no image decoder accepts, and the next `file_read` of it is what a
 * provider rejects as an unsupported image. Refusing keeps the failure visible
 * at the call that caused it.
 *
 * Returns the failed result when the path promised bytes the tool did not
 * return, and `null` once the file is written.
 */
async function writeCallOutput(
  io: McpCliIo,
  parsed: { output: string; server: string; tool: string },
  outcome: CallOutcome,
): Promise<ExecResult | null> {
  const wantsImage = isImageOutputPath(parsed.output);
  const firstImage = outcome.images[0];
  if (wantsImage && !firstImage) {
    return {
      stdout: '',
      stderr:
        `mcp call: --output ${parsed.output} expects image bytes, but ` +
        `${parsed.server}.${parsed.tool} returned: ${firstLine(outcome.text) || '(no output)'}\n`,
      exitCode: 1,
    };
  }

  // Image bytes win when the requested path names an image, even if the tool
  // also returned a caption: `page_screenshot --output shot.png` must produce a
  // PNG, not its "Screenshot captured" line. An image-only result still writes
  // bytes to any path, and everything else writes text. With several images the
  // first is the one the caller named; the rest keep their `tmp/` paths.
  const hasText = outcome.content.content.some((part) => part.type === 'text');
  if (firstImage && (wantsImage || !hasText)) {
    await writeOutput(io, parsed.output, bytesFromBase64(firstImage.data));
  } else {
    await writeOutput(io, parsed.output, outcome.text);
  }
  return null;
}

async function runCall(io: McpCliIo, args: string[]): Promise<ExecResult> {
  const parsed = parseCallArgs(args);
  if (!parsed.server || !parsed.tool) {
    return {
      stdout: '',
      stderr: 'mcp call: expected <server>.<tool> or --server/--tool\n',
      exitCode: 2,
    };
  }

  const stdinText = io.stdin.trim();
  const rawParams = parsed.params ?? (stdinText.length > 0 ? stdinText : '{}');
  let params: unknown;
  try {
    params = rawParams.length > 0 ? JSON.parse(rawParams) : {};
  } catch (error) {
    return {
      stdout: '',
      stderr: `mcp call: invalid JSON parameters: ${error instanceof Error ? error.message : String(error)}\n`,
      exitCode: 2,
    };
  }

  try {
    const outcome = await callTool(io, parsed.server, parsed.tool, params);
    const materialized = outcome.content;

    // The shell tool reads this array after `exec()`; without it the image is
    // written to tmp/ but never reaches the model or the transcript.
    io.attachments?.push(...outcome.attachments);

    let stdout: string;
    if (parsed.json) {
      stdout = JSON.stringify(outcome.content, null, 2) ?? '';
    } else if (parsed.raw) {
      stdout = materialized.content.find(isTextPart)?.text ?? outcome.text;
    } else {
      stdout = outcome.text;
    }

    if (outcome.isError) {
      return {
        stdout: '',
        stderr: `${stdout || 'Tool returned an error.'}\n`,
        exitCode: 1,
      };
    }

    if (parsed.output) {
      const outputFailure = await writeCallOutput(
        io,
        { output: parsed.output, server: parsed.server, tool: parsed.tool },
        outcome,
      );
      if (outputFailure) return outputFailure;
    }

    return {
      stdout: parsed.quiet || stdout.length === 0 ? '' : `${stdout}\n`,
      stderr: '',
      exitCode: 0,
    };
  } catch (error) {
    return {
      stdout: '',
      stderr: `mcp call: ${error instanceof Error ? error.message : String(error)}\n`,
      exitCode: 1,
    };
  }
}

/** Run `worker` over `items` with at most `limit` in flight, preserving order. */
async function mapSettled<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<Array<PromiseSettledResult<R>>> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let cursor = 0;
  const lanes = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        try {
          results[index] = { status: 'fulfilled', value: await worker(items[index]!, index) };
        } catch (reason) {
          results[index] = { status: 'rejected', reason };
        }
      }
    }),
  );
  return results;
}

async function runBatch(io: McpCliIo): Promise<ExecResult> {
  const input = io.stdin.trim();
  if (input.length === 0) {
    return { stdout: '', stderr: 'mcp batch: expected JSONL on stdin\n', exitCode: 2 };
  }

  const lines = input.split('\n').map((line) => line.trim()).filter(Boolean);
  // A batch fans out into arbitrary browser operations; running every line at
  // once would let a 500-line file issue 500 concurrent tab operations.
  const settled = await mapSettled(lines, BATCH_CONCURRENCY, async (line, index) => {
    let request: { server?: string; tool?: string; params?: unknown; target?: string };
    try {
      request = JSON.parse(line) as typeof request;
    } catch (error) {
      throw new Error(
        `line ${index + 1}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const target =
      request.target ?? (request.server && request.tool ? `${request.server}.${request.tool}` : undefined);
    if (!target) throw new Error(`line ${index + 1}: expected {server, tool, params} or {target, params}`);
    const dot = target.indexOf('.');
    if (dot <= 0) throw new Error(`line ${index + 1}: target must be <server>.<tool>`);
    return callTool(
      io,
      target.slice(0, dot),
      target.slice(dot + 1),
      request.params ?? {},
    );
  });

  const output: string[] = [];
  let failed = 0;
  settled.forEach((entry, index) => {
    if (entry.status === 'fulfilled') {
      const { isError, text, attachments } = entry.value;
      // Collected in line order, not completion order: images reach the model
      // in the same sequence the script asked for them.
      io.attachments?.push(...attachments);
      if (isError) failed += 1;
      output.push(
        JSON.stringify({
          line: index + 1,
          ok: !isError,
          text,
          attachments: attachments.map((attachment) => ({
            path: attachment.path,
            mimeType: attachment.mimeType,
          })),
        }),
      );
    } else {
      failed += 1;
      output.push(
        JSON.stringify({
          line: index + 1,
          ok: false,
          error: entry.reason instanceof Error ? entry.reason.message : String(entry.reason),
        }),
      );
    }
  });

  return {
    stdout: `${output.join('\n')}\n`,
    stderr: failed > 0 ? `${failed} of ${lines.length} call(s) failed\n` : '',
    exitCode: failed > 0 ? 1 : 0,
  };
}

/**
 * Run one `mcp` invocation.
 *
 * A bad subcommand, bad JSON or a tool error is a normal result with a non-zero
 * exit code: the model reads stderr and adapts, exactly as it would with `grep`.
 */
export async function runMcpCli(args: string[], io: McpCliIo): Promise<ExecResult> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    return help();
  }
  const gateway = io.gateway;

  if (subcommand === 'list' || subcommand === 'servers') {
    const servers = gateway.listServers();
    const toolNames = (server: ToolServerSummary): string[] =>
      gateway.listTools(server.id).map((tool) => tool.name);

    if (rest.includes('--json')) {
      // Keep the historical field name (`tools` as a count) so a script that
      // parsed this before the gateway existed keeps working; a page server adds
      // its identity and the callable names.
      const payload = servers.map((server: ToolServerSummary) => ({
        id: server.id,
        name: server.name,
        status: server.status,
        enabled: server.enabled,
        builtin: server.builtin,
        tools: server.toolCount,
        ...(server.page ? { page: server.page, toolNames: toolNames(server) } : {}),
        ...(server.error ? { error: server.error } : {}),
      }));
      return {
        stdout: JSON.stringify(payload, null, 2) + '\n',
        stderr: '',
        exitCode: 0,
      };
    }

    const rows: string[] = [];
    for (const server of servers) {
      rows.push(
        `${server.id.padEnd(20)} ${server.status.padEnd(14)} ${String(server.toolCount).padStart(3)}  ${server.name}`,
      );
      // Status alone cannot tell "not connected yet" from "cannot connect, and
      // here is why". A real report of a missing extension stalled on that
      // ambiguity, so the reason travels with the row instead of only in --json.
      if (server.error && server.status !== 'connected') rows.push(`  ${firstLine(server.error)}`);
      const page = pageLine(server);
      if (!page) continue;
      rows.push(page);
      const names = toolNames(server);
      if (names.length > 0) rows.push(`  ${names.join(', ')}`);
    }
    return { stdout: `${rows.join('\n')}\n`, stderr: '', exitCode: 0 };
  }

  if (subcommand === 'find' || subcommand === 'search') {
    const query = rest.filter((arg) => !arg.startsWith('-')).join(' ').trim();
    if (!query) return { stdout: '', stderr: 'mcp find: expected a keyword\n', exitCode: 2 };
    const matches = findTools(gateway, query);
    if (matches.length === 0) {
      return {
        stdout: '',
        stderr: `mcp find: no tool matches "${query}" (try: mcp list)\n`,
        exitCode: 1,
      };
    }
    if (rest.includes('--json')) {
      return { stdout: JSON.stringify(matches, null, 2) + '\n', stderr: '', exitCode: 0 };
    }
    const rows = matches.map(
      (match) => `${`${match.server}.${match.name}`.padEnd(42)} ${firstLine(match.description)}`,
    );
    return { stdout: `${rows.join('\n')}\n`, stderr: '', exitCode: 0 };
  }

  if (subcommand === 'tools') {
    const query = rest.find((arg) => !arg.startsWith('-'));
    if (!query) return { stdout: '', stderr: 'mcp tools: expected a server\n', exitCode: 2 };
    let server: ToolServerSummary;
    try {
      server = gateway.resolveServer(query);
    } catch (error) {
      return {
        stdout: '',
        stderr: `mcp tools: ${error instanceof Error ? error.message : String(error)}\n`,
        exitCode: 1,
      };
    }
    const tools = gateway.listTools(server.id);

    if (rest.includes('--json')) {
      return { stdout: JSON.stringify(tools, null, 2) + '\n', stderr: '', exitCode: 0 };
    }
    const header = pageLine(server);
    const rows = tools.map(
      (tool: ToolSummary) => `${tool.name.padEnd(34)} ${firstLine(tool.description)}`,
    );
    // Expanding a page server repeats which page it is: the id alone
    // (`webmcp:tab7`) is not enough to know what the tools operate on.
    const body = header ? `${header.trim()}\n\n${rows.join('\n')}` : rows.join('\n');
    return { stdout: `${body}\n`, stderr: '', exitCode: 0 };
  }

  if (subcommand === 'describe' || subcommand === 'schema') {
    const query = rest.find((arg) => !arg.startsWith('-'));
    if (!query) return { stdout: '', stderr: 'mcp describe: expected <server>.<tool>\n', exitCode: 2 };
    const dot = query.indexOf('.');
    if (dot <= 0) return { stdout: '', stderr: 'mcp describe: expected <server>.<tool>\n', exitCode: 2 };
    try {
      const server = gateway.resolveServer(query.slice(0, dot));
      const tool = gateway.resolveTool(server.id, query.slice(dot + 1));
      return { stdout: JSON.stringify(tool, null, 2) + '\n', stderr: '', exitCode: 0 };
    } catch (error) {
      return {
        stdout: '',
        stderr: `mcp describe: ${error instanceof Error ? error.message : String(error)}\n`,
        exitCode: 1,
      };
    }
  }

  if (subcommand === 'call') {
    return runCall(io, rest);
  }

  if (subcommand === 'batch') {
    return runBatch(io);
  }

  return {
    stdout: '',
    stderr: `mcp: unknown subcommand "${subcommand}" (try: mcp help)\n`,
    exitCode: 2,
  };
}
