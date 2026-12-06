/**
 * The turn host's side of the privileged bridge.
 *
 * Everything here exists because an offscreen document only receives
 * `chrome.runtime`: no storage, no tabs, no debugger, no identity, no
 * notifications. The worker owns those APIs; this module turns the host's needs
 * into request/response messages and installs the adapters that let the rest of
 * the code stay unaware of the difference.
 *
 * Failure policy: a bridge call rejects with the worker's message. Callers either
 * degrade (a storage read that fails leaves the shipped default) or surface it;
 * nothing here swallows an error silently.
 */

import {
  BRIDGE_MARKER,
  BROKERED_TOOL_GRACE_MS,
  BROKERED_TOOL_TIMEOUT_MS,
  declaredToolBudgetMs,
  type BridgeBroadcast,
  type BridgeRequest,
  type BridgeResponse,
  type BrokeredServer,
  type ToolInvokeContext,
} from '@/lib/platform/runtime-bridge';
import {
  emitRemoteStorageChange,
  installRemoteStorage,
  type RemoteStorageAdapter,
  type StorageAreaName,
} from '@/lib/platform/runtime-storage';
import { installRemoteIdentity } from '@/lib/platform/runtime-identity';

/** Default wait for a bridge call. Tool invocations get their own, longer one. */
const CALL_TIMEOUT_MS = 60_000;
/**
 * The host waits slightly longer than the worker's own tool deadline, so a slow
 * tool is reported by the worker (with the real error) rather than by a race
 * here. The timeout exists to break a wedged channel — a worker killed mid-call,
 * a reply that never arrives — which would otherwise hang the shell command that
 * called the tool.
 */
/**
 * The host's own wait for one call.
 *
 * A tool that declared a longer budget (WebMCP page tools may ask for minutes)
 * keeps it: the worker is waiting that long, so the host must outlast it rather
 * than cutting a legitimate call at the shared backstop. Everything else gets the
 * backstop plus a grace period, so the worker's precise error usually wins.
 */
function hostToolTimeoutMs(params: unknown): number {
  return Math.max(BROKERED_TOOL_TIMEOUT_MS, declaredToolBudgetMs(params) ?? 0) + BROKERED_TOOL_GRACE_MS;
}

/** Send one request to the service worker and unwrap its answer. */
async function send<T>(request: BridgeRequest, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
  const runtime = typeof chrome === 'undefined' ? undefined : chrome.runtime;
  if (!runtime?.sendMessage) throw new Error('chrome.runtime is unavailable in this context');

  let timer: ReturnType<typeof setTimeout> | null = null;
  const messagePromise = runtime.sendMessage(request) as Promise<BridgeResponse<T> | undefined>;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `The extension background did not answer "${String(
              (request as Record<string, unknown>)[BRIDGE_MARKER],
            )}" within ${Math.round(timeoutMs / 1000)}s`,
          ),
        ),
      timeoutMs,
    );
  });

  let response: BridgeResponse<T> | undefined;
  try {
    response = await Promise.race([messagePromise, timeoutPromise]);
  } finally {
    // The timer must not outlive the call: every bridge request would otherwise
    // keep a pending timer alive in the offscreen document.
    if (timer) clearTimeout(timer);
  }

  if (!response || typeof response !== 'object' || !('ok' in response)) {
    throw new Error('The extension background returned no bridge response');
  }
  if (!response.ok) throw new Error(response.error);
  return response.value;
}

const storageAdapter: RemoteStorageAdapter = {
  get: (area, keys) => send({ [BRIDGE_MARKER]: 'storage:get', area, keys: keys ?? null }),
  set: (area, values) => send({ [BRIDGE_MARKER]: 'storage:set', area, values }),
  remove: (area, keys) => send({ [BRIDGE_MARKER]: 'storage:remove', area, keys }),
};

/** Tool catalog change subscribers. */
const catalogListeners = new Set<() => void>();
let bridgeInstalled = false;

/**
 * Install the host adapters and start listening for worker broadcasts.
 *
 * Idempotent: the offscreen document can be re-created, but several modules ask
 * for the bridge during startup.
 */
