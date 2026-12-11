/**
 * The `mcp` command's logic, independent of the shell that runs it.
 *
 * The command is a *discovery* interface, and discovery has to stay cheap for
 * the model:
 *
 *   mcp list
 *   mcp find <keyword>
 *   mcp tools <server>
 *   mcp describe <tool>
 *   mcp call <tool> '<json>' [--output path] [--quiet] [--raw] [--json] [--peek N]
 *
 * A tool is addressed by **its own name**. The name is the identity — the registry
 * refuses to expose two owners of one name, the capability index prints it, and
 * the tool's own server is a lookup, not something the model has to remember.
 * `<server>.<tool>` remains accepted, and is the only form that can settle a name
 * two servers share (WebMCP pages expose short names per tab), so a caller that
 * already knows the owner loses nothing.
 *
 * Tool schemas are never injected into the system prompt; `mcp describe` prints
 * the one the model needs, which keeps 31 built-ins plus every external server
 * from turning into tens of thousands of prompt tokens. Tool *names* are a
 * different budget and do get injected — see `lib/mcp/capability-index.ts`.
 *
 * Every resolution failure is written as a next step, not a verdict: a name under
 * the wrong server names the server that has it, an ambiguous name lists the
 * addresses that would work, and an unknown name names `mcp find`.
 *
 * What a call prints is the **tool's own text** — `--raw` is that same thing, and
 * `--json` is the only form that wraps it (`{content, isError}`, which is also
 * what `node`'s `tools.*` returns). That distinction used to be undocumented, and
 * a model that learned the envelope from its first `--json` call spent six steps
 * unwrapping data that had no envelope. `--peek N` exists for the other half of
 * that habit: reading the first N characters without `head -c` cutting a JSON
 * document in half.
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
  ToolUnavailableError,
  type NormalizedToolResult,
  type ToolGateway,
  type ToolServerSummary,
  type ToolSummary,
} from '@/lib/tools/gateway';
import { bytesFromBase64 } from '@/lib/shared/encoding';
import {
  findToolAcrossServers,
  suggestServers,
  type ToolOwner,
} from '@/lib/tools/resolve';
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
interface McpCliIo {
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
      '  mcp describe <tool>',
      '  mcp call <tool> [<json>] [--params <json>] [--output <path>] [--quiet] [--raw] [--json] [--peek <chars>]',
      '  mcp call <server>.<tool> [<json>] [--output <path>] [--quiet] [--raw] [--json] [--peek <chars>]',
      '  mcp call --server <id> --tool <name> [--params <json>]',
      '  mcp batch < <jsonl>',
      '',
      'Notes:',
      '  - A tool is addressed by its own name; `mcp describe <tool>` prints its return',
      '    shape and its schema.',
      '  - `<server>.<tool>` addresses a tool whose name two servers share (WebMCP pages).',
      "  - Output is the tool's own text (default, same as --raw). --json wraps it in",
      '    {content, isError} for debugging; node\'s tools.* return that same envelope.',
      '  - --peek <chars> prints the first N characters and says how many remain.',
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
  /** First N characters of the output instead of all of it. */
  peek?: number;
  raw: boolean;
  json: boolean;
  quiet: boolean;
  positional: string[];
}

/** Flags that only set a boolean; the switch below stays about arguments. */
const BOOLEAN_FLAGS: Readonly<Record<string, 'raw' | 'json' | 'quiet'>> = {
  '--raw': 'raw',
  '--json': 'json',
  '--quiet': 'quiet',
  '-q': 'quiet',
};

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
      case '--peek':
        parsed.peek = Number.parseInt(args[++i] ?? '', 10);
        break;
      case '--':
        parsed.positional.push(...args.slice(i + 1));
        i = args.length;
        break;
      default: {
        const flag = BOOLEAN_FLAGS[arg];
        if (flag) parsed[flag] = true;
        else parsed.positional.push(arg);
      }
    }
  }

  if (!parsed.server || !parsed.tool) applyPositionalTarget(parsed);
  if (!parsed.params && parsed.positional.length > 0) {
    parsed.params = parsed.positional.shift();
  }
  return parsed;
}

