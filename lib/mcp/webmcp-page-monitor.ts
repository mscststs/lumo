/**
 * MAIN-world WebMCP monitor.
 *
 * Owns the page-side state machine: discovering tools, reporting them to the
 * ISOLATED-world bridge, executing tool calls, and recovering when the bridge
 * is replaced by an extension reload.
 *
 * Deliberately independent of the entrypoint so the lifecycle can be exercised
 * in tests: `startWebMcpPageMonitor()` returns a disposer that removes every
 * listener and timer it installed.
 *
 * Reporting is asynchronous because `document.modelContext.getTools()` returns
 * a promise. Reports are serialised through a monotonically increasing sequence
 * number: an older `getTools()` result that resolves after a newer one is
 * dropped instead of overwriting fresh state.
 */

import type { WebMcpToolInfo } from './types';
import type { WebMcpExecuteToolResponse } from './webmcp-messages';
import {
  executePageTool,
  getPageModelContextStatus,
  listPageTools,
  onPageToolsChanged,
} from './webmcp-page-api';

/** Give page scripts a moment after DOMContentLoaded before the first report. */
const DEFAULT_INITIAL_DELAY_MS = 50;

/**
 * Visible-only reconciliation. `toolchange` is the primary signal; this is the
 * backstop for engines/pages where the event does not fire (SPA registration is
 * the case that originally produced an empty tool list). Deduplicated, so an
 * unchanged list costs one `getTools()` and no storage write.
 *
 * The loop is gated on the page exposing a WebMCP surface at all, and it retires
 * itself after a few consecutive empty reports: on an ordinary page neither the
 * event nor a tool list can ever appear, so polling there is a wakeup that buys
 * nothing. A registration that lands later announces it through `toolchange`,
 * which starts the loop again.
 */
const DEFAULT_RECONCILE_INTERVAL_MS = 10_000;

/** Consecutive empty reconciliations before the loop stops itself. */
const RECONCILE_MAX_EMPTY_TICKS = 3;

/**
 * A bridge that reported `bridge-gone` may come back when the service worker
 * restarts and re-injects it. Keep probing for a bounded window instead of
 * silencing the page forever.
 */
const BRIDGE_RETRY_INTERVAL_MS = 2_000;
const BRIDGE_RETRY_ATTEMPTS = 15;

interface WebMcpPageMonitorOptions {
  /** Delay before the first report. */
  initialDelayMs?: number;
  /** Visible-only reconciliation interval. */
  reconcileIntervalMs?: number;
  /** Interval between bridge-recovery probes. */
  bridgeRetryIntervalMs?: number;
  /** Number of recovery probes after `bridge-gone`. */
  bridgeRetryAttempts?: number;
}

