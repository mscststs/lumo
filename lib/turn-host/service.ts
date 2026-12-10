/**
 * The service worker's side of the turn-host bridge.
 *
 * The worker is the only context with the full `chrome.*` surface, and it is the
 * one place that already owns long-lived work (network and console collectors,
 * the context menu, the notification click). The offscreen turn host asks it to:
 *
 * - read and write `chrome.storage` (the host has no storage API at all),
 * - list and execute the built-in MCP tools (tabs, scripting, debugger, cookies,
 *   downloads, history, bookmarks, tab groups, WebMCP page tools),
 * - run an OAuth consent flow (`chrome.identity`),
 * - show the completion notification.
 *
 * Every handler is a short, stateless call: the worker may be terminated between
 * any two of them, and `runtime.sendMessage` re-creates it on demand. That is
 * exactly why the *turn* lives in the offscreen document instead — a message
 * handler that streamed a model reply would be killed after ~6 minutes.
 *
 * All listeners are registered synchronously from `entrypoints/background.ts`,
 * so the worker replays events to a restarted instance.
 */

import { mcpRegistry } from '@/lib/mcp/registry';
import { initMcpRegistry } from '@/lib/mcp';
import { parseToolCallArguments } from '@/lib/mcp/argument-normalization';
import { normalizeToCallToolResult } from '@/lib/mcp/registry';
import type { McpServerInfo, McpToolDefinition } from '@/lib/mcp/types';
import type { AnyTool } from '@/lib/mcp/types';
import {
  BRIDGE_MARKER,
  BROKERED_TOOL_TIMEOUT_MS,
  asBridgeRequest,
  declaredToolBudgetMs,
  type BridgeRequest,
  type BridgeResponse,
  type BrokeredServer,
  type ToolInvokeContext,
} from '@/lib/platform/runtime-bridge';
import { storageGet, storageRemove, storageSet } from '@/lib/platform/runtime-storage';
import { notifyTurnComplete } from '@/lib/platform/turn-notifier';
import { applyBadge } from '@/lib/turn-host/badge';
import { webMcpFlatToolName } from '@/lib/mcp/webmcp-server';
import { mcpExecutionOwner } from '@/lib/mcp/execution-owner';

/** In-flight tool calls, so `tools:cancel` can reach the right one. */
const inFlight = new Map<string, AbortController>();

let registered = false;
let broadcastTimer: ReturnType<typeof setTimeout> | null = null;

/** Register once, synchronously, from the background entrypoint. */
export function registerTurnHostService(): void {
  if (registered) return;
  registered = true;

  chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    const request = asBridgeRequest(message);
    if (!request) return false;
    void handleBridgeRequest(request).then(
      (value) => sendResponse({ ok: true, value } satisfies BridgeResponse<unknown>),
      (error: unknown) =>
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        } satisfies BridgeResponse<unknown>),
    );
    // Keep the channel open for the async handler above.
    return true;
  });

  // The offscreen host never sees `chrome.storage.onChanged`; rebroadcast it.
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' && areaName !== 'session') return;
    broadcast({ [BRIDGE_MARKER]: 'storage:changed', area: areaName, changes });
  });

  // The host mirrors this registry's tool surface; tell it when it moved.
  mcpRegistry.subscribe(scheduleToolsChangedBroadcast);

  // A badge painted in a previous browser session (or before an update) would
  // otherwise claim work that no longer exists. Nothing can be running yet, so
  // clearing unconditionally is correct.
  chrome.runtime.onStartup.addListener(() => applyBadge(0));
  chrome.runtime.onInstalled.addListener(() => applyBadge(0));
}

/**
 * Whether the offscreen host document exists right now.
 *
 * `runtime.sendMessage` with no listener rejects *and* makes Chrome log an
 * "Unchecked runtime.lastError: Could not establish connection" warning, which
 * looks like a fault in the user's console. The host is the only consumer of
 * these broadcasts, and `getContexts` answers the question before we ask it.
 * Older engines without the API get the message anyway (and their warning).
 */
async function hasHostContext(): Promise<boolean> {
  const getContexts = chrome.runtime.getContexts;
  if (!getContexts) return true;
  try {
    return (await getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0;
  } catch {
    return true;
  }
}

function broadcast(message: unknown): void {
  void hasHostContext()
    .then((present) => {
      if (!present) return;
      try {
        // Fire-and-forget: the host can close between the check and the send.
        void chrome.runtime.sendMessage(message).catch(() => {});
      } catch {
        // No receiver at all; nothing to tell.
      }
    })
    .catch(() => {});
}

function scheduleToolsChangedBroadcast(): void {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    broadcast({ [BRIDGE_MARKER]: 'tools:changed' });
  }, 250);
}

export async function handleBridgeRequest(request: BridgeRequest): Promise<unknown> {
  const kind = request[BRIDGE_MARKER];
  switch (kind) {
    case 'storage:get':
      return storageGet(request.area, request.keys ?? null);
    case 'storage:set':
      await storageSet(request.area, request.values);
      return null;
    case 'storage:remove':
      await storageRemove(request.area, request.keys);
      return null;
    case 'tools:catalog':
      return buildCatalog();
    case 'tools:invoke':
      return invokeTool(request);
    case 'tools:cancel':
      inFlight.get(request.id)?.abort();
      return null;
    case 'identity:web-auth-flow':
      return chrome.identity.launchWebAuthFlow({
        url: request.url,
        interactive: request.interactive,
      });
    case 'badge:set':
      applyBadge(request.count);
      return null;
    case 'notify:turn-complete':
      // The host already applied the mode; `always` keeps this call about the
      // side effect only.
      await notifyTurnComplete('always', request.options);
      return null;
  }
}

