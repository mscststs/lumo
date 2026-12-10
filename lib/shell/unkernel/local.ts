/**
 * Running the Linux VM for a caller that already lives inside its host.
 *
 * After the turn moved into the offscreen document, the `sh` tool executes in
 * the *same* document as the VM host. Going through `lumo:vm` there would mean
 * the document dialling itself — which `chrome.runtime.connect` does not do (a
 * context never receives its own connection) — and paying a round trip across a
 * boundary that does not exist.
 *
 * Rather than fork the execution path (and re-implement the queue, the output
 * spill, the attachment collection and the abort handling), this drives the real
 * host through an in-memory Port. The host code is untouched: same queue, same
 * `handleMessage`, same result shape. The only thing simulated is the transport.
 *
 * `mcp` calls made by a guest script are answered locally from this context's
 * registry, which is exactly what the side panel used to do over the wire.
 */

import { createToolGateway } from '@/lib/tools/gateway';
import type { NormalizedToolResult, ToolSummary } from '@/lib/tools/gateway';
import { pickServer, pickTool } from '@/lib/tools/resolve';
import type { ShellResult } from '../runtime/execute';
import type { ShellToolContext } from '../descriptor';
import { handleMessage, registerLocalPort, unregisterLocalPort } from './host';
import {
  VM_PORT_NAME,
  type ClientMessage,
  type ExecResultMessage,
  type HostMessage,
  type ToolRequest,
  type ToolResultMessage,
  type ToolSurface,
} from './protocol';

/** The subset of `chrome.runtime.Port` the host actually uses. */
interface LoopbackPort {
  name: string;
  onMessage: {
    addListener(listener: (message: ClientMessage | ToolResultMessage) => void): void;
    removeListener(listener: (message: ClientMessage | ToolResultMessage) => void): void;
  };
  onDisconnect: {
    addListener(listener: () => void): void;
    removeListener(listener: () => void): void;
  };
  postMessage(message: HostMessage): void;
  disconnect(): void;
  /** Deliver a client message to the host. */
  deliver(message: ClientMessage | ToolResultMessage): void;
}

/**
 * Build the two ends of one in-memory Port.
 *
 * `onHostMessage` is what the client side would have received over the wire; the
 * host sees everything posted through `deliver`.
 */
function createLoopback(onHostMessage: (message: HostMessage) => void): LoopbackPort {
  const messageListeners = new Set<(message: ClientMessage | ToolResultMessage) => void>();
  const disconnectListeners = new Set<() => void>();

  const port: LoopbackPort = {
    name: VM_PORT_NAME,
    onMessage: {
      addListener: (listener) => messageListeners.add(listener),
      removeListener: (listener) => messageListeners.delete(listener),
    },
    onDisconnect: {
      addListener: (listener) => disconnectListeners.add(listener),
      removeListener: (listener) => disconnectListeners.delete(listener),
    },
    postMessage: (message) => onHostMessage(message),
    disconnect: () => {
      for (const listener of [...disconnectListeners]) listener();
    },
    deliver: (message) => {
      for (const listener of [...messageListeners]) listener(message);
    },
  };
  return port;
}

/** Freeze the current registry into the surface the guest's `mcp` command sees. */
function freezeSurface(canViewImages: boolean | undefined): ToolSurface {
  const gateway = createToolGateway({ canReadImages: canViewImages });
  const servers = gateway.listServers();
  const tools: ToolSurface['tools'] = {};
  for (const server of servers) tools[server.id] = gateway.listTools(server.id);
  return { servers, tools };
}

/**
 * Run one guest command in-process.
 *
 * Mirrors `executeUnkernel`'s result shape exactly, so the tool layer cannot tell
 * which path ran.
 */
export async function executeUnkernelLocally(
  context: ShellToolContext,
  input: { command: string; cwd?: string; timeoutMs?: number },
  signal?: AbortSignal,
): Promise<ShellResult> {
  if (signal?.aborted) {
    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  }

  const gateway = createToolGateway({ canReadImages: context.canViewImages });
  const id = crypto.randomUUID();
  const surface = freezeSurface(context.canViewImages);

  return await new Promise<ShellResult>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      unregisterLocalPort(port as unknown as chrome.runtime.Port);
      fn();
    };

    const port = createLoopback((message) => {
      // The client side of the loop: answer tool calls from this context's
      // registry and settle on the terminal message.
      if (message.type === 'tool-call') {
        void answerToolCall(message);
        return;
      }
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
      }
    });

    const answerToolCall = async (
      message: Extract<HostMessage, { type: 'tool-call' }>,
    ): Promise<void> => {
      let result: ToolResultMessage;
      try {
        const request: ToolRequest = message.request;
        const value: NormalizedToolResult = await gateway.invoke(
          request.serverId,
          request.toolName,
          request.params,
          {
            ...(context.conversationId ? { conversationId: context.conversationId } : {}),
            ...(signal ? { signal } : {}),
          },
        );
        result = { type: 'tool-result', callId: message.callId, ok: true, value };
      } catch (error) {
        result = {
          type: 'tool-result',
          callId: message.callId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      port.deliver(result);
    };

    const onAbort = (): void => {
      port.deliver({ type: 'abort', id });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    // Wire the client→host direction the way `startVmHost` wires a real port.
    //
    // The host answers a tool call by posting `tool-call` and waiting for
    // `tool-result`; that reply is a *client* message and only reaches the
    // pending map if something hands it to `handleMessage`. Skipping this is
    // exactly why every `mcp call` inside the VM (builtin, WebMCP or HTTP)
    // stayed "Running" forever: `list` never crosses the port, so it looked
    // healthy while `call` was dead.
    port.onMessage.addListener((message) => {
      handleMessage(port as unknown as chrome.runtime.Port, message);
    });

    registerLocalPort(port as unknown as chrome.runtime.Port);
    // Post (not call) so `exec` takes the same path as every other message.
    port.deliver({
      type: 'exec',
      id,
      command: input.command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
      ...(context.conversationId ? { conversationId: context.conversationId } : {}),
      surface,
    });
  });
}

/** Re-exported for callers that only need the resolution helpers. */
export { pickServer, pickTool };
export type { ToolSummary };
