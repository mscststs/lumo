/**
 * The offscreen document's VM host.
 *
 * One kernel per extension profile, one execution at a time. Serialising is what
 * makes the rest simple and correct: the mount adapter can be pointed at the
 * calling conversation's `LumoFileSystem` for the duration of a script (so files
 * written in a script carry that conversation's tag), tool calls route to the
 * one side panel that asked for them, and a cache invalidation cannot land in the
 * middle of somebody else's script. The kernel itself can run several processes
 * at once when v2 needs it; the queue is a policy, not a limitation.
 *
 * Process lifetime, timeout and abort live in `runner.ts`; this file owns the
 * port protocol, the per-execution tool gateway and the output/spill shape.
 */

import { LumoFileSystem } from '../vfs';
import { onEvent } from '@/lib/event-bus-core';
import type { NormalizedToolResult, ToolGateway, ToolSummary } from '@/lib/tools/gateway';
import { pickServer, pickTool } from '@/lib/tools/resolve';
import { ensureKernel, idleSince, IMAGE_NAME, stopKernel, touchKernel } from './boot';
import type { CommandSnapshot } from './commands';
import { GUEST_HOME, toGuestCwd, toStorageCwd } from './constants';
import { runGuestScript } from './runner';
import type { GuestKernel } from './types';
import { UnkernelVfs } from './vfs-adapter';
import {
  VM_PORT_NAME,
  type ClientMessage,
  type ExecResultMessage,
  type HostMessage,
  type ToolCallMessage,
  type ToolRequest,
  type ToolResultMessage,
  type ToolSurface,
  type VmExecRequest,
} from './protocol';

const MAX_OUTPUT_LINES = 2000;
const MAX_OUTPUT_CHARS = 50_000;
const IDLE_STOP_MS = 10 * 60_000;

interface ExecContext {
  id: string;
  port: chrome.runtime.Port;
  conversationId?: string;
  signal: AbortSignal;
  controller: AbortController;
  attachments: CommandSnapshot['attachments'];
  gateway: ToolGateway;
  kernel: GuestKernel;
  vfs: UnkernelVfs;
}

let kernel: GuestKernel | null = null;
let vfsAdapter: UnkernelVfs | null = null;
let current: ExecContext | null = null;
let queue: Promise<void> = Promise.resolve();
let hostDirty = false;
let callSeq = 0;
let timer: ReturnType<typeof setInterval> | null = null;
const pending = new Map<
  string,
  { resolve: (value: NormalizedToolResult) => void; reject: (error: Error) => void }
>();
const connected = new Set<chrome.runtime.Port>();

export { toGuestCwd, toStorageCwd } from './constants';

function log(...args: unknown[]): void {
  console.warn('[lumo:vm]', ...args);
}

function truncate(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_OUTPUT_CHARS) {
    const lines = text.split('\n');
    if (lines.length <= MAX_OUTPUT_LINES) return { text, truncated: false };
    return { text: lines.slice(0, MAX_OUTPUT_LINES).join('\n'), truncated: true };
  }
  return { text: text.slice(0, MAX_OUTPUT_CHARS), truncated: true };
}

