/**
 * End-to-end coverage of the Linux backend on Node 24.
 *
 * Gated: it needs the vendored assets (`npm run vendor:unkernel`), a Node with
 * JSPI (24+) and an explicit `LUMO_UNKERNEL_TEST=1`. The default suite stays
 * fast and asset-free; CI (which already runs Node 24) opts in.
 *
 * What it proves, in order: the kernel boots; the 9p adapter and Lumo's real
 * file library agree; host commands (`node`, `mcp`, `curl`, `file`) reach the
 * guest; the host's write -> guest read path is fresh after the cache drop; and a
 * script's process group (plus an aborted one) leaves nothing behind.
 *
 * `jq` and `rg` are image packages here (Alpine), not `/opt/tools` binaries, so
 * they are exercised as ordinary guest commands rather than host commands.
 */

import 'fake-indexeddb/auto';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Bash, getCommandNames, InMemoryFs } from 'just-bash/browser';
import { fileStorage } from '@/lib/files/storage';
import { LumoFileSystem } from '@/lib/shell/vfs';
import type { ToolGateway } from '@/lib/tools/gateway';
import { createHostCommands, type CommandSnapshot } from '@/lib/shell/unkernel/commands';
import { GUEST_HOME, GUEST_PATH, toStorageCwd } from '@/lib/shell/unkernel/constants';
import { prepareGuest, runGuestScript } from '@/lib/shell/unkernel/runner';
import type { GuestKernel, UnkernelModule } from '@/lib/shell/unkernel/types';
import { UnkernelVfs } from '@/lib/shell/unkernel/vfs-adapter';

const root = join(__dirname, '..');
const assets = join(root, 'public/unkernel');
const distroPath = process.env.LUMO_UNKERNEL_IMAGE ?? join(assets, 'distro/alpine.erofs');
// The only gate is the capability itself: a Node without JSPI cannot boot the
// kernel, and a Node that has it does not need its major version guessed at.
const supported = typeof (WebAssembly as { Suspending?: unknown }).Suspending === 'function';
const enabled =
  process.env.LUMO_UNKERNEL_TEST === '1' &&
  supported &&
  existsSync(join(assets, 'web.mjs')) &&
  existsSync(join(assets, 'unkernel.wasm')) &&
  existsSync(join(root, 'node_modules/unkernel/dist/node.mjs')) &&
  existsSync(distroPath);

