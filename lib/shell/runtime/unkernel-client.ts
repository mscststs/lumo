/**
 * The side panel's side of the Linux shell.
 *
 * The registry, the MCP sessions and the turn's abort signal live here, so the
 * client freezes the tool surface per execution (exactly like the just-bash
 * gateway) and answers the offscreen document's tool calls. The kernel itself is
 * shared by every window; see `lib/shell/unkernel/host.ts`.
 */

import { createToolGateway } from '@/lib/tools/gateway';
import type { ShellToolContext } from '../descriptor';
import type { ShellResult } from '../result';
import {
  VM_PORT_NAME,
  type ClientMessage,
  type ExecResultMessage,
  type HostMessage,
  type ToolRequest,
  type ToolResultMessage,
  type ToolSurface,
} from '@/lib/shell/unkernel/protocol';

const OFFSCREEN_PAGE = 'offscreen.html';

async function ensureOffscreen(): Promise<void> {
  const offscreen = chrome.offscreen;
  if (!offscreen) {
    throw new Error('The Linux shell needs the offscreen document API (Chrome/Edge 137+).');
  }
  if (await offscreen.hasDocument()) return;
  try {
    await offscreen.createDocument({
      url: OFFSCREEN_PAGE,
      reasons: [offscreen.Reason.WORKERS],
      justification: 'Run the sandboxed Linux VM that executes shell tools.',
    });
  } catch (error) {
    // Two panels can race to create the one allowed document; the loser sees an
    // "already exists" rejection and can simply continue.
    if (!(await offscreen.hasDocument())) throw error;
  }
}

/**
 * A frozen view of the registry for one execution.
 *
 * `listServers()` and `listTools()` are synchronous on the gateway, which is why
 * the surface travels with the exec request instead of being queried across the
 * port (the offscreen host has no registry of its own).
 */
function freezeSurface(): ToolSurface {
  const gateway = createToolGateway();
  const servers = gateway.listServers();
  const tools: ToolSurface['tools'] = {};
  for (const server of servers) tools[server.id] = gateway.listTools(server.id);
  return { servers, tools };
}

export async function executeUnkernel(
  context: ShellToolContext,
  input: { command: string; cwd?: string; timeoutMs?: number },
  signal?: AbortSignal,
): Promise<ShellResult> {
  await ensureOffscreen();
  if (signal?.aborted) {
    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  }

  const gateway = createToolGateway();
  const surface = freezeSurface();
  const id = crypto.randomUUID();
  const port = chrome.runtime.connect({ name: VM_PORT_NAME });

  return new Promise<ShellResult>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      try {
        port.onMessage.removeListener(onMessage);
      } catch {
        // Ignore: the port is gone.
      }
      fn();
      try {
        port.disconnect();
      } catch {
        // Ignore.
      }
    };

    const onAbort = (): void => {
      const message: ClientMessage = { type: 'abort', id };
      try {
        port.postMessage(message);
      } catch {
        // The host is gone; `onDisconnect` will settle this promise.
      }
    };

    const answerTool = async (message: Extract<HostMessage, { type: 'tool-call' }>): Promise<void> => {
      let result: ToolResultMessage;
      try {
        const request: ToolRequest = message.request;
        if (request.op === 'invoke') {
          const value = await gateway.invoke(request.serverId, request.toolName, request.params, {
            ...(context.conversationId ? { conversationId: context.conversationId } : {}),
            ...(signal ? { signal } : {}),
          });
          result = { type: 'tool-result', callId: message.callId, ok: true, value };
        } else {
          result = {
            type: 'tool-result',
            callId: message.callId,
            ok: false,
            error: 'unsupported tool request',
          };
        }
      } catch (error) {
        result = {
          type: 'tool-result',
          callId: message.callId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      try {
        port.postMessage(result);
      } catch {
        // The host is gone.
      }
    };

    function onMessage(message: HostMessage): void {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'exec-result') {
        const result = message as ExecResultMessage;
        settle(() =>
          resolve({
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode,
            truncated: result.truncated,
            ...(result.fullOutputPath ? { fullOutputPath: result.fullOutputPath } : {}),
            attachments: result.attachments,
          }),
        );
        return;
      }
      if (message.type === 'exec-error') {
        const error = new Error(message.message);
        if (message.code === 'ABORTED') error.name = 'AbortError';
        settle(() => reject(error));
        return;
      }
      if (message.type === 'tool-call') void answerTool(message);
    }

    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(() => {
      if (settled) return;
      settled = true;
      reject(new Error('The Linux VM host disconnected. Reopen the panel and retry.'));
    });
    signal?.addEventListener('abort', onAbort, { once: true });

    const request: ClientMessage = {
      type: 'exec',
      id,
      command: input.command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      ...(context.conversationId ? { conversationId: context.conversationId } : {}),
      surface,
    };
    try {
      port.postMessage(request);
    } catch (error) {
      settle(() => reject(error instanceof Error ? error : new Error(String(error))));
    }
  });
}
