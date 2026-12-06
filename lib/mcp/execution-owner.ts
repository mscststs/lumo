/**
 * Who executes a server's tools — and, because of that, who connects it.
 *
 * Two contexts share the registry shape: the service worker and the offscreen
 * turn host. The worker is the only one with the privileged `chrome.*` surface
 * the built-ins are made of (tabs, scripting, debugger, cookies, downloads) and
 * the only one that talks to content scripts, so the WebMCP page servers live
 * there too. The host — which is where a turn actually runs — speaks the
 * remaining transports itself: HTTP/SSE endpoints, and the runtime-Port
 * transport of an extension provider (both measured available inside an
 * offscreen document; see `doc/turn-orchestration.md`).
 *
 * Hence one rule, read from both sides:
 *
 *  - the worker exports what it owns in `tools:catalog` (`lib/turn-host/service.ts`),
 *  - the host opens a session for everything it owns (`connectOwnedServers` in
 *    `lib/mcp/index.ts`).
 *
 * The mapping is a `switch` over the transport union with **no default**, on
 * purpose: adding a transport is a decision about ownership, and this is the one
 * place that has to make it. Hard-coding the two halves separately is what broke
 * first — the host registered every server the catalog does not export and never
 * connected any of them, because "the worker connects everything" was only true
 * of the worker's own registry. Every extension provider and external endpoint
 * then sat at `disconnected` with zero tools, both for the model and for
 * `mcp list`.
 */

import type { McpTransportType } from './types';

/**
 * `worker` — the service worker holds the session and the host mirrors it.
 * `context` — the context that runs a turn holds the session itself.
 */
export type McpExecutionOwner = 'worker' | 'context';

/** Where a transport's session lives. Exhaustive by construction. */
export function mcpExecutionOwner(transport: McpTransportType): McpExecutionOwner {
  switch (transport) {
    case 'builtin':
    case 'webmcp':
      return 'worker';
    case 'http-stream':
    case 'sse':
    case 'extension':
      return 'context';
  }
}