const gateway: ToolGateway = {
  listServers: () => [
    { id: 'srv', name: 'Server', status: 'connected', enabled: true, builtin: true, toolCount: 1 },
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
  invoke: async () => ({ content: [{ type: 'text', text: 'called' }], isError: false }),
};

describe.skipIf(!enabled)('unkernel backend (integration)', () => {
  let module: UnkernelModule;
  let kernel: GuestKernel;
  let vfs: UnkernelVfs;
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    // QuickJS loads its wasm through a relative dev-server URL under vitest.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('.wasm')) {
        const path = url.startsWith('file:')
          ? fileURLToPath(url)
          : url.startsWith('/node_modules/')
            ? `.${url}`
            : url;
        return new Response(await readFile(path), { status: 200 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain', 'x-test': 'yes' });
      response.end('hello from server');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no server address');
    baseUrl = `http://127.0.0.1:${address.port}`;

    // The Node entry takes the image as a path (the browser entry expects a URL
    // and `location`); the production host uses the browser bundle.
    module = (await import(
      /* @vite-ignore */ pathToFileURL(join(root, 'node_modules/unkernel/dist/node.mjs')).href
    )) as UnkernelModule;

    const fs = new LumoFileSystem();
    await fs.refresh();
    vfs = new UnkernelVfs(fs);

    let booted: GuestKernel | null = null;
    const commands = createHostCommands({
      current: (): CommandSnapshot | null =>
        booted
          ? {
              gateway,
              attachments: [],
              kernel: booted,
              vfs,
              exec: async (command, options) => {
                const result = await booted!.exec('sh', ['-c', command], {
                  user: 'root',
                  cwd: options.cwd ?? GUEST_HOME,
                  env: { HOME: GUEST_HOME, PATH: GUEST_PATH, ...options.env },
                });
                return {
                  stdout: result.stdout,
                  stderr: result.stderr,
                  exitCode: result.exitCode ?? 1,
                };
              },
            }
          : null,
      invalidate: async () => {
        vfs.consumeDirty();
        await booted?.exec('sh', ['-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'], {
          user: 'root',
        });
      },
      toStorageCwd,
    });

    kernel = await module.createKernel({
      distro: distroPath,
      memoryMiB: 512,
      mounts: { [GUEST_HOME]: vfs },
      commands,
    });
    booted = kernel;
    await prepareGuest(kernel);
  }, 240_000);

  afterAll(async () => {
    await kernel?.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    await fileStorage.clearFiles().catch(() => undefined);
    await fileStorage.writeFile('notes.md', '# Notes\nTODO: alpha\nbeta TODO gamma\n');
    await fileStorage.writeFile('data.json', '{"a":1,"b":{"c":"x"}}');
    await fileStorage.writeFile('dir/a.txt', 'alpha\n');
    await fileStorage.writeFile('dir/sub/b.txt', 'beta\n');
    const fs = new LumoFileSystem();
    await fs.refresh();
    vfs.setFileSystem(fs);
    // The guest caches attributes and pages; a fresh seed needs a fresh view.
    await kernel.exec('sh', ['-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'], { user: 'root' });
  });

  const run = (script: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
    runGuestScript(kernel, script, { cwd: GUEST_HOME, ...options });

  it('exposes every command the shipped interpreter exposes', async () => {
    // The command surface is a compatibility promise: a script written for the
    // default backend (`just-bash`) must not hit "command not found" after the
    // user switches engines. The names come from just-bash itself, so an upgrade
    // that adds a command fails here instead of on a user's machine.
    //
    // The sources differ: image packages, host commands under `/run/kw/bin`, and
    // bash's own builtins/keywords. `type -t` reports which, and a missing name
    // reports `missing`.
    const names = getCommandNames();
    expect(names.length).toBeGreaterThan(50);
    const probe = names.map(
      (name) => `printf '%s:%s\\n' ${name} "$(type -t ${name} 2>/dev/null || echo missing)"`,
    );
    const result = await run(probe.join('\n'));
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.split('\n').filter(Boolean);
    expect(lines).toHaveLength(names.length);
    const missing = lines
      .filter((line) => line.endsWith(':missing'))
      .map((line) => line.slice(0, -':missing'.length));
    expect(missing).toEqual([]);
    // The three sources are all represented; a backend that somehow answered
    // everything from one place would still pass the check above.
    const kinds = new Set(lines.map((line) => line.split(':')[1]));
    expect(kinds).toContain('file');
    expect(kinds).toContain('builtin');
  });

  it('boots a real Alpine userland with GNU tools as root', async () => {
    const result = await run(
      [
        'uname -m',
        'id -u',
        'bash --version | head -1',
        'head -1 /etc/os-release',
        'sort --version | head -1',
        'grep --version | head -1',
      ].join('; '),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('aarch64');
    expect(result.stdout).toContain('0');
    expect(result.stdout).toContain('GNU bash');
    // Alpine is the base, GNU coreutils and grep are layered on top of busybox;
    // this is the difference that made the image worth building.
    expect(result.stdout).toContain('NAME="Alpine Linux"');
    expect(result.stdout).toContain('sort (GNU coreutils)');
    expect(result.stdout).toContain('grep (GNU grep)');
  });

  it('shares the library: read, write, append, sed -i, mv, rm, cp -r, find', async () => {
    const result = await run(
      [
        'cat notes.md',
        'echo new > new.txt',
        'echo more >> new.txt',
        "sed -i 's/TODO/FIXME/g' notes.md",
        'mkdir -p out/deep && echo d > out/deep/d.txt',
        'cp -r dir out/',
        'mv out/deep out/renamed',
        'rm -f dir/a.txt',
        'find out -type f | sort',
        'cat new.txt',
      ].join('\n'),
    );
    expect(result.exitCode).toBe(0);
    expect(await fileStorage.readFileAsText('notes.md')).toContain('FIXME: alpha');
    expect(result.stdout).toContain('out/dir/a.txt');
    expect(result.stdout).toContain('out/renamed/d.txt');
    expect(result.stdout).toContain('new\nmore');
    expect(await fileStorage.readFileAsText('new.txt')).toBe('new\nmore\n');
    expect(await fileStorage.getMetadata('dir/a.txt')).toBeNull();
  });

  it('runs a skill by relative path, ~, and the /skills compatibility alias', async () => {
    await fileStorage.writeFile('skills/wttr-weather/wttr.sh', '#!/bin/sh\necho weather-ok\n');
    const fs = new LumoFileSystem();
    await fs.refresh();
    vfs.setFileSystem(fs);
    await kernel.exec('sh', ['-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'], { user: 'root' });
    const result = await run(
      [
        'sh skills/wttr-weather/wttr.sh',
        'sh ~/skills/wttr-weather/wttr.sh',
        'sh /skills/wttr-weather/wttr.sh',
      ].join('\n'),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['weather-ok', 'weather-ok', 'weather-ok']);
  });

  it('round-trips tar and jq runs as a real binary', async () => {
    const result = await run(
      [
        'tar -cf archive.tar dir',
        'rm -rf dir',
        'tar -xf archive.tar',
        'cat dir/sub/b.txt',
        "jq -r '.b.c' data.json",
        "jq -c '[.a] | map(. * 2)' data.json",
        "rg -n TODO notes.md",
        "printf 'abcdef\\0ghij' | strings",
      ].join('\n'),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('beta');
    expect(result.stdout).toContain('x');
    expect(result.stdout).toContain('[2]');
    expect(result.stdout).toContain('2:TODO');
    expect(result.stdout).toContain('abcdef');
    expect(result.stdout).toContain('ghij');
  });

  it('runs host commands: file, node (QuickJS), mcp', async () => {
    const result = await run(
      [
        'file notes.md',
        "node -e 'console.log(6 * 7)'",
        "node -e 'console.log(process.arch)'",
        "node -e 'console.log(require(\"os\").homedir())'",
        'mcp list --json',
        'mcp call srv.echo {}',
      ].join('\n'),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('notes.md: Markdown document');
    expect(result.stdout).toContain('42');
    expect(result.stdout).toContain('arm64');
    expect(result.stdout).toContain('/home/lumo');
    expect(result.stdout).toContain('"srv"');
    expect(result.stdout).toContain('called');
  });

  it('fetches through the browser transport', async () => {
    const result = await run(`curl -s ${baseUrl}/hello`);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('hello from server');
  });

  it('enforces the package/network policy and keeps curl/wget as host commands', async () => {
    const aptPath = await run('apt-get update');
    expect(aptPath.exitCode).toBe(1);
    expect(aptPath.stderr).toContain('package installation is disabled');

    // The absolute path is what a script reaches for after `/run/kw/bin` failed;
    // `prepareGuest` moves the real binary aside, so the stub answers instead of
    // an `apk` that would sit on DNS for eleven seconds.
    const apkAbsolute = await run('/sbin/apk add jq');
    expect(apkAbsolute.exitCode).toBe(1);
    expect(apkAbsolute.stderr).toContain('package installation is disabled');

    const npm = await run('npm install left-pad');
    expect(npm.stderr).toContain('package installation is disabled');

    const ssh = await run('ssh example.com');
    expect(ssh.stderr).toContain('direct network clients are disabled');

    // Alpine keeps its package manager so the image can describe itself; queries
    // are allowed, writes are refused.
    const apkQuery = await run('apk info | wc -l');
    expect(Number(apkQuery.stdout.trim())).toBeGreaterThan(10);

    const apkInstall = await run('apk add zsh');
    expect(apkInstall.stderr).toContain('package installation is disabled');

    const absoluteCurl = await run(`/usr/bin/curl -s ${baseUrl}/hello`);
    expect(absoluteCurl.stdout).toBe('hello from server');

    const version = await run('curl --version');
    expect(version.stdout).toContain('lumo host fetch');
  });

  it('serves a fresh view after the host writes and the cache is dropped', async () => {
    const first = await run('cat host.txt 2>/dev/null || echo missing');
    expect(first.stdout).toContain('missing');

    await fileStorage.writeFile('host.txt', 'v2');
    const second = await run('sync; echo 3 > /proc/sys/vm/drop_caches; cat host.txt');
    expect(second.stdout.trim()).toBe('v2');
  });

  it('kills a script’s background processes when the call ends', async () => {
    const result = await run('sleep 300 & echo started; sleep 0.1');
    expect(result.stdout).toContain('started');
    const leftovers = await kernel.exec('sh', ['-c', 'ps -eo comm | grep -c "^sleep$"'], {
      user: 'root',
    });
    expect(Number(leftovers.stdout.trim())).toBe(0);
  });

  it('aborts a script and stays usable', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const aborted = await run('sleep 30; echo never', { signal: controller.signal });
    expect(aborted.aborted).toBe(true);
    expect(aborted.stdout).toBe('');
    const after = await run('echo alive');
    expect(after.stdout.trim()).toBe('alive');
    const leftovers = await kernel.exec('sh', ['-c', 'ps -eo comm | grep -c "^sleep$"'], {
      user: 'root',
    });
    expect(Number(leftovers.stdout.trim())).toBe(0);
  });

  it('matches the shipped interpreter across the command corpus', async () => {
    const seed: Record<string, string> = {
      'notes.md': '# Notes\nTODO: alpha\nbeta TODO gamma\n',
      'data.json': '{"a":1,"b":{"c":"x"}}',
      'dir/a.txt': 'alpha\n',
      'dir/sub/b.txt': 'beta\n',
      'users.csv': 'id,name,age\n1,Alice,30\n2,Bob,25\n',
    };
    await fileStorage.clearFiles().catch(() => undefined);
    for (const [name, content] of Object.entries(seed)) await fileStorage.writeFile(name, content);
    const fs = new LumoFileSystem();
    await fs.refresh();
    vfs.setFileSystem(fs);
    await kernel.exec('sh', ['-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'], { user: 'root' });

    const justBash = new Bash({
      fs: new InMemoryFs({ ...seed }),
      cwd: '/',
      env: { HOME: '/', TZ: 'UTC' },
      executionLimitProfile: 'normal',
    });
    const normal = (value: string) =>
      value.replace(/\r/g, '').replace(/[ \t]+$/gm, '').trim();

    const cases: Array<[string, string]> = [
      ['echo', 'echo hello world'],
      ['printf', "printf '%s-%s\\n' a b c d"],
      ['quotes', 'x="a b"; echo "$x" ${#x} "${x#a}" "${x%b}"'],
      ['arith', 'echo $(( (2+3)*4 )); i=0; while [ $i -lt 3 ]; do i=$((i+1)); done; echo $i'],
      ['loop', 'for f in dir/*.txt; do echo "$f"; done'],
      ['test', '[[ -f notes.md ]] && echo file; [[ -d dir ]] && echo dir'],
      ['case', 'case abc in a*) echo match;; *) echo no;; esac'],
      ['function', 'f() { echo "fn:$1"; }; f x'],
      ['pipe', 'cat notes.md | grep -c TODO'],
      ['grep-flags', 'grep -n -i todo notes.md'],
      ['grep-recursive', 'grep -r -l alpha dir'],
      ['grep-extended', 'grep -E "alpha|beta" notes.md | wc -l'],
      ['sed-subst', "sed -E 's/(a)(l)/\\2\\1/g' dir/a.txt"],
      ['sed-print', 'sed -n "2p" notes.md'],
      ['sed-del', 'sed "2d" notes.md'],
      ['awk-fields', "awk '{print $2}' users.csv"],
      ['awk-sum', "awk -F, 'NR>1 {s+=$3} END {print s, NR-1}' users.csv"],
      ['cut', 'cut -d, -f2 users.csv'],
      ['sort-num', 'printf "10\\n2\\n1\\n" | sort -n'],
      ['sort-key', 'sort -t, -k3 -n users.csv'],
      ['uniq', 'printf "a\\na\\nb\\n" | uniq -c'],
      ['head-tail', 'head -n 1 notes.md; tail -n 1 notes.md'],
      ['wc', 'wc -l notes.md users.csv'],
      ['tr', "printf 'abc' | tr 'a-c' 'A-C'"],
      ['rev-tac', 'printf "a\\nb\\n" | tac; echo x | rev'],
      ['nl', 'nl -ba notes.md | head -2'],
      ['find-name', 'find dir -name "*.txt" | sort'],
      ['ls', 'ls -1 dir | sort'],
      ['stat', 'stat -c "%s %a %n" notes.md'],
      ['cp-mv-rm', 'mkdir -p w && cp -r dir w/ && mv w/dir w/renamed && rm -rf w && echo ok'],
      ['base64', "printf 'hi' | base64; printf 'aGk=' | base64 -d; echo"],
      ['hashes', "printf 'abc' | sha256sum; printf 'abc' | md5sum"],
      ['split', 'printf "a\\nb\\nc\\nd\\n" > big.txt; split -l 2 big.txt part-; ls part-* | sort; rm -f part-* big.txt'],
      ['diff', 'printf "a\\nb\\n" > d1; printf "a\\nc\\n" > d2; diff d1 d2; echo "exit=$?"; rm -f d1 d2'],
      ['gzip', 'printf "hello" | gzip -c | gunzip -c'],
      ['jq', 'jq -r ".b.c" data.json'],
      ['jq-filter', `printf '{"items":[1,2,3]}' | jq -c '.items | map(. * 2)'`],
      ['here-doc', `cat <<'EOF'\nline1\n$notvar\nEOF`],
      ['redirects', 'echo out > r.txt 2> e.txt; cat r.txt; test -f e.txt && echo e-created'],
      ['nonzero', 'false; echo "code=$?"; true; echo "code=$?"'],
      ['env', 'FOO=bar env | grep "^FOO="; echo "after=$FOO"'],
      ['unicode', 'printf "h\\xc3\\xa9llo" | wc -c'],
      ['process-sub', 'cat <(printf "ps\\n")'],
      ['array', 'a=(x y z); echo ${a[1]} ${#a[@]}'],
      ['brace-expand', 'echo {a,b}{1,2}'],
      ['subshell', '(cd dir && cat a.txt); echo ok'],
      ['exit-code', 'sh -c "exit 7"; echo "code=$?"'],
    ];

    // GNU pads `uniq -c`/`wc` to a wider count column than the JS commands do;
    // the numbers agree, the column width is a formatting choice.
    const loose = new Set(['uniq', 'wc']);
    const differences: string[] = [];
    for (const [name, script] of cases) {
      const jb = await justBash.exec(script, { rawScript: true });
      const uk = await run(script);
      const squeeze = (value: string) =>
        loose.has(name) ? normal(value).replace(/\s+/g, ' ') : normal(value);
      const left = squeeze(jb.stdout);
      const right = squeeze(uk.stdout);
      if (jb.exitCode !== uk.exitCode || left !== right) {
        differences.push(
          `${name}: jb(${jb.exitCode})=${JSON.stringify(left)} uk(${uk.exitCode})=${JSON.stringify(right)}`,
        );
      }
    }
    expect(differences).toEqual([]);
  });

  it('fixes the shipped interpreter’s known command gaps', async () => {
    // These are the concrete bugs the differential run found in just-bash. The
    // Linux tools answer correctly; keeping them here stops a future regression
    // from silently restoring the old behaviour.
    const mktemp = await run('f=$(mktemp); test -f "$f" && echo ok; rm -f "$f"');
    expect(mktemp.stdout.trim()).toBe('ok');
    const od = await run("printf 'AB' | od -An -tu1");
    expect(od.stdout.trim().replace(/\s+/g, ' ')).toBe('65 66');
    const du = await run('mkdir -p d && printf abc > d/x && du -h d | cut -f1');
    expect(du.stdout.trim()).toMatch(/K$/);
  });

  it('bounds a script by timeoutMs', async () => {
    const result = await run('sleep 5', { timeoutMs: 300 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
    expect(result.stderr).toContain('deadline');
  });
});
