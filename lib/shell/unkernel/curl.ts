/**
 * `curl` on the Linux host.
 *
 * The guest has no network, so the binary would fail; the browser already owns
 * the sockets and the extension already holds `<all_urls>`. This is the same
 * policy as the shipped `curl` (host `fetch`, no second allow-list): the
 * isolation that matters is that the guest cannot reach `chrome.*`.
 *
 * The flag set is the one scripts actually use for reading pages and APIs:
 * `-s -S -L -i -I -f -o -O -X -H -d --data-raw --data-binary --json -A -u -b
 * -w --max-time`. Redirects are followed by default because the browser's
 * `fetch` is the transport (documented on the tool description); `-L` is
 * accepted as a no-op.
 */

import type { ExecResult, ResolvedCommandContext } from 'just-bash/browser';
import { bytesFromLatin1, bytesFromText, latin1FromBytes } from '@/lib/encoding';

interface CurlOptions {
  url?: string;
  method?: string;
  headers: string[];
  data?: Uint8Array;
  json?: boolean;
  output?: string;
  remoteName: boolean;
  includeHeaders: boolean;
  headOnly: boolean;
  failOnError: boolean;
  writeOut?: string;
  userAgent?: string;
  user?: string;
  cookie?: string;
  maxTime?: number;
  verbose: boolean;
  silent: boolean;
}

const VALUE_FLAGS = new Set(['-X', '-H', '-d', '-o', '-A', '-u', '-w', '-m', '-b']);

function parseArgs(args: readonly string[]): CurlOptions {
  const options: CurlOptions = {
    headers: [],
    remoteName: false,
    includeHeaders: false,
    headOnly: false,
    failOnError: false,
    verbose: false,
    silent: false,
  };
  const take = (index: number, inline: string | undefined): [string, number] => {
    if (inline !== undefined && inline !== '') return [inline, index];
    const next = args[index + 1];
    if (next === undefined) throw new Error('option requires a value');
    return [next, index + 1];
  };

  for (let i = 0; i < args.length; i += 1) {
    let arg = args[i]!;
    if (arg === '--') {
      if (i + 1 < args.length) options.url = args[i + 1];
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      options.url = arg;
      continue;
    }
    // Long options.
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      const inline = eq === -1 ? undefined : arg.slice(eq + 1);
      switch (name) {
        case '--url': {
          const [value, next] = take(i, inline);
          options.url = value;
          i = next;
          break;
        }
        case '--request': {
          const [value, next] = take(i, inline);
          options.method = value;
          i = next;
          break;
        }
        case '--header': {
          const [value, next] = take(i, inline);
          options.headers.push(value);
          i = next;
          break;
        }
        case '--data':
        case '--data-raw':
        case '--data-binary': {
          const [value, next] = take(i, inline);
          options.data = bytesFromText(value);
          i = next;
          break;
        }
        case '--json': {
          const [value, next] = take(i, inline);
          options.data = bytesFromText(value);
          options.json = true;
          i = next;
          break;
        }
        case '--output': {
          const [value, next] = take(i, inline);
          options.output = value;
          i = next;
          break;
        }
        case '--user-agent': {
          const [value, next] = take(i, inline);
          options.userAgent = value;
          i = next;
          break;
        }
        case '--user': {
          const [value, next] = take(i, inline);
          options.user = value;
          i = next;
          break;
        }
        case '--cookie': {
          const [value, next] = take(i, inline);
          options.cookie = value;
          i = next;
          break;
        }
        case '--write-out': {
          const [value, next] = take(i, inline);
          options.writeOut = value;
          i = next;
          break;
        }
        case '--max-time': {
          const [value, next] = take(i, inline);
          options.maxTime = Number(value);
          i = next;
          break;
        }
        case '--fail':
        case '--fail-with-body':
          options.failOnError = true;
          break;
        case '--location':
        case '--location-trusted':
        case '--silent':
        case '--show-error':
        case '--compressed':
        case '--insecure':
        case '--no-progress-meter':
          if (name === '--silent') options.silent = true;
          break;
        default:
          // Unknown long flags are accepted: a script that passes an irrelevant
          // one should not fail the whole request.
          break;
      }
      continue;
    }

    // Short options, possibly bundled (`-sSL`, `-XPOST`, `-H'K: v'`).
    let rest = arg.slice(1);
    while (rest.length > 0) {
      const flag = `-${rest[0]}`;
      const inline = rest.slice(1);
      if (VALUE_FLAGS.has(flag)) {
        const [value, next] = take(i, inline);
        i = next;
        switch (flag) {
          case '-X': options.method = value; break;
          case '-H': options.headers.push(value); break;
          case '-d': options.data = bytesFromText(value); break;
          case '-o': options.output = value; break;
          case '-A': options.userAgent = value; break;
          case '-u': options.user = value; break;
          case '-w': options.writeOut = value; break;
          case '-m': options.maxTime = Number(value); break;
          case '-b': options.cookie = value; break;
        }
        rest = '';
        break;
      }
      switch (flag) {
        case '-s': options.silent = true; break;
        case '-S': break;
        case '-L': break;
        case '-i': options.includeHeaders = true; break;
        case '-I': options.headOnly = true; break;
        case '-f': options.failOnError = true; break;
        case '-O': options.remoteName = true; break;
        case '-v': options.verbose = true; break;
        case '-k':
        case '-N':
        case '-#':
          break;
        default:
          break;
      }
      rest = rest.slice(1);
    }
  }
  return options;
}

function decodeBody(bytes: Uint8Array): { text: string; binary: boolean } {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), binary: false };
  } catch {
    return { text: latin1FromBytes(bytes), binary: true };
  }
}

