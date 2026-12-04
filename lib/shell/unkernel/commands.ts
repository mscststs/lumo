/**
 * Host commands for the Linux backend.
 *
 * The guest has no network, and it is a stock Debian image without Lumo's
 * browser-only helpers. Everything that needs either the extension's identity
 * (`fetch`), Lumo's file library, or one of the existing just-bash command
 * implementations is registered here as a host command: each name becomes
 * `/run/kw/bin/<name>`, ahead of the system PATH, so a script's `curl` and
 * `node` keep the same behaviour as the shipped shell.
 *
 * The separations that matter:
 *
 *  - real Linux commands stay real (`tar`, `unzip`, `grep`, `sed`, `jq`, ...);
 *  - Lumo's `node`/`yq`/`mcp`/`zip` implementations are reused through the
 *    context bridge instead of being re-implemented;
 *  - writing commands invalidate the guest's caches before the next command in
 *    the same script (`afterWrite`), so `node -e 'fs.writeFileSync(...)'` then
 *    `cat` sees the file.
 */

import type { ExecResult, ResolvedCommandContext } from 'just-bash/browser';
import TurndownService from 'turndown';
import { bytesFromLatin1, latin1FromBytes, textFromBytes } from '@/lib/encoding';
import type { ToolGateway } from '@/lib/tools/gateway';
import type { ShellAttachment } from '../images';
import { isVirtualVfsPath, type LumoFileSystem } from '../vfs';
import { createArchiveCommands } from '../archive-command';
import { runMcpCli } from '../mcp-cli';
import { createNodeCommand } from '../node-command';
import { createYqCommand } from '../yq-command';
import { runCurl, runWget } from './curl';
import { createBridgeContext } from './context-bridge';
import type { UnkernelVfs } from './vfs-adapter';
import type { GuestKernel, HostCommand, HostCommandContext } from './types';

export interface CommandSnapshot {
  conversationId?: string;
  gateway: ToolGateway;
  attachments: ShellAttachment[];
  signal?: AbortSignal;
  kernel: GuestKernel;
  vfs: UnkernelVfs;
  exec: (command: string, options: { cwd?: string; env?: Record<string, string> }) => Promise<ExecResult>;
}

export interface CommandHostDeps {
  /** The execution currently driving the VM; null outside one. */
  current(): CommandSnapshot | null;
  /** Drop the guest's caches because a host command mutated the library. */
  invalidate(): Promise<void>;
  /** Guest path -> library path (`/home/lumo/x` -> `/x`, `/tmp` -> `/tmp`). */
  toStorageCwd(guestCwd: string): string;
}

/**
 * Commands the Linux backend refuses by policy.
 *
 * The guest has no network device, so none of these can reach a registry or a
 * host; but `apt` waits about eleven seconds on DNS before it says so, and a
 * package manager that "sort of works" invites scripts to try. The same names
 * are also stubbed at their distro paths during boot, so an absolute path fails
 * the same way.
 */
const PACKAGE_MANAGERS = [
  'apt',
  'apt-get',
  'aptitude',
  'apt-key',
  'add-apt-repository',
  'apk',
  'yum',
  'dnf',
  'pacman',
  'snap',
  'flatpak',
  'pip',
  'pip3',
  'pipx',
  'npm',
  'npx',
  'corepack',
  'yarn',
  'pnpm',
  'bun',
  'bunx',
  'uv',
  'uvx',
  'gem',
  'go',
  'cargo',
  'rustup',
  'conda',
  'mamba',
];

const NETWORK_CLIENTS = [
  'ssh',
  'scp',
  'sftp',
  'telnet',
  'nc',
  'netcat',
  'ncat',
  'socat',
  'ftp',
  'rsync',
  'ping',
  'ping6',
  'traceroute',
  'tracepath',
  'dig',
  'nslookup',
  'host',
  'whois',
  'smbclient',
];

const DPKG_INSTALL_FLAGS = new Set([
  '-i',
  '--install',
  '--unpack',
  '--configure',
  '--remove',
  '-r',
  '--purge',
  '--triggers-only',
  '--set-selections',
  '--clear-selections',
]);