/**
 * Read the target out of the positional arguments.
 *
 * `<server>.<tool>` and a bare `<tool>` both land here; the dot is the only thing
 * that separates them, and tool names never contain one. The positional is only
 * consumed when it can be a target: `--tool page_read '{"tabId":7}'` already
 * names the tool, and the JSON that follows is its parameters.
 */
function applyPositionalTarget(parsed: CallArgs): void {
  const next = parsed.positional[0];
  if (next === undefined) return;
  const dot = next.indexOf('.');
  // A qualified address also names a server the flags left out.
  if (parsed.tool && !(dot > 0 && !parsed.server)) return;

  parsed.positional.shift();
  if (dot <= 0) {
    parsed.tool = parsed.tool ?? next;
    return;
  }
  parsed.server = parsed.server ?? next.slice(0, dot);
  parsed.tool = parsed.tool ?? next.slice(dot + 1);
}

/** One callable tool, after name resolution. */
interface CallTarget {
  server: string;
  tool: string;
}

/** A resolved target, or the sentence that replaces it. */
type TargetResolution = { target: CallTarget } | { failure: string };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Turn a target into the one server/tool pair that can execute it.
 *
 * Two addresses, one rule: a bare name is looked up across every server (the
 * common case, and what the prompt teaches), a qualified address is resolved
 * against the server it names. Every failure comes back as a sentence the model
 * can act on, because the alternative — `Available: <the wrong server's tools>` —
 * is what left it retrying `browser.page_read`.
 */
function resolveTarget(
  gateway: ToolGateway,
  serverQuery: string | undefined,
  toolQuery: string,
): TargetResolution {
  if (serverQuery === undefined) return resolveByToolName(gateway, toolQuery);

  let server: ToolServerSummary;
  try {
    server = gateway.resolveServer(serverQuery);
  } catch (error) {
    return { failure: serverFailure(gateway, serverQuery, error) };
  }

  try {
    const definition = gateway.resolveTool(server.id, toolQuery);
    return { target: { server: server.id, tool: definition.name } };
  } catch (error) {
    return { failure: toolElsewhere(gateway, server.id, toolQuery, error) };
  }
}

/** The bare-name path: the name is the identity, so no server has to be known. */
function resolveByToolName(gateway: ToolGateway, toolQuery: string): TargetResolution {
  const lookup = findToolAcrossServers(gateway, toolQuery);
  if (lookup.match) return { target: { server: lookup.match.server, tool: lookup.match.name } };
  if (lookup.matches.length > 1) return { failure: ambiguousTool(toolQuery, lookup.matches) };
  return { failure: unknownTool(toolQuery) };
}

/** The tool exists, just not under the server the caller named. */
function toolElsewhere(
  gateway: ToolGateway,
  serverId: string,
  toolQuery: string,
  error: unknown,
): string {
  // A tool this model cannot use is not "elsewhere": say why, instead of
  // sending the caller on a hunt for a name that does exist here.
  if (error instanceof ToolUnavailableError) return messageOf(error);
  const lookup = findToolAcrossServers(gateway, toolQuery);
  // Ambiguity *inside* the server that was named is `pickTool`'s own answer, and
  // it is more precise than a list of addresses the caller never asked about.
  if (lookup.matches.length > 1 && lookup.matches.every((match) => match.server === serverId)) {
    return messageOf(error);
  }
  if (lookup.match) {
    return (
      `${serverId} has no tool "${toolQuery}". It lives on ${lookup.match.server} — ` +
      `run: mcp call ${lookup.match.name} '<json>'`
    );
  }
  if (lookup.matches.length > 1) return ambiguousTool(toolQuery, lookup.matches);
  return unknownTool(toolQuery);
}

/** A name several servers offer: name every address that would work. */
function ambiguousTool(toolQuery: string, matches: readonly ToolOwner[]): string {
  const addresses = matches.map((match) => `${match.server}.${match.name}`).join(', ');
  return `"${toolQuery}" is offered by ${matches.length} servers (${addresses}) — address it as <server>.<tool>`;
}

/** A name nobody offers: the search is the one command that can place it. */
function unknownTool(toolQuery: string): string {
  return `no server has a tool named "${toolQuery}" (try: mcp find ${toolQuery})`;
}