function headerBlock(status: number, statusText: string, headers: Headers): string {
  const lines = [`HTTP/1.1 ${status} ${statusText}`];
  headers.forEach((value, key) => lines.push(`${key}: ${value}`));
  return `${lines.join('\r\n')}\r\n\r\n`;
}

export async function runCurl(
  args: readonly string[],
  ctx: ResolvedCommandContext,
  stdin: Uint8Array,
): Promise<ExecResult> {
  if (args.includes('--version') || args.includes('-V')) {
    return { stdout: 'curl 8.5.0 (lumo host fetch)\n', stderr: '', exitCode: 0 };
  }
  let options: CurlOptions;
  try {
    options = parseArgs(args);
  } catch (error) {
    return {
      stdout: '',
      stderr: `curl: ${error instanceof Error ? error.message : String(error)}\n`,
      exitCode: 2,
    };
  }
  if (!options.url) {
    return { stdout: '', stderr: 'curl: no URL specified\n', exitCode: 2 };
  }

  const warnings: string[] = [];
  if (options.userAgent !== undefined) {
    warnings.push(
      'curl: warning: -A/--user-agent is ignored (the browser owns that header); ' +
        'if the endpoint answers with HTML, pipe it through html-to-markdown\n',
    );
  }

  const headers = new Headers();
  for (const header of options.headers) {
    const colon = header.indexOf(':');
    if (colon <= 0) continue;
    headers.set(header.slice(0, colon).trim(), header.slice(colon + 1).trim());
  }
  if (options.json) {
    headers.set('content-type', 'application/json');
    headers.set('accept', 'application/json');
  }
  if (options.user) {
    headers.set('authorization', `Basic ${btoa(options.user)}`);
  }
  if (options.cookie) headers.set('cookie', options.cookie);

  // `-d @file` / `-d @-`: curl reads a file or stdin instead of the literal.
  if (options.data && options.data.length > 1 && options.data[0] === 0x40 /* @ */) {
    const target = new TextDecoder().decode(options.data.subarray(1));
    if (target === '-') {
      options.data = stdin;
    } else {
      try {
        options.data = await ctx.fs.readFileBuffer(ctx.fs.resolvePath(ctx.cwd, target));
      } catch (error) {
        return {
          stdout: '',
          stderr: `curl: (26) Failed to open ${target}: ${error instanceof Error ? error.message : String(error)}\n`,
          exitCode: 26,
        };
      }
    }
  }

  const method = options.headOnly
    ? 'HEAD'
    : (options.method ?? (options.data ? 'POST' : 'GET')).toUpperCase();

  const signal = options.maxTime && options.maxTime > 0
    ? AbortSignal.any([ctx.signal ?? new AbortController().signal, AbortSignal.timeout(options.maxTime * 1000)])
    : ctx.signal;

  let response: Response;
  try {
    response = await fetch(options.url, {
      method,
      headers,
      ...(options.data ? { body: options.data as unknown as BodyInit } : {}),
      redirect: 'follow',
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const timeout = message.toLowerCase().includes('timeout') || message.toLowerCase().includes('aborted');
    return {
      stdout: '',
      stderr: `curl: (${timeout ? 28 : 7}) ${message}\n`,
      exitCode: timeout ? 28 : 7,
    };
  }

  const body = new Uint8Array(await response.arrayBuffer());
  const decoded = decodeBody(body);
  const status = response.status;
  const fail = options.failOnError && status >= 400;

  let out = '';
  if (options.includeHeaders || options.headOnly) {
    out += headerBlock(status, response.statusText, response.headers);
  }
  if (!options.headOnly && !fail) {
    out += decoded.text;
  }
  if (options.writeOut !== undefined) {
    out += options.writeOut
      .replace(/%\{http_code\}/g, String(status))
      .replace(/\\n/g, '\n');
  }

  if (fail) {
    return {
      stdout: options.writeOut ? out : '',
      stderr: `curl: (22) The requested URL returned error: ${status}\n${warnings.join('')}`,
      exitCode: 22,
    };
  }

  if (options.remoteName) {
    const name = new URL(options.url).pathname.split('/').filter(Boolean).pop() ?? 'index.html';
    options.output = name;
  }
  if (options.output && options.output !== '-') {
    const target = ctx.fs.resolvePath(ctx.cwd, options.output);
    const parent = target.replace(/\/[^/]*$/, '') || '/';
    await ctx.fs.mkdir(parent, { recursive: true }).catch(() => undefined);
    await ctx.fs.writeFile(target, body);
    return { stdout: options.writeOut ? out : '', stderr: warnings.join(''), exitCode: 0 };
  }

  return {
    stdout: out,
    stderr: warnings.join(''),
    exitCode: 0,
    ...(decoded.binary ? { stdoutKind: 'bytes' as const } : {}),
  };
}

/** `wget` is the other name scripts reach for; same transport, quieter CLI. */
export async function runWget(
  args: readonly string[],
  ctx: ResolvedCommandContext,
  stdin: Uint8Array,
): Promise<ExecResult> {
  if (args.includes('--version') || args.includes('-V')) {
    return { stdout: 'GNU Wget 1.21 (lumo host fetch)\n', stderr: '', exitCode: 0 };
  }
  let output: string | undefined;
  let url: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '-O' || arg === '--output-document') {
      output = args[++i];
    } else if (arg.startsWith('-O')) {
      output = arg.slice(2);
    } else if (!arg.startsWith('-')) {
      url = arg;
    }
  }
  if (!url) return { stdout: '', stderr: 'wget: missing URL\n', exitCode: 1 };
  const curlArgs = ['-s', '-o', output ?? '-', url];
  const result = await runCurl(curlArgs, ctx, stdin);
  return {
    ...result,
    stderr: result.stderr.replace(/^curl:/gm, 'wget:'),
    exitCode: result.exitCode === 0 ? 0 : 1,
  };
}
