/**
 * The offscreen document's VM host: one port, one queue, one session.
 *
 * This file is only the transport. It accepts the `lumo:vm` port, turns client
 * messages into session work (exec, abort, ping, tool result), and stops a kernel
 * nobody is using. The session itself — kernel, mount, serialisation — lives in
 * `session.ts`, one execution's deadlines and output shape in `exec.ts`, and the
 * tool bridge in `surface-gateway.ts`.
 *
 * The same dispatch is used by the in-process path (`./local`), which is why
 * `handleMessage` is exported rather than being a private listener: after the
 * turn moved into this document, `sh` and the VM share a context, and dialling
 * ourselves over a Port is not possible.
 */

import { onEvent } from '@/lib/platform/event-bus-core';
import { consumePortError } from '@/lib/platform/runtime-errors';
import { runExec } from './exec';
import { vmLog } from './log';
import { VM_PORT_NAME, type ClientMessage, type ToolResultMessage } from './protocol';
import {
  abortExec,
  bootedKernel,
  connectedPortCount,
  enqueueExec,
  markHostDirty,
  registerPort,
  stopIdleKernel,
  unregisterPort,
} from './session';
import { resolveToolResult } from './surface-gateway';

let timer: ReturnType<typeof setInterval> | null = null;

/** How often an idle session is checked. The kernel has its own opinion. */
const IDLE_CHECK_MS = 60_000;

/**
 * Handle one client message.
 *
 * Exported for the in-process path (`./local`): a synthetic port registers itself
 * and calls this directly, so both transports share one dispatch.
 */
export function handleMessage(
  port: chrome.runtime.Port,
  message: ClientMessage | ToolResultMessage,
): void {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'exec') {
    const request = message;
    enqueueExec(
      () => runExec(port, request),
      (error) => {
        // The chain must keep moving, but the caller still deserves an answer.
        try {
          port.postMessage({
            type: 'exec-error',
            id: request.id,
            message: error instanceof Error ? error.message : String(error),
          });
        } catch {
          // The port is gone; nothing left to tell.
        }
      },
    );
    return;
  }

  if (message.type === 'abort') {
    abortExec(message.id);
    return;
  }

  if (message.type === 'ping') {
    try {
      port.postMessage({
        type: 'pong',
        uptimeMs: bootedKernel()?.stats().uptimeMs ?? 0,
        cpus: bootedKernel()?.stats().cpus ?? 0,
        booted: Boolean(bootedKernel()),
      });
    } catch {
      // Nobody is listening any more.
    }
    return;
  }

  if (message.type === 'tool-result') {
    resolveToolResult(message);
  }
}

/** Register a synthetic in-process port (see `./local`). */
export { registerPort as registerLocalPort, unregisterPort as unregisterLocalPort };

/** Register the host once, when the offscreen document loads. */
export function startVmHost(): void {
  if (timer) return;

  // A host command wrote into the mount outside the guest's page cache.
  onEvent('files:changed', () => markHostDirty());

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== VM_PORT_NAME) return;
    registerPort(port);
    port.onMessage.addListener((message: ClientMessage) => handleMessage(port, message));
    port.onDisconnect.addListener(() => {
      // Closures are expected (the panel closed or reloaded); consume the error
      // Chrome recorded so it is not reported as unchecked.
      consumePortError();
      unregisterPort(port);
    });
  });

  timer = setInterval(() => {
    if (connectedPortCount() > 0) return;
    void stopIdleKernel().catch((error) => vmLog('idle stop failed', error));
  }, IDLE_CHECK_MS);
}
