/**
 * Opening the sessions this context owns.
 *
 * Connection is split from registration (`./register`) because the two have
 * different costs and different failure modes: registration is local and cheap,
 * connection is network I/O that may never answer. Mixing them is what once held
 * the options page on a spinner for as long as a dead endpoint took to fail.
 *
 * Which servers this pass opens is *derived*, never listed — see
 * `./execution-owner`. That single predicate is read here and by the worker when
 * it exports its catalog, which is what keeps the two halves of a split registry
 * from drifting apart.
 */

import { mcpRegistry } from './registry';
import { initMcpRegistry } from './register';
import { isBrokered } from './broker-state';
import { mcpExecutionOwner } from './execution-owner';

/**
 * Open the sessions this context owes.
 *
 * A transport owned by the running context has to have a session *here*, because
 * the worker's catalog exports only what the worker executes. A mirror of a
 * worker-owned server is skipped: connecting it would be this context claiming a
 * session it does not have.
 *
 * Safe to call as often as a caller likes. A live session is skipped; a server
 * that errored, lost its Port or is waiting for a grant is retried, which is what
 * makes "install or approve the extension, then send a message" work with no
 * reload. Concurrent calls are harmless because every server's own `connect()` is
 * single-flight.
 */
export async function connectOwnedServers(): Promise<void> {
  const brokered = isBrokered();
  const pending = mcpRegistry.getAllServers().filter((server) => {
    const info = server.getInfo();
    if (!info.enabled) return false;
    if (brokered && mcpExecutionOwner(info.transport) === 'worker') return false;
    // Status is read before `connect()`, so `connecting` still counts as owed:
    // the per-server guard, not this filter, is what deduplicates a race.
    return server.getStatus() !== 'connected';
  });

  await Promise.allSettled(pending.map((server) => server.connect()));
  mcpRegistry.notifyChange();
}

/**
 * Register servers and open the sessions this context owes — without blocking.
 *
 * The one entry point for "this context is ready to execute tools". It is called
 * where a context becomes able to run a turn: the offscreen host's boot, and the
 * start of every turn. The turn boundary matters because a host never regains the
 * user's attention — there is no `focus`/`visibilitychange` to hang the
 * extension-provider retry on out here — so "a turn started" is that signal.
 *
 * Deliberately not awaited: an external endpoint may never answer, and a first
 * token must not queue behind it. A tool that lands late is missing from one step,
 * not from the conversation.
 */
export function startMcpRuntime(): void {
  void initBuiltinMcpServers().catch((error) =>
    console.error('[Lumo] Failed to start the MCP runtime:', error),
  );
}

/**
 * Register everything, then wait for every server this context executes to finish
 * connecting.
 *
 * Kept for callers that want the connected state in hand (the background worker
 * logs it once at startup). Any *page* should prefer the split:
 * `await initMcpRegistry()` before the first frame, `connectAllInBackground()`
 * after it. Awaiting connections in a render path is what held the options page on
 * a spinner for as long as a remote server took to fail.
 *
 * Safe to call multiple times — registration is single-flight and `connect()` is
 * itself serialised per server.
 */
export async function initBuiltinMcpServers(): Promise<void> {
  await initMcpRegistry();
  await connectOwnedServers();
}

/**
 * Open only the sessions the *worker* owns: its built-ins and the page servers.
 *
 * The worker is the context that exports those as `tools:catalog` and executes
 * them on the host's behalf, so they have to be connected here — the catalogue
 * marks a server `connected` and `registry.getTool` refuses anything else.
 *
 * What it does not owe is a session for a transport the *turn host* owns
 * (HTTP/SSE endpoints, extension providers): the worker never runs a turn, so
 * that connection would be a second, unused one — another SSE stream and another
 * OAuth consumer for a server the host already holds.
 */
export async function connectWorkerServers(): Promise<void> {
  await initMcpRegistry();
  const pending = mcpRegistry.getAllServers().filter((server) => {
    const info = server.getInfo();
    if (!info.enabled) return false;
    if (mcpExecutionOwner(info.transport) !== 'worker') return false;
    // Status is read before `connect()`, so `connecting` still counts as owed:
    // the per-server guard, not this filter, is what deduplicates a race.
    return server.getStatus() !== 'connected';
  });

  await Promise.allSettled(pending.map((server) => server.connect()));
  mcpRegistry.notifyChange();
}

/**
 * Open the owed sessions without awaiting the result.
 *
 * This is the only connection entry point a page may use. Progress and failure
 * reach the UI through `mcpRegistry.subscribe`, per server, so one stalled endpoint
 * can neither delay the first frame nor blank the whole list.
 */
export function connectAllInBackground(): void {
  void connectOwnedServers().catch((error) => {
    // `connectOwnedServers` settles every promise individually; this only catches
    // a synchronous throw from the pass itself.
    console.warn('[lumo] MCP connect pass failed:', error);
  });
}