export function installHostBridge(): void {
  if (bridgeInstalled) return;
  bridgeInstalled = true;

  installRemoteStorage({
    get: (area: StorageAreaName, keys) => storageAdapter.get(area, keys),
    set: (area: StorageAreaName, values) => storageAdapter.set(area, values),
    remove: (area: StorageAreaName, keys) => storageAdapter.remove(area, keys),
  });

  installRemoteIdentity((url, interactive) =>
    send<string | undefined>({ [BRIDGE_MARKER]: 'identity:web-auth-flow', url, interactive }),
  );

  chrome.runtime.onMessage.addListener((message: unknown) => {
    const broadcast = asBridgeBroadcast(message);
    // Not ours: the page protocol, WebMCP and the event bus deliver the same
    // way, and returning `true` would swallow their responses.
    if (!broadcast) return false;

    if (broadcast[BRIDGE_MARKER] === 'storage:changed') {
      emitRemoteStorageChange(broadcast.area, broadcast.changes);
      return false;
    }
    for (const listener of [...catalogListeners]) {
      try {
        listener();
      } catch (error) {
        console.error('[Lumo] tool catalog listener threw:', error);
      }
    }
    return false;
  });
}

function asBridgeBroadcast(message: unknown): BridgeBroadcast | null {
  if (!message || typeof message !== 'object') return null;
  const marker = (message as Record<string, unknown>)[BRIDGE_MARKER];
  return marker === 'storage:changed' || marker === 'tools:changed'
    ? (message as BridgeBroadcast)
    : null;
}

/**
 * Paint the toolbar badge.
 *
 * Fire-and-forget from the host's perspective: a failed badge update must not
 * affect the turn, and the next change re-sends the whole count anyway.
 */
export async function setBadge(count: number): Promise<void> {
  await send({ [BRIDGE_MARKER]: 'badge:set', count });
}

/** Subscribe to "the worker's tool surface changed". */
export function onToolCatalogChanged(listener: () => void): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

/** The tool surface the worker can execute on the host's behalf. */
export function fetchToolCatalog(): Promise<BrokeredServer[]> {
  return send<BrokeredServer[]>({ [BRIDGE_MARKER]: 'tools:catalog' });
}

/**
 * Ask the worker to run one tool call.
 *
 * Aborting rejects with an `AbortError` and tells the worker to abort its copy,
 * so a Stop does not leave a long tool (a page wait, a screenshot) running for
 * nobody. The result may still be produced by the worker; it is simply dropped.
 */
/**
 * Recent brokered tool calls, for diagnostics.
 *
 * A hang is invisible from outside the offscreen document; this ring is what the
 * devtools/E2E can read (`__lumoTurnHost.debugBrokerTrace()`) to see which call
 * never finished and for how long it had been running.
 */
const TRACE_LIMIT = 40;
const invocationTrace: string[] = [];

function trace(line: string): void {
  invocationTrace.push(`${new Date().toISOString()} ${line}`);
  if (invocationTrace.length > TRACE_LIMIT) invocationTrace.shift();
}

/** The last tool calls the host brokered, oldest first. */
export function brokeredInvocationTrace(): string[] {
  return [...invocationTrace];
}

export async function invokeBrokeredTool(options: {
  id: string;
  serverId: string;
  toolName: string;
  params: unknown;
  context?: ToolInvokeContext;
  signal?: AbortSignal;
}): Promise<unknown> {
  const { id, signal } = options;
  if (signal?.aborted) throw abortError();

  const label = `${options.serverId}.${options.toolName}`;
  const startedAt = Date.now();
  trace(`start ${label} (${id})`);

  // At most one cancel per invocation: the abort path and the failure path can
  // both want to release the call, and the worker only needs to hear it once.
  let cancelSent = false;
  const requestCancel = (): void => {
    if (cancelSent) return;
    cancelSent = true;
    void send({ [BRIDGE_MARKER]: 'tools:cancel', id }).catch(() => {});
  };

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      requestCancel();
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  try {
    const result = await Promise.race([
      send<unknown>(
        {
          [BRIDGE_MARKER]: 'tools:invoke',
          id,
          serverId: options.serverId,
          toolName: options.toolName,
          params: options.params,
          ...(options.context ? { context: options.context } : {}),
        },
        hostToolTimeoutMs(options.params),
      ),
      aborted,
    ]);
    trace(`done ${label} in ${Date.now() - startedAt}ms`);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    trace(`fail ${label} after ${Date.now() - startedAt}ms: ${message}`);
    // A call that never reached the worker, or was abandoned here, must not leave
    // the worker running it: release whatever it holds.
    if (/did not answer|aborted/i.test(message)) requestCancel();
    throw error;
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}