/**
 * Snapshot the tool surface for the host.
 *
 * `getTools()` reports the CLI names (short for WebMCP pages) while
 * `getAITools()` reports the model-visible flat names; both must be preserved so
/**
 * Snapshot the tool surface for the host.
 *
 * `getTools()` reports the CLI names (short for WebMCP pages) while
 * `getAITools()` reports the model-visible flat names; both must be preserved so
 * a stored tool call still replays and the model keeps seeing the same names.
 */
async function buildCatalog(): Promise<BrokeredServer[]> {
  await initMcpRegistry();

  const catalog: BrokeredServer[] = [];
  for (const server of mcpRegistry.getAllServers()) {
    const info = server.getInfo();
    if (!info.enabled) continue;
    // Only the transports this worker executes; the host opens the rest itself.
    if (mcpExecutionOwner(info.transport) !== 'worker') continue;

    let aiTools: Record<string, AnyTool> = {};
    try {
      aiTools = server.getAITools();
    } catch (error) {
      console.error(`[Lumo] Failed to describe tools for ${info.id}:`, error);
    }

    const tools: BrokeredServer['tools'] = server.getTools().map((definition) => {
      const aiName = resolveAiName(definition, info, aiTools);
      return {
        name: definition.name,
        description: definition.description,
        inputSchema: definition.inputSchema,
        ...(aiName !== definition.name ? { aiName } : {}),
      };
    });

    catalog.push({ info, status: server.getStatus(), tools });
  }
  return catalog;
}

function resolveAiName(
  definition: McpToolDefinition,
  info: McpServerInfo,
  aiTools: Record<string, AnyTool>,
): string {
  if (aiTools[definition.name]) return definition.name;
  // WebMCP page tools expose the globally unique name to the model while the
  // CLI keeps the short one.
  const tabId = info.page?.tabId;
  if (tabId !== undefined) {
    const flat = webMcpFlatToolName(tabId, definition.name);
    if (aiTools[flat]) return flat;
  }
  return definition.name;
}

/** Resolve when `signal` aborts, so a call can settle without the tool's help. */
function rejectionOnAbort(signal: AbortSignal, describe: () => Error): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(describe());
      return;
    }
    signal.addEventListener('abort', () => reject(describe()), { once: true });
  });
}

/**
 * Execute one tool, bounded.
 *
 * The bound is the whole point. A tool can await a page that navigated away, a
 * debugger command for a closed target, or a page tool that never resolves — none
 * of which reads the abort signal. Without a deadline the worker's handler (and
 * therefore the host's `sendMessage`, and therefore the shell command that called
 * it) waits forever, which is what "调用工具卡死" looks like from the panel.
 *
 * Racing also makes `tools:cancel` work for tools that ignore the signal: the
 * cancellation rejects the race immediately, the reply goes out, and the orphaned
 * tool promise is discarded.
 */
async function invokeTool(
  request: Extract<BridgeRequest, { [BRIDGE_MARKER]: 'tools:invoke' }>,
): Promise<unknown> {
  // Register the cancellation handle before any await: a `tools:cancel` can
  // arrive while the registry is still being prepared (a freshly woken worker),
  // and a cancel that arrives before registration would be silently lost.
  const controller = new AbortController();
  inFlight.set(request.id, controller);

  // A tool that declared its own budget keeps it (WebMCP page tools can ask for
  // minutes); everything else gets the shared backstop.
  const budget = Math.max(BROKERED_TOOL_TIMEOUT_MS, declaredToolBudgetMs(request.params) ?? 0);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, budget);

  const work = (async () => {
    await initMcpRegistry();
    if (controller.signal.aborted) throw new Error('aborted');

    const context: ToolInvokeContext | undefined = request.context;
    const tool = mcpRegistry.getTool(request.serverId, request.toolName, context);
    if (!tool) {
      throw new Error(`Tool "${request.toolName}" from "${request.serverId}" is unavailable`);
    }
    const execute = (tool as { execute?: (input: unknown, options: unknown) => Promise<unknown> })
      .execute;
    if (typeof execute !== 'function') {
      throw new Error(`Tool "${request.toolName}" cannot be executed`);
    }
    // The parameters arrive as the model wrote them, so they go through the same
    // coercion and schema parse as every other execution boundary: a declared
    // default has to exist here too, and a call the tool cannot run has to become
    // an error the model can read rather than an executed nonsense call.
    const prepared = await parseToolCallArguments(tool, request.params, request.toolName);
    if (!prepared.ok) throw new Error(prepared.message);
    const params = prepared.value;
    return execute.call(tool, params, {
      toolCallId: request.id,
      messages: [],
      abortSignal: controller.signal,
    });
  })();

  try {
    const result = await Promise.race([
      work,
      rejectionOnAbort(controller.signal, () =>
        timedOut
          ? new Error(
              `Tool "${request.toolName}" did not finish within ${Math.round(budget / 1000)}s and was abandoned.`,
            )
          : new Error('aborted'),
      ),
    ]);
    return normalizeToCallToolResult(result);
  } finally {
    clearTimeout(timer);
    inFlight.delete(request.id);
  }
}
