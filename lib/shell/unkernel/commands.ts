/**
 * Host commands for the Linux backend.
 *
 * The guest has no network, and it is a stock Alpine image without Lumo's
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
import { bytesFromLatin1, textFromBytes } from '@/lib/shared/encoding';
import type { ToolGateway } from '@/lib/tools/gateway';
import type { ShellAttachment } from '../images';
import type { LumoFileSystem } from '../vfs';
import { createArchiveCommands } from '../archive-command';
import { runMcpCli } from '../mcp-cli';
import { createNodeCommand } from '../node-command';
import { createYqCommand } from '../yq-command';
import { GUEST_PACKAGE_MANAGER } from './constants';
import { libraryView } from './library-view';
import { runCurl, runWget } from './curl';
import { createBridgeContext } from './context-bridge';
import type { UnkernelVfs } from './vfs-adapter';
import {
  runColumn,
  runFile,
  runHtmlToMarkdown,
  runStrings,
  runTree,
} from './view-commands';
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
 * host; but a package manager would still sit on DNS before saying so, and one
 * that "sort of works" invites scripts to try. These names are therefore shadowed
 * on `PATH` even though Alpine does not ship most of them: the habit (`apt-get
 * install`) should get the policy message, not "command not found". Only the
 * manager the image actually has (`apk`) is also stubbed at its absolute path —
 * there is no `/usr/bin/apt` to stub.
 */
const PACKAGE_MANAGERS = [
  'apt',
  'apt-get',
  'aptitude',
  'apt-key',
  'add-apt-repository',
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

/**
 * `apk` subcommands that only read.
 *
 * The image has no `/etc/apk/repositories` (see `pins.alpine.remove`), which is
 * what keeps these from reaching for a network: with a repositories file, even
 * `apk info` spends ~5 s on DNS and prints a warning to stderr before answering
 * from its local database. Without one they answer instantly from
 * `/lib/apk/db/installed`, and `search` says so honestly (empty).
 */
const APK_QUERY_SUBCOMMANDS = new Set([
  'info',
  'list',
  'search',
  'policy',
  'stats',
  'version',
  'dot',
  'audit',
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
      // The guest is an aarch64 Alpine machine; Node's shim should not claim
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
   * `apk` answers queries and refuses everything else.
   *
   * Unlike the Debian image, Alpine keeps its package manager: `apk info`
   * and `apk list --installed` are how a script (or the model) finds out what the
   * machine actually has, and a `dpkg -l`-style inventory is worth the apk binary
   * (`libssl`/`libcrypto` are already in the image for `coreutils`' hashes).
   * Anything that would touch a repository is blocked here rather than left to
   * fail on a DNS timeout: there is no network device, and a package manager that
   * "sort of works" invites scripts to try.
   *
   * The real binary is reached by absolute path, so this wrapper does not recurse
   * into itself, and the query subcommands are an allow list rather than a deny
   * list — apk gains subcommands, and a new one must not become a write path by
   * default.
   */
  const apk: HostCommand = async (host) => {
    const args = [...host.args];
    const subcommand = args[0];
    if (!subcommand || !APK_QUERY_SUBCOMMANDS.has(subcommand)) {
      const writer = host.stderr.getWriter();
      try {
        await writer.write(
          'apk: package installation is disabled in the Linux shell. Use the preinstalled tools.\n',
        );
      } finally {
        writer.releaseLock();
      }
      return { exitCode: 1 };
    }
    const snapshot = deps.current();
    if (!snapshot) return { exitCode: 1 };
    // The boot policy moves the real binary aside so `/sbin/apk add` cannot
    // bypass this wrapper; fall back for an older host that did not move it.
    const quoted = args.map(shellQuote).join(' ');
    const real = `${GUEST_PACKAGE_MANAGER.path}.lumo-real`;
    const binary = GUEST_PACKAGE_MANAGER.path;
    const result = await snapshot.exec(
      `if [ -x ${real} ]; then ${real} ${quoted}; else ${binary} ${quoted}; fi`,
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
    apk,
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
