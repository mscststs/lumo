/**
 * The commands that only read and format: `file`, `column`, `tree`, `strings`
 * and `html-to-markdown`.
 *
 * They have nothing to do with the Linux backend's policy or its bridges to the
 * extension — they are the browser-side implementations just-bash already ships,
 * reused here because the image has neither binutils nor a Markdown converter and
 * because their output is what the shell tests and the model expect. Keeping them
 * in `commands.ts` made that file two modules in one: a policy/registration file
 * and a text-formatting library.
 *
 * All of them resolve paths through `ctx.fs`, which is the library view (see
 * `libraryView` in `commands.ts`): `file notes.md` works, `file /etc/hostname`
 * does not, exactly like just-bash's VFS.
 */

import type { ExecResult, ResolvedCommandContext } from 'just-bash/browser';
import TurndownService from 'turndown';
import { latin1FromBytes, textFromBytes } from '@/lib/shared/encoding';

// ---------------------------------------------------------------------------
// file(1)
// ---------------------------------------------------------------------------

function describeBytes(name: string, bytes: Uint8Array): string {
  if (bytes.length === 0) return 'empty';
  const head = bytes.subarray(0, 8);
  const hex = [...head].map((value) => value.toString(16).padStart(2, '0')).join('');
  if (hex.startsWith('89504e47')) return 'PNG image data';
  if (hex.startsWith('ffd8ff')) return 'JPEG image data';
  if (hex.startsWith('47494638')) return 'GIF image data';
  if (hex.startsWith('25504446')) return 'PDF document';
  if (hex.startsWith('504b0304')) return 'Zip archive data';
  if (hex.startsWith('1f8b')) return 'gzip compressed data';
  if (hex.startsWith('7f454c46')) return 'ELF executable';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'PC bitmap';

  let text = true;
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192));
  for (const byte of sample) {
    if (byte === 0) {
      text = false;
      break;
    }
    if (byte < 9 || (byte > 13 && byte < 32)) {
      text = false;
      break;
    }
  }
  if (!text) return 'data';

  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, 8192));
  } catch {
    return 'ISO-8859 text';
  }
  const lower = name.toLowerCase();
  if (lower.endsWith('.json') || /^[\s]*[[{]/.test(decoded)) return 'JSON text data';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'Markdown document';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'HTML document';
  if (lower.endsWith('.csv')) return 'CSV text';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'YAML text';
  // eslint-disable-next-line no-control-regex
  const ascii = /^[\x09\x0a\x0d\x20-\x7e]*$/.test(decoded);
  return ascii ? 'ASCII text' : 'UTF-8 Unicode text';
}

export async function runFile(
  args: readonly string[],
  ctx: ResolvedCommandContext,
  stdin: Uint8Array,
): Promise<ExecResult> {
  const targets = args.filter((arg) => !arg.startsWith('-'));
  if (targets.length === 0) targets.push('-');
  const lines: string[] = [];
  let failed = false;
  for (const target of targets) {
    try {
      const bytes =
        target === '-'
          ? stdin
          : await ctx.fs.readFileBuffer(ctx.fs.resolvePath(ctx.cwd, target));
      lines.push(`${target}: ${describeBytes(target, bytes)}`);
    } catch (error) {
      failed = true;
      lines.push(`${target}: cannot open (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return {
    stdout: `${lines.join('\n')}\n`,
    stderr: '',
    exitCode: failed ? 1 : 0,
  };
}

// ---------------------------------------------------------------------------
// column(1)
// ---------------------------------------------------------------------------

async function readText(
  args: readonly string[],
  ctx: ResolvedCommandContext,
  stdin: Uint8Array,
): Promise<string> {
  const files = args.filter((arg) => !arg.startsWith('-'));
  if (files.length === 0) return textFromBytes(stdin);
  let out = '';
  for (const file of files) {
    out += await ctx.fs.readFile(ctx.fs.resolvePath(ctx.cwd, file));
  }
  return out;
}

export async function runColumn(
  args: readonly string[],
  ctx: ResolvedCommandContext,
  stdin: Uint8Array,
): Promise<ExecResult> {
  let separator: string | RegExp = /\s+/;
  let outputSeparator = '  ';
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '-s' && args[i + 1] !== undefined) separator = args[++i]!;
    else if (arg.startsWith('-s') && arg.length > 2) separator = arg.slice(2);
    else if (arg === '-o' && args[i + 1] !== undefined) outputSeparator = args[++i]!;
    else if (arg.startsWith('-o') && arg.length > 2) outputSeparator = arg.slice(2);
  }
  const text = await readText(args, ctx, stdin);
  const rows = text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split(separator));
  if (rows.length === 0) return { stdout: '', stderr: '', exitCode: 0 };
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, cell.length);
    });
  }
  const rendered = rows
    .map((row) =>
      row
        .map((cell, index) =>
          index === row.length - 1 ? cell : cell.padEnd(widths[index] ?? cell.length),
        )
        .join(outputSeparator)
        .trimEnd(),
    )
    .join('\n');
  return { stdout: `${rendered}\n`, stderr: '', exitCode: 0 };
}

// ---------------------------------------------------------------------------
// tree(1) — ASCII output, the shape the shell tests and the model expect
// ---------------------------------------------------------------------------

export async function runTree(args: readonly string[], ctx: ResolvedCommandContext): Promise<ExecResult> {
  let root = '.';
  let maxDepth = Number.POSITIVE_INFINITY;
  let showHidden = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '-L' && args[i + 1] !== undefined) maxDepth = Number(args[++i]);
    else if (arg.startsWith('-L') && arg.length > 2) maxDepth = Number(arg.slice(2));
    else if (arg === '-a') showHidden = true;
    else if (!arg.startsWith('-')) root = arg;
  }
  const absolute = ctx.fs.resolvePath(ctx.cwd, root);
  const stat = await ctx.fs.stat(absolute);
  const label = root;
  const lines: string[] = [label];
  let directories = 0;
  let files = 0;

  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth >= maxDepth) return;
    const names = await ctx.fs.readdir(dir);
    const entries = (
      await Promise.all(
        names.map(async (name) => {
          const child = `${dir}/${name}`.replace(/\/+/g, '/');
          const childStat = await ctx.fs.stat(child);
          return { name, isDirectory: childStat.isDirectory };
        }),
      )
    )
      .filter((entry) => showHidden || !entry.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const last = i === entries.length - 1;
      lines.push(`${prefix}${last ? '`-- ' : '|-- '}${entry.name}`);
      if (entry.isDirectory) {
        directories += 1;
        await walk(`${dir}/${entry.name}`.replace(/\/+/g, '/'), `${prefix}${last ? '    ' : '|   '}`, depth + 1);
      } else {
        files += 1;
      }
    }
  };

  if (stat.isDirectory) await walk(absolute, '', 0);
  if (!args.includes('--noreport')) {
    lines.push('', `${directories} director${directories === 1 ? 'y' : 'ies'}, ${files} file${files === 1 ? '' : 's'}`);
  }
  return { stdout: `${lines.join('\n')}\n`, stderr: '', exitCode: 0 };
}

// ---------------------------------------------------------------------------
// strings(1) — just-bash ships one; binutils is not installed in the image.
// ---------------------------------------------------------------------------

export async function runStrings(
  args: readonly string[],
  ctx: ResolvedCommandContext,
  stdin: Uint8Array,
): Promise<ExecResult> {
  let min = 4;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '-n' && args[i + 1] !== undefined) min = Number(args[++i]);
    else if (arg.startsWith('-n') && arg.length > 2) min = Number(arg.slice(2));
  }
  min = Number.isFinite(min) && min > 0 ? Math.floor(min) : 4;
  const files = args.filter((arg) => !arg.startsWith('-'));
  let bytes: Uint8Array;
  if (files.length === 0) {
    bytes = stdin;
  } else {
    const chunks: Uint8Array[] = [];
    for (const file of files) {
      chunks.push(await ctx.fs.readFileBuffer(ctx.fs.resolvePath(ctx.cwd, file)));
    }
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
  }
  const text = latin1FromBytes(bytes);
  const matches = text.match(new RegExp(`[\\x20-\\x7e]{${min},}`, 'g')) ?? [];
  return {
    stdout: matches.length > 0 ? `${matches.join('\n')}\n` : '',
    stderr: '',
    exitCode: 0,
  };
}

// ---------------------------------------------------------------------------
// html-to-markdown
// ---------------------------------------------------------------------------

export async function runHtmlToMarkdown(
  args: readonly string[],
  ctx: ResolvedCommandContext,
  stdin: Uint8Array,
): Promise<ExecResult> {
  const html = await readText(args, ctx, stdin);
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  return { stdout: `${turndown.turndown(html).trim()}\n`, stderr: '', exitCode: 0 };
}