export function startWebMcpPageMonitor(
  options: WebMcpPageMonitorOptions = {},
): () => void {
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const reconcileIntervalMs =
    options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
  const bridgeRetryIntervalMs =
    options.bridgeRetryIntervalMs ?? BRIDGE_RETRY_INTERVAL_MS;
  const bridgeRetryAttempts =
    options.bridgeRetryAttempts ?? BRIDGE_RETRY_ATTEMPTS;

  let disposed = false;
  /** Cleared by `bridge-gone`, restored by any message from a fresh bridge. */
  let bridgeAlive = true;
  let reportSeq = 0;
  let lastReportedSignature = '';
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let reconcileTimer: ReturnType<typeof setInterval> | null = null;
  let bridgeRetryTimer: ReturnType<typeof setInterval> | null = null;

  console.debug('[Lumo WebMCP] page monitor ready', getPageModelContextStatus());

  function post(message: Record<string, unknown>): void {
    if (disposed) return;
    window.postMessage(message, '*');
  }

  function toolsSignature(tools: WebMcpToolInfo[]): string {
    return tools
      .map((tool) => {
        let schema: string;
        try {
          schema = JSON.stringify(tool.inputSchema) ?? '';
        } catch {
          schema = String(tool.inputSchema);
        }
        return `${tool.name}\u0000${tool.description}\u0000${schema}`;
      })
      .join('\u0001');
  }

  /**
   * Collect the current tool list and report it.
   *
   * `force` bypasses the bridge-liveness gate (used for explicit requests and
   * recovery probes); `dedupe` suppresses reports whose list is unchanged
   * (used by the reconciliation timer).
   *
   * Resolves to the number of tools this page exposes, or `null` when the pass
   * produced no answer at all (discovery failed, a newer pass superseded this
   * one, or the bridge is gone). The reconciliation loop needs the count to
   * decide whether it still has anything to watch for.
   */
  async function collectAndReport(
    force: boolean,
    dedupe: boolean,
  ): Promise<number | null> {
    const seq = ++reportSeq;

    let tools: WebMcpToolInfo[];
    try {
      tools = await listPageTools();
    } catch (error) {
      console.debug('[Lumo WebMCP] tool discovery failed', error);
      return null;
    }

    if (disposed || seq !== reportSeq) return null;
    if (!bridgeAlive && !force) return null;

    const signature = toolsSignature(tools);
    if (dedupe && signature === lastReportedSignature) return tools.length;
    lastReportedSignature = signature;

    post({
      type: 'webmcp:tools-report',
      tools,
      pageTitle: document.title,
      pageUrl: location.href,
    });
    console.debug(`[Lumo WebMCP] reported ${tools.length} tool(s)`);
    return tools.length;
  }

  function reportTools(force = false, dedupe = false): void {
    if (disposed) return;
    if (!bridgeAlive && !force) return;
    void collectAndReport(force, dedupe);
  }

  async function runTool(
    executionId: string,
    toolName: string,
    args: unknown,
  ): Promise<void> {
    let outcome: WebMcpExecuteToolResponse;
    try {
      outcome = await executePageTool(toolName, args);
    } catch (error) {
      outcome = {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    post({
      type: 'webmcp:execute-result',
      executionId,
      success: outcome.success,
      ...(outcome.result === undefined ? {} : { result: outcome.result }),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    });
    const execution = outcome.success ? 'ok' : (outcome.error ?? 'failed');
    console.debug(`[Lumo WebMCP] execute ${toolName}: ${execution}`);
  }

  function stopBridgeRetry(): void {
    if (bridgeRetryTimer === null) return;
    clearInterval(bridgeRetryTimer);
    bridgeRetryTimer = null;
  }

  function scheduleBridgeRetry(): void {
    if (disposed || bridgeRetryTimer !== null) return;
    let attempts = 0;
    bridgeRetryTimer = setInterval(() => {
      attempts += 1;
      if (
        bridgeAlive ||
        attempts > bridgeRetryAttempts ||
        document.visibilityState === 'hidden'
      ) {
        stopBridgeRetry();
        return;
      }
      // A live bridge relays the report; a dead one has no listener, so the
      // post is dropped harmlessly.
      reportTools(true);
    }, bridgeRetryIntervalMs);
  }

  function markBridgeAlive(): void {
    if (!bridgeAlive) console.debug('[Lumo WebMCP] bridge reconnected');
    bridgeAlive = true;
    stopBridgeRetry();
  }

  const onWindowMessage = (event: MessageEvent): void => {
    if (event.source !== window) return;
    const data: unknown = event.data;
    if (!data || typeof data !== 'object') return;
    const message = data as Record<string, unknown>;
    if (message.source !== 'lumo-extension') return;

    switch (message.type) {
      case 'webmcp:request-tools':
        markBridgeAlive();
        reportTools(true);
        startReconcileLoop();
        break;

      case 'webmcp:execute-tool': {
        const { executionId, toolName } = message;
        if (typeof executionId !== 'string' || typeof toolName !== 'string') {
          return;
        }
        void runTool(executionId, toolName, message.args);
        break;
      }

      case 'webmcp:bridge-ready':
        markBridgeAlive();
        reportTools(true);
        startReconcileLoop();
        break;

      case 'webmcp:bridge-gone':
        if (bridgeAlive) {
          console.debug('[Lumo WebMCP] bridge gone; pausing reports');
        }
        bridgeAlive = false;
        scheduleBridgeRetry();
        break;
    }
  };

  const onVisibilityChange = (): void => {
    if (document.visibilityState !== 'visible') return;
    // Forced: the bridge may have been replaced while the page was hidden.
    reportTools(true, true);
    // A loop that retired itself on empties gets another look now that the user
    // is looking at the page again.
    startReconcileLoop();
  };

  const onPageShow = (): void => {
    // Restored from bfcache: the background dropped this tab's state on unload.
    reportTools(true);
    startReconcileLoop();
  };

  const onBeforeUnload = (): void => {
    if (!bridgeAlive) return;
    post({ type: 'webmcp:unload' });
  };

  function scheduleInitialReport(): void {
    initialTimer = setTimeout(() => {
      initialTimer = null;
      reportTools(true);
    }, initialDelayMs);
  }

  const onDomReady = (): void => scheduleInitialReport();

  function stopReconcileLoop(): void {
    if (reconcileTimer === null) return;
    clearInterval(reconcileTimer);
    reconcileTimer = null;
  }

  function startReconcileLoop(): void {
    if (disposed || reconcileTimer !== null) return;
    // No WebMCP surface means no tool list and no `toolchange`: nothing to
    // reconcile, ever. This is the ordinary page.
    if (!getPageModelContextStatus().canListTools) return;

    let emptyTicks = 0;
    reconcileTimer = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      if (!bridgeAlive) return;
      void collectAndReport(false, true).then((count) => {
        if (disposed || count === null) return;
        emptyTicks = count > 0 ? 0 : emptyTicks + 1;
        if (emptyTicks >= RECONCILE_MAX_EMPTY_TICKS) stopReconcileLoop();
      });
    }, reconcileIntervalMs);
  }

  window.addEventListener('message', onWindowMessage);
  window.addEventListener('pageshow', onPageShow);
  window.addEventListener('beforeunload', onBeforeUnload);
  document.addEventListener('visibilitychange', onVisibilityChange);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
  } else {
    scheduleInitialReport();
  }

  startReconcileLoop();
  const stopToolChangeListener = onPageToolsChanged(() => {
    // Forced: a tool change is also the cheapest proof that a bridge we gave up
    // on may be back.
    reportTools(true);
    startReconcileLoop();
  });

  return () => {
    if (disposed) return;
    disposed = true;
    reportSeq += 1; // invalidate any in-flight collection

    if (initialTimer !== null) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (reconcileTimer !== null) {
      stopReconcileLoop();
    }
    stopBridgeRetry();

    window.removeEventListener('message', onWindowMessage);
    window.removeEventListener('pageshow', onPageShow);
    window.removeEventListener('beforeunload', onBeforeUnload);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    document.removeEventListener('DOMContentLoaded', onDomReady);
    stopToolChangeListener();
  };
}