function snapshot(): CommandSnapshot | null {
  if (!current) return null;
  const { conversationId, gateway, attachments, signal, kernel: vm, vfs } = current;
  return {
    ...(conversationId ? { conversationId } : {}),
    gateway,
    attachments,
    ...(signal ? { signal } : {}),
    kernel: vm,
    vfs,
    exec: async (command, options) => {
      const cwd = options.cwd ? toGuestCwd(options.cwd) : GUEST_HOME;
      const result = await vm.exec('sh', ['-c', command], {
        user: 'root',
        cwd,
        ...(options.env ? { env: options.env } : {}),
        ...(signal ? { signal } : {}),
        maxBuffer: 256 * 1024 * 1024,
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode ?? 1 };
    },
  };
}

async function dropCaches(): Promise<void> {
  hostDirty = false;
  vfsAdapter?.consumeDirty();
  if (!kernel) return;
  try {
    await kernel.exec('sh', ['-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'], {
      user: 'root',
      maxBuffer: 1024 * 1024,
    });
  } catch {
    // A missing /proc entry only costs freshness, never the write itself.
  }
}

async function ensure(): Promise<{ kernel: GuestKernel; vfs: UnkernelVfs }> {
  if (kernel && vfsAdapter) return { kernel, vfs: vfsAdapter };
  const started = await ensureKernel(() => new LumoFileSystem(), {
    current: snapshot,
    invalidate: dropCaches,
    toStorageCwd,
  });
  kernel = started.kernel;
  vfsAdapter = started.vfs;
  touchKernel();
  return { kernel, vfs: vfsAdapter };
}

/** Publish a tool call to the owning panel and wait for its result. */
function callOwner(
  port: chrome.runtime.Port,
  execId: string,
  request: ToolRequest,
  signal?: AbortSignal,
): Promise<NormalizedToolResult> {
  return new Promise((resolve, reject) => {
    const callId = `${execId}:${++callSeq}`;
    pending.set(callId, { resolve, reject });
    const onAbort = (): void => {
      if (pending.delete(callId)) reject(new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const message: ToolCallMessage = { type: 'tool-call', execId, callId, request };
    try {
      port.postMessage(message);
    } catch (error) {
      pending.delete(callId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * A gateway over the surface the client froze at exec start.
 *
 * Resolution is local (and synchronous, as the command layer expects); only
 * `invoke` crosses the port, which is exactly the split the just-bash
 * `McpToolGateway` uses.
 */
class SurfaceGateway implements ToolGateway {
  constructor(
    private readonly surface: ToolSurface,
    private readonly invokeRemote: (
      request: ToolRequest,
      signal?: AbortSignal,
    ) => Promise<NormalizedToolResult>,
  ) {}

  listServers() {
    return this.surface.servers;
  }

  listTools(serverId: string): ToolSummary[] {
    return this.surface.tools[serverId] ?? [];
  }

  resolveServer(query: string) {
    return pickServer(this.surface.servers, query, () =>
      this.surface.servers.map((server) => server.id).join(', '),
    );
  }

  resolveTool(serverId: string, query: string): ToolSummary {
    return pickTool(this.listTools(serverId), serverId, query);
  }

  invoke(
    serverId: string,
    toolName: string,
    params: unknown,
    options?: { conversationId?: string; signal?: AbortSignal },
  ): Promise<NormalizedToolResult> {
    return this.invokeRemote({ op: 'invoke', serverId, toolName, params }, options?.signal);
  }
}

function post(port: chrome.runtime.Port, message: HostMessage): void {
  try {
    port.postMessage(message);
  } catch {
    // The panel went away; there is nobody left to tell.
  }
}

async function runExec(port: chrome.runtime.Port, request: VmExecRequest): Promise<void> {
  if (!connected.has(port)) return;
  const started = Date.now();
  const { kernel: vm, vfs } = await ensure();
  touchKernel();

  const fs = new LumoFileSystem(
    request.conversationId ? { conversationId: request.conversationId } : {},
  );
  await fs.refresh();
  vfs.setFileSystem(fs);
  if (hostDirty) await dropCaches();

  const controller = new AbortController();
  const onDisconnect = (): void => controller.abort();
  port.onDisconnect.addListener(onDisconnect);

  const gateway = new SurfaceGateway(request.surface, (toolRequest, signal) =>
    callOwner(port, request.id, toolRequest, signal ?? controller.signal),
  );

  const context: ExecContext = {
    id: request.id,
    port,
    ...(request.conversationId ? { conversationId: request.conversationId } : {}),
    signal: controller.signal,
    controller,
    attachments: [],
    gateway,
    kernel: vm,
    vfs,
  };
  current = context;

  let run: Awaited<ReturnType<typeof runGuestScript>>;
  try {
    run = await runGuestScript(vm, request.command, {
      ...(request.cwd ? { cwd: request.cwd } : {}),
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.conversationId ? { conversationId: request.conversationId } : {}),
      signal: controller.signal,
    });
  } catch (error) {
    current = null;
    port.onDisconnect.removeListener(onDisconnect);
    post(port, {
      type: 'exec-error',
      id: request.id,
      message: error instanceof Error ? error.message : String(error),
    });
    return;
  } finally {
    current = null;
    port.onDisconnect.removeListener(onDisconnect);
  }

  if (run.aborted) {
    post(port, {
      type: 'exec-error',
      id: request.id,
      message: 'aborted',
      code: 'ABORTED',
    });
    return;
  }

  const preview = truncate(run.stdout);
  const previewErr = truncate(run.stderr);
  const truncated = preview.truncated || previewErr.truncated;
  let fullOutputPath: string | undefined;
  if (truncated) {
    const name = `sh-${Date.now()}-${request.id.slice(0, 8)}.txt`;
    const path = `/tmp/${name}`;
    const parts = [run.stdout];
    if (run.stderr.length > 0) parts.push('--- stderr ---', run.stderr);
    try {
      await fs.mkdir('/tmp', { recursive: true }).catch(() => undefined);
      await fs.writeFile(path, parts.join('\n'));
      // The spill is a host-side write; the guest must see it on the next run.
      hostDirty = true;
      fullOutputPath = path;
    } catch {
      previewErr.text += '\n[full output could not be written to tmp/]';
    }
  }

  const message: ExecResultMessage = {
    type: 'exec-result',
    id: request.id,
    stdout: preview.text,
    stderr: previewErr.text,
    exitCode: run.exitCode,
    truncated,
    ...(fullOutputPath ? { fullOutputPath } : {}),
    attachments: context.attachments,
    durationMs: Date.now() - started,
  };
  post(port, message);
}

function handleMessage(
  port: chrome.runtime.Port,
  message: ClientMessage | ToolResultMessage,
): void {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'exec') {
    const request = message;
    queue = queue
      .then(() => runExec(port, request))
      .catch((error: unknown) => {
        log('exec failed', error);
        post(port, {
          type: 'exec-error',
          id: request.id,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    return;
  }
  if (message.type === 'abort') {
    if (current && current.id === message.id) current.controller.abort();
    return;
  }
  if (message.type === 'ping') {
    post(port, {
      type: 'pong',
      uptimeMs: kernel ? kernel.stats().uptimeMs : 0,
      cpus: kernel ? kernel.stats().cpus : 0,
      booted: Boolean(kernel),
    });
    return;
  }
  if (message.type === 'tool-result') {
    const result = message;
    const waiter = pending.get(result.callId);
    if (!waiter) return;
    pending.delete(result.callId);
    if (result.ok && result.value) waiter.resolve(result.value);
    else waiter.reject(new Error(result.error ?? 'tool call failed'));
  }
}

/** Register the host once, when the offscreen document loads. */
export function startVmHost(): void {
  if (timer) return;
  onEvent('files:changed', () => {
    hostDirty = true;
  });

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== VM_PORT_NAME) return;
    connected.add(port);
    port.onMessage.addListener((message: ClientMessage) => handleMessage(port, message));
    port.onDisconnect.addListener(() => {
      connected.delete(port);
      if (current?.port === port) current.controller.abort();
    });
  });

  timer = setInterval(() => {
    if (!kernel || current || connected.size > 0) return;
    if (Date.now() - idleSince() < IDLE_STOP_MS) return;
    log(`stopping idle VM (${IMAGE_NAME})`);
    void stopKernel().then(() => {
      kernel = null;
      vfsAdapter = null;
    });
  }, 60_000);
}