/** `Unknown server "x". Available: …` plus the one id worth trying. */
function serverFailure(gateway: ToolGateway, query: string, error: unknown): string {
  const suggestion = suggestServers(gateway.listServers(), query)[0];
  const hint = suggestion ? ` Did you mean "${suggestion.id}"?` : '';
  return `${messageOf(error)}${hint}`;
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
  target: CallTarget,
  params: unknown,
): Promise<CallOutcome> {
  const result = await io.gateway.invoke(target.server, target.tool, params, {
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
    // Refusing to write text into a `.png` is right; discarding that text is
    // not. The caller asked for an image and got an explanation, which is
    // exactly what it needs to fix the call — so it goes next to the path it
    // named, where a `cat` can reach it.
    const textPath = `${parsed.output}.txt`;
    await writeOutput(io, textPath, outcome.text).catch(() => undefined);
    return {
      stdout: '',
      stderr:
        `mcp call: --output ${parsed.output} expects image bytes, but ` +
        `${parsed.server}.${parsed.tool} returned: ${firstLine(outcome.text) || '(no output)'}\n` +
        `mcp call: what it did return is in ${textPath}\n`,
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

/**
 * The first `limit` characters, counted in code points.
 *
 * `head -c` counts bytes and `slice()` counts UTF-16 units; either can cut a
 * character in half, and a cut JSON document is worse than no document because
 * it looks parseable.
 */
function clipChars(value: string, limit: number): { text: string; total: number } {
  const chars = Array.from(value);
  return { text: chars.slice(0, limit).join(''), total: chars.length };
}

/** stdout for one call: the MCP envelope, its first text part, or the rendered text. */
function renderCallOutput(parsed: CallArgs, outcome: CallOutcome): string {
  if (parsed.json) return JSON.stringify(outcome.content, null, 2) ?? '';
  if (parsed.raw) return outcome.content.content.find(isTextPart)?.text ?? outcome.text;
  return outcome.text;
}

/** A usage error: nothing was called, so nothing is reported as a tool failure. */
function usageError(message: string): ExecResult {
  return { stdout: '', stderr: `mcp call: ${message}\n`, exitCode: 2 };
}

/** `--peek` is one flag with two ways to be wrong. */
function peekFailure(parsed: CallArgs): ExecResult | undefined {
  if (parsed.peek === undefined) return undefined;
  if (!(parsed.peek > 0)) return usageError('--peek expects a positive number of characters');
  if (parsed.output) return usageError('--peek prints to stdout; use --peek or --output, not both');
  return undefined;
}

/**
 * Turn a finished call into the result the shell sees: error, file, peek, or the
 * whole thing. Split out of `runCall` so the argument handling and the output
 * modes are two readable pieces instead of one long ladder.
 */
async function finishCall(
  io: McpCliIo,
  parsed: CallArgs,
  target: CallTarget,
  outcome: CallOutcome,
): Promise<ExecResult> {
  const stdout = renderCallOutput(parsed, outcome);

  if (outcome.isError) {
    return { stdout: '', stderr: `${stdout || 'Tool returned an error.'}\n`, exitCode: 1 };
  }

  if (parsed.output) {
    const outputFailure = await writeCallOutput(
      io,
      { output: parsed.output, server: target.server, tool: target.tool },
      outcome,
    );
    if (outputFailure) return outputFailure;
  }

  if (parsed.peek !== undefined) {
    const peeked = clipChars(stdout, parsed.peek);
    const remaining = peeked.total - peeked.text.length;
    return {
      stdout: parsed.quiet || peeked.text.length === 0 ? '' : `${peeked.text}\n`,
      stderr:
        remaining > 0
          ? `mcp call: peeked ${peeked.text.length} of ${peeked.total} characters — ` +
            'rerun without --peek, or use --output <path>\n'
          : '',
      exitCode: 0,
    };
  }

  return {
    stdout: parsed.quiet || stdout.length === 0 ? '' : `${stdout}\n`,
    stderr: '',
    exitCode: 0,
  };
}

async function runCall(io: McpCliIo, args: string[]): Promise<ExecResult> {
  const parsed = parseCallArgs(args);
  if (!parsed.tool) return usageError('expected <tool> or <server>.<tool>');

  const invalid = peekFailure(parsed);
  if (invalid) return invalid;

  const resolved = resolveTarget(io.gateway, parsed.server, parsed.tool);
  if ('failure' in resolved) {
    return { stdout: '', stderr: `mcp call: ${resolved.failure}\n`, exitCode: 1 };
  }

  const stdinText = io.stdin.trim();
  const rawParams = parsed.params ?? (stdinText.length > 0 ? stdinText : '{}');
  let params: unknown;
  try {
    params = rawParams.length > 0 ? JSON.parse(rawParams) : {};
  } catch (error) {
    return usageError(`invalid JSON parameters: ${messageOf(error)}`);
  }

  try {
    const outcome = await callTool(io, resolved.target, params);

    // The shell tool reads this array after `exec()`; without it the image is
    // written to tmp/ but never reaches the model or the transcript.
    io.attachments?.push(...outcome.attachments);

    return await finishCall(io, parsed, resolved.target, outcome);
  } catch (error) {
    return { stdout: '', stderr: `mcp call: ${messageOf(error)}\n`, exitCode: 1 };
  }
}

/** One `mcp batch` line's address: `target` wins over the explicit pair. */
function parseBatchTarget(request: {
  server?: string;
  tool?: string;
  target?: string;
}): { server?: string; tool?: string } {
  if (request.target === undefined) {
    return {
      ...(request.server ? { server: request.server } : {}),
      ...(request.tool ? { tool: request.tool } : {}),
    };
  }
  const dot = request.target.indexOf('.');
  return dot <= 0
    ? { tool: request.target }
    : { server: request.target.slice(0, dot), tool: request.target.slice(dot + 1) };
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
      throw new Error(`line ${index + 1}: invalid JSON: ${messageOf(error)}`);
    }
    const address = parseBatchTarget(request);
    if (!address.tool) {
      throw new Error(`line ${index + 1}: expected {server, tool, params} or {target, params}`);
    }
    const resolved = resolveTarget(io.gateway, address.server, address.tool);
    if ('failure' in resolved) throw new Error(`line ${index + 1}: ${resolved.failure}`);
    return callTool(io, resolved.target, request.params ?? {});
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

/** `mcp tools <server>`: the one subcommand that still needs a server. */
function runTools(gateway: ToolGateway, rest: string[]): ExecResult {
  const query = rest.find((arg) => !arg.startsWith('-'));
  if (!query) return { stdout: '', stderr: 'mcp tools: expected a server\n', exitCode: 2 };

  let server: ToolServerSummary;
  try {
    server = gateway.resolveServer(query);
  } catch (error) {
    return {
      stdout: '',
      stderr: `mcp tools: ${serverFailure(gateway, query, error)}\n`,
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

/**
 * `mcp describe <tool>` — the schema of the one tool the caller is about to call.
 *
 * Accepts the bare name and the qualified address: the schema is identical either
 * way, and a caller that remembers `page_read` but not its server should not have
 * to find the server first — that detour is what a failed call turns into.
 */
function runDescribe(gateway: ToolGateway, rest: string[]): ExecResult {
  const query = rest.find((arg) => !arg.startsWith('-'));
  if (!query) return { stdout: '', stderr: 'mcp describe: expected <tool>\n', exitCode: 2 };

  const dot = query.indexOf('.');
  const resolved = resolveTarget(
    gateway,
    dot > 0 ? query.slice(0, dot) : undefined,
    dot > 0 ? query.slice(dot + 1) : query,
  );
  if ('failure' in resolved) {
    return { stdout: '', stderr: `mcp describe: ${resolved.failure}\n`, exitCode: 1 };
  }

  const tool = gateway.resolveTool(resolved.target.server, resolved.target.tool);
  return { stdout: JSON.stringify(tool, null, 2) + '\n', stderr: '', exitCode: 0 };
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

  if (subcommand === 'tools') return runTools(gateway, rest);

  if (subcommand === 'describe' || subcommand === 'schema') return runDescribe(gateway, rest);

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