function blockedCommand(name: string, kind: 'package' | 'network'): HostCommand {
  return async (host) => {
    const writer = host.stderr.getWriter();
    try {
      await writer.write(
        kind === 'package'
          ? `${name}: package installation is disabled in the Linux shell. Use the preinstalled tools, or fetch files with curl and work on them in the library.\n`
          : `${name}: direct network clients are disabled. Use curl, wget, node fetch, or mcp.\n`,
      );
    } finally {
      writer.releaseLock();
    }
    return { exitCode: 1 };
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const WRITE_METHODS = new Set([
  'writeFile',
  'appendFile',
  'rm',
  'mv',
  'cp',
  'mkdir',
  'chmod',
  'utimes',
  'createExclusive',
]);

const HIDDEN_READ_METHODS = new Set([
  'stat',
  'lstat',
  'exists',
  'readFile',
  'readFileBytes',
  'readFileBuffer',
]);

function hidden(path: unknown): boolean {
  return typeof path === 'string' && isVirtualVfsPath(path);
}

/**
 * The library as the Linux backend must see it.
 *
 * Two concerns share one proxy:
 *
 *  - **Writes** are reported. just-bash commands write through `ctx.fs`
 *    directly (zip, node's fs, yq -i, `mcp --output`, `curl -o`), so the mount
 *    adapter's open-handle tracking never sees them; marking dirty lets the host
 *    drop the guest's cache before the next command in the script.
 *  - **The shell's synthetic nodes are hidden.** `/dev`, `/etc` and `/proc` only
 *    exist for the just-bash VFS; the Linux guest has real ones, and treating the
 *    synthetic copies as user files would put a fake `dev/null` in the library.
 */
function libraryView(fs: LumoFileSystem, onWrite: () => void): LumoFileSystem {
  const deny = (path: string): never => {
    const error = new Error(`ENOENT: no such file or directory, '${path}'`) as Error & {
      code?: string;
    };
    error.code = 'ENOENT';
    throw error;
  };
  return new Proxy(fs, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      const bound = value.bind(target) as (...args: unknown[]) => unknown;
      if (typeof property !== 'string') return bound;

      if (WRITE_METHODS.has(property)) {
        return (...args: unknown[]) => {
          if (hidden(args[0]) || hidden(args[1])) deny(String(args[0]));
          onWrite();
          return bound(...args);
        };
      }
      if (HIDDEN_READ_METHODS.has(property)) {
        return (...args: unknown[]) => {
          if (hidden(args[0])) deny(String(args[0]));
          return bound(...args);
        };
      }
      if (property === 'readdir') {
        return async (path: string) => {
          if (hidden(path)) deny(path);
          const names = (await bound(path)) as string[];
          return names.filter((name) => !isVirtualVfsPath(`${path.replace(/\/$/, '')}/${name}`));
        };
      }
      if (property === 'readdirWithFileTypes') {
        return async (path: string) => {
          if (hidden(path)) deny(path);
          const entries = (await bound(path)) as Array<{ name: string }>;
          return entries.filter(
            (entry) => !isVirtualVfsPath(`${path.replace(/\/$/, '')}/${entry.name}`),
          );
        };
      }
      return bound;
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.length;
    }
  }
  reader.releaseLock();
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function writeAll(
  stream: WritableStream<Uint8Array | string>,
  value: string,
  kind: 'text' | 'bytes',
): Promise<void> {
  const writer = stream.getWriter();
  try {
    await writer.write(kind === 'bytes' ? bytesFromLatin1(value) : value);
  } finally {
    writer.releaseLock();
  }
}

/** Build the host command table and bind it to the current execution. */
export function createHostCommands(deps: CommandHostDeps): Record<string, HostCommand> {
  const adapt = (
    run: (
      args: readonly string[],
      ctx: ResolvedCommandContext,
      snapshot: CommandSnapshot,
      stdin: Uint8Array,
    ) => Promise<ExecResult>,
  ): HostCommand => {
    return async (host: HostCommandContext) => {
      const snapshot = deps.current();
      if (!snapshot) return { exitCode: 1 };
      const stdin = await readAll(host.stdin);
      const fs = libraryView(snapshot.vfs.current(), () => snapshot.vfs.touch());
      const ctx = createBridgeContext({
        host,
        fs,
        cwd: deps.toStorageCwd(host.cwd),
        stdin,
        exec: snapshot.exec,
        signal: snapshot.signal ?? host.signal,
      });
      const result = await run(host.args, ctx, snapshot, stdin);
      if (result.stdout) await writeAll(host.stdout, result.stdout, result.stdoutKind === 'bytes' ? 'bytes' : 'text');
      if (result.stderr) await writeAll(host.stderr, result.stderr, 'text');
      // A command that wrote through the adapter (node's fs, zip, curl -o,
      // mcp --output) must not leave the guest reading a cached copy.
      if (snapshot.vfs.consumeDirty()) await deps.invalidate();
      return { exitCode: result.exitCode };
    };
  };

  const node = adapt(async (args, ctx, snapshot) => {
    const command = createNodeCommand({
      ...(snapshot.conversationId ? { conversationId: snapshot.conversationId } : {}),
      gateway: snapshot.gateway,
      attachments: snapshot.attachments,
      // The guest is an aarch64 Debian machine; Node's shim should not claim
      // the browser's x64 while `uname -m` says otherwise.
      arch: 'arm64',
      sysinfo: {
        arch: 'arm64',
        homedir: '/home/lumo',
        tmpdir: '/tmp',
        username: 'root',
        hostname: 'lumo',
        cpus: 1,
        totalmem: 256 * 1024 ** 2,
        freemem: 128 * 1024 ** 2,
      },
    });
    return command.execute([...args], ctx);
  });

  const mcp = adapt(async (args, ctx, snapshot, stdin) => {
    return runMcpCli([...args], {
      gateway: snapshot.gateway,
      fs: libraryView(snapshot.vfs.current(), () => snapshot.vfs.touch()) as unknown as Parameters<
        typeof runMcpCli
      >[1]['fs'],
      cwd: ctx.cwd,
      stdin: textFromBytes(stdin),
      ...(snapshot.conversationId ? { conversationId: snapshot.conversationId } : {}),
      ...(snapshot.signal ? { signal: snapshot.signal } : {}),
      attachments: snapshot.attachments,
    });
  });

  const yq = adapt(async (args, ctx) => createYqCommand().execute([...args], ctx));

  const zipCommand = createArchiveCommands().find((command) => command.name === 'zip') ?? null;
  const zip = adapt(async (args, ctx) => {
    const command = zipCommand;
    if (!command) return { stdout: '', stderr: 'zip: not available\n', exitCode: 127 };
    return command.execute([...args], ctx);
  });

  const curl = adapt((args, ctx, _snapshot, stdin) => runCurl(args, ctx, stdin));
  const wget = adapt((args, ctx, _snapshot, stdin) => runWget(args, ctx, stdin));
  const file = adapt((args, ctx, _snapshot, stdin) => runFile(args, ctx, stdin));
  const column = adapt((args, ctx, _snapshot, stdin) => runColumn(args, ctx, stdin));
  const tree = adapt((args, ctx) => runTree(args, ctx));
  const htmlToMarkdown = adapt((args, ctx, _snapshot, stdin) =>
    runHtmlToMarkdown(args, ctx, stdin),
  );
  const strings = adapt((args, ctx, _snapshot, stdin) => runStrings(args, ctx, stdin));

  /**
   * `dpkg` stays available for queries (`-l`, `-L`, `-s`) but cannot install or
   * remove. The real binary is reached by absolute path, so this wrapper does
   * not recurse into itself.
   */
  const dpkg: HostCommand = async (host) => {
    const args = [...host.args];
    if (args.some((arg) => DPKG_INSTALL_FLAGS.has(arg))) {
      const writer = host.stderr.getWriter();
      try {
        await writer.write(
          'dpkg: package installation is disabled in the Linux shell. Use the preinstalled tools.\n',
        );
      } finally {
        writer.releaseLock();
      }
      return { exitCode: 1 };
    }
    const snapshot = deps.current();
    if (!snapshot) return { exitCode: 1 };
    // The boot policy moves the real binary aside so `/usr/bin/dpkg -i` cannot
    // bypass this wrapper; fall back for an older host that did not move it.
    const quoted = args.map(shellQuote).join(' ');
    const result = await snapshot.exec(
      `if [ -x /usr/bin/dpkg.lumo-real ]; then /usr/bin/dpkg.lumo-real ${quoted}; else /usr/bin/dpkg ${quoted}; fi`,
      { cwd: '/' },
    );
    if (result.stdout) await writeAll(host.stdout, result.stdout, 'text');
    if (result.stderr) await writeAll(host.stderr, result.stderr, 'text');
    return { exitCode: result.exitCode };
  };

  const commands: Record<string, HostCommand> = {
    node,
    mcp,
    yq,
    zip,
    dpkg,
    curl,
    wget,
    file,
    column,
    tree,
    strings,
    'html-to-markdown': htmlToMarkdown,
  };
  for (const name of PACKAGE_MANAGERS) commands[name] = blockedCommand(name, 'package');
  for (const name of NETWORK_CLIENTS) commands[name] = blockedCommand(name, 'network');
  return commands;
}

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

async function runFile(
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

async function runColumn(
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

async function runTree(args: readonly string[], ctx: ResolvedCommandContext): Promise<ExecResult> {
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

async function runStrings(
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

async function runHtmlToMarkdown(
  args: readonly string[],
  ctx: ResolvedCommandContext,
  stdin: Uint8Array,
): Promise<ExecResult> {
  const html = await readText(args, ctx, stdin);
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  return { stdout: `${turndown.turndown(html).trim()}\n`, stderr: '', exitCode: 0 };
}

