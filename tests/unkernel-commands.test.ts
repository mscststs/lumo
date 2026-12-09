/**
 * Host commands for the Linux backend, exercised without a VM.
 *
 * The bridge's job is to make just-bash command implementations run against a
 * guest process: stdin becomes a latin1 byte string, the cwd becomes a library
 * path, and writes trigger a cache invalidation. These tests drive each command
 * through a real `HostCommandContext` shape (web streams) so a regression in the
 * bridge fails here instead of only inside a booted kernel.
 */

import 'fake-indexeddb/auto';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileStorage } from '@/lib/files/storage';
import { LumoFileSystem } from '@/lib/shell/vfs';
import type { ToolGateway } from '@/lib/tools/gateway';
import { createHostCommands, type CommandSnapshot } from '@/lib/shell/unkernel/commands';
import type { UnkernelVfs } from '@/lib/shell/unkernel/vfs-adapter';
import { UnkernelVfs as Vfs } from '@/lib/shell/unkernel/vfs-adapter';
import type { HostCommand, HostCommandContext } from '@/lib/shell/unkernel/types';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Harness {
  ctx: HostCommandContext;
  stdout(): string;
  stderr(): string;
}

function hostContext(
  name: string,
  args: string[],
  options: { stdin?: string; env?: Record<string, string>; cwd?: string } = {},
): Harness {
  const out: Uint8Array[] = [];
  const err: Uint8Array[] = [];
  const sink = (chunks: Uint8Array[]) =>
    new WritableStream<Uint8Array | string>({
      write(chunk) {
        chunks.push(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      },
    });
  const stdin = new ReadableStream<Uint8Array>({
    start(controller) {
      if (options.stdin) controller.enqueue(encoder.encode(options.stdin));
      controller.close();
    },
  });
  const ctx: HostCommandContext = {
    name,
    args,
    env: options.env ?? { HOME: '/home/lumo', PATH: '/usr/bin:/bin' },
    cwd: options.cwd ?? '/home/lumo',
    pid: 42,
    uid: 0,
    gid: 0,
    stdin,
    stdout: sink(out),
    stderr: sink(err),
    signal: new AbortController().signal,
  };
  return {
    ctx,
    stdout: () => decoder.decode(concat(out)),
    stderr: () => decoder.decode(concat(err)),
  };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

const gateway: ToolGateway = {
  listServers: () => [
    {
      id: 'srv',
      name: 'Server',
      status: 'connected',
      enabled: true,
      builtin: true,
      toolCount: 1,
    },
  ],
  listTools: () => [{ name: 'echo', description: 'echo input', inputSchema: { type: 'object' } }],
  resolveServer: () => ({
    id: 'srv',
    name: 'Server',
    status: 'connected',
    enabled: true,
    builtin: true,
    toolCount: 1,
  }),
  resolveTool: () => ({ name: 'echo', description: 'echo input', inputSchema: { type: 'object' } }),
  invoke: async () => ({
    content: [{ type: 'text', text: 'called' }],
    isError: false,
  }),
};

let vfs: UnkernelVfs;
let commands: Record<string, HostCommand>;
let invalidations = 0;
let lastExec = '';
let server: Server;
let baseUrl = '';

async function run(name: string, args: string[], options: Parameters<typeof hostContext>[2] = {}) {
  const harness = hostContext(name, args, options);
  await commands[name]!(harness.ctx);
  return harness;
}

beforeAll(async () => {
  // QuickJS loads its wasm through a relative dev-server URL under vitest.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('.wasm')) {
      const path = url.startsWith('/node_modules/') ? `.${url}` : url;
      return new Response(await readFile(path), { status: 200 });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  server = createServer(async (request, response) => {
    if (request.url === '/missing') {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('nope');
      return;
    }
    if (request.url === '/echo') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(`${request.method} ${Buffer.concat(chunks).toString()}`);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/plain', 'x-test': 'yes' });
    response.end('hello from server');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no server address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
  await fileStorage.clearFiles().catch(() => undefined);
  await fileStorage.writeFile('a.txt', 'alpha\nbeta\n');
  await fileStorage.writeFile('cfg.yml', 'a: x\nb:\n  c: 1\n');
  await fileStorage.writeFile('dir/b.txt', 'gamma\n');
  const fs = new LumoFileSystem();
  await fs.refresh();
  vfs = new Vfs(fs);
  invalidations = 0;
  lastExec = '';
  const snapshot: CommandSnapshot = {
    gateway,
    attachments: [],
    kernel: {
      exec: async () => ({ stdout: '', stderr: '', exitCode: 0, signal: null }),
      stop: async () => undefined,
      stats: () => ({ uptimeMs: 0, cpus: 1 }),
      exited: Promise.resolve(undefined),
    },
    vfs,
    exec: async (command) => {
      lastExec = command;
      return { stdout: 'ok\n', stderr: '', exitCode: 0 };
    },
  };
  commands = createHostCommands({
    current: () => snapshot,
    invalidate: async () => {
      invalidations += 1;
      vfs.consumeDirty();
    },
    toStorageCwd: (cwd) => (cwd === '/home/lumo' ? '/' : cwd),
  });
});

describe('Linux host commands', () => {
  it('cat-like file(1) output names the content', async () => {
    const result = await run('file', ['a.txt']);
    expect(result.stdout()).toBe('a.txt: ASCII text\n');
  });

  it('column -t aligns columns', async () => {
    const result = await run('column', ['-t'], { stdin: 'a b\ncc d\n' });
    expect(result.stdout()).toBe('a   b\ncc  d\n');
  });

  it('tree prints the ASCII shape the shell tests expect', async () => {
    const result = await run('tree', ['.']);
    expect(result.stdout()).toContain('`-- dir');
    expect(result.stdout()).toContain('|-- a.txt');
    expect(result.stdout()).toContain('1 directory, 3 files');
  });

  it('strings extracts printable runs with the default minimum', async () => {
    const result = await run('strings', [], { stdin: 'abcd\0efgh\0xy' });
    expect(result.stdout().trim().split('\n')).toEqual(['abcd', 'efgh']);
  });

  it('html-to-markdown converts stdin', async () => {
    const result = await run('html-to-markdown', [], { stdin: '<h1>Title</h1><p>body</p>' });
    expect(result.stdout()).toBe('# Title\n\nbody\n');
  });

  it('yq reads YAML through the bridge', async () => {
    const result = await run('yq', ['-r', '.a', 'cfg.yml']);
    expect(result.stdout()).toBe('x\n');
  });

  it('zip writes an archive into the library', async () => {
    const result = await run('zip', ['-q', 'z.zip', 'a.txt']);
    expect(result.ctx.name).toBe('zip');
    expect(await fileStorage.getMetadata('z.zip')).not.toBeNull();
    expect(((await fileStorage.readFileAsText('z.zip')) ?? '').slice(0, 2)).toBe('PK');
    expect(invalidations).toBeGreaterThan(0);
  });

  it('mcp list and mcp call use the caller gateway', async () => {
    const list = await run('mcp', ['list', '--json']);
    expect(list.stdout()).toContain('"srv"');
    const call = await run('mcp', ['call', 'srv.echo', '{}']);
    expect(call.stdout()).toContain('called');
  });

  it('node -e runs in QuickJS and prints through the host', async () => {
    const result = await run('node', ['-e', 'console.log(1 + 1)']);
    expect(result.stdout()).toBe('2\n');
  });

  it('curl reads a local endpoint and can save the body', async () => {
    const plain = await run('curl', ['-s', `${baseUrl}/hello`]);
    expect(plain.stdout()).toBe('hello from server');

    const saved = await run('curl', ['-s', '-o', 'out.txt', `${baseUrl}/hello`]);
    expect(saved.stdout()).toBe('');
    expect(await fileStorage.readFileAsText('out.txt')).toBe('hello from server');

    const headers = await run('curl', ['-s', '-i', `${baseUrl}/hello`]);
    expect(headers.stdout()).toContain('HTTP/1.1 200 OK');
    expect(headers.stdout()).toContain('x-test: yes');
  });

  it('curl -o /dev/null discards the body and keeps only -w output', async () => {
    const result = await run('curl', [
      '-s',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      `${baseUrl}/hello`,
    ]);
    expect(result.ctx.name).toBe('curl');
    expect(result.stdout()).toBe('200');
    expect(result.stderr()).toBe('');
    // The device is a sink, not a file: the library must not grow `dev/null`.
    expect(await fileStorage.getMetadata('dev/null')).toBeNull();
  });

  it('curl -o /dev/stdout and -d @/dev/stdin behave like the devices', async () => {
    const streamed = await run('curl', ['-s', '-o', '/dev/stdout', `${baseUrl}/hello`]);
    expect(streamed.stdout()).toBe('hello from server');

    const posted = await run('curl', ['-s', '-d', '@/dev/stdin', `${baseUrl}/echo`], {
      stdin: 'payload',
    });
    expect(posted.stdout()).toBe('POST payload');

    // `-o file -w …` prints the code only; the body lives in the file.
    const saved = await run('curl', [
      '-s',
      '-o',
      'saved.txt',
      '-w',
      '%{http_code}',
      `${baseUrl}/hello`,
    ]);
    expect(saved.stdout()).toBe('200');
    expect(await fileStorage.readFileAsText('saved.txt')).toBe('hello from server');

    // `-O` still names the file from the URL (it must not fall into the
    // stdout branch above).
    const remote = await run('curl', ['-s', '-O', `${baseUrl}/hello`]);
    expect(remote.stdout()).toBe('');
    expect(await fileStorage.readFileAsText('hello')).toBe('hello from server');
  });

  it('resolves guest-absolute paths against the library root', async () => {
    // `~` is expanded by the guest shell, so the bridge sees `/home/lumo/...`.
    const saved = await run('curl', ['-s', '-o', '/home/lumo/home.txt', `${baseUrl}/hello`]);
    expect(saved.stdout()).toBe('');
    expect(await fileStorage.readFileAsText('home.txt')).toBe('hello from server');
    expect(await fileStorage.getMetadata('home/lumo/home.txt')).toBeNull();

    const read = await run('curl', ['-s', '-d', '@/home/lumo/dir/b.txt', `${baseUrl}/echo`]);
    expect(read.stdout()).toBe('POST gamma\n');

    // The same projection is what makes an absolute path inside `node -e` work.
    const node = await run('node', [
      '-e',
      "console.log(require('fs').readFileSync('/home/lumo/cfg.yml', 'utf8').split('\\n')[0])",
    ]);
    expect(node.stdout()).toBe('a: x\n');
    expect(node.stderr()).toBe('');
  });

  it('blocks package managers and direct network clients', async () => {
    const apt = await run('apt', ['install', 'jq']);
    expect(apt.stderr()).toContain('package installation is disabled');
    expect(apt.ctx.name).toBe('apt');
    const npm = await run('npm', ['install']);
    expect(npm.stderr()).toContain('package installation is disabled');
    const ssh = await run('ssh', ['example.com']);
    expect(ssh.stderr()).toContain('direct network clients are disabled');
  });

  it('answers apk queries but refuses installs', async () => {
    const query = await run('apk', ['info']);
    expect(lastExec).toContain('/sbin/apk.lumo-real');
    expect(lastExec).toContain("'info'");
    expect(query.stdout()).toBe('ok\n');
    // `add` is not on the query allow list, so it never reaches the guest.
    const install = await run('apk', ['add', 'zsh']);
    expect(install.stderr()).toContain('package installation is disabled');
    expect(install.ctx.name).toBe('apk');
    // An unknown subcommand is refused too: the list is an allow list, so a new
    // apk subcommand cannot become a write path by default.
    const unknown = await run('apk', ['mkpkg', 'x']);
    expect(unknown.stderr()).toContain('package installation is disabled');
  });

  it('answers curl --version without a network round trip', async () => {
    const version = await run('curl', ['--version']);
    expect(version.stdout()).toContain('lumo host fetch');
  });

  it('curl --fail turns an HTTP error into exit 22', async () => {
    const result = await run('curl', ['-s', '-f', `${baseUrl}/missing`]);
    expect(result.ctx.name).toBe('curl');
    expect(result.stderr()).toContain('curl: (22)');
  });
});
