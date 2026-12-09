/**
 * Server/tool name resolution, shared by the registry gateway and the Linux
 * host's frozen-surface gateway.
 *
 * Kept free of the registry import on purpose: the experimental shell's offscreen
 * document freezes a tool surface per execution and must resolve names without
 * pulling the MCP client into its bundle.
 *
 * Two addresses exist for the same tool, and the difference is deliberate:
 *
 *  - the **name** (`page_read`) is the identity. It is unique across the whole
 *    surface (the registry refuses to expose a second owner of a name), it is
 *    what the capability index prints, and it is what a call should use.
 *  - the **server-qualified address** (`page-interact.page_read`) exists for the
 *    one case the name cannot settle: two servers offering the same tool name
 *    (WebMCP pages do this by design).
 *
 * Requiring the qualified form for every call asked the model to remember a
 * name→server table the prompt never printed, which is how `browser.page_read`
 * happened: a correct tool name under the wrong owner.
 */

/** Loose comparison used for exact matching only — never for prefix routing. */
export function normalizeKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Resolve a server by normalized id or name. */
export function pickServer<T extends { id: string; name: string }>(
  servers: T[],
  query: string,
  describeAvailable: () => string,
): T {
  const wanted = normalizeKey(query);
  const found =
    servers.find((server) => normalizeKey(server.id) === wanted) ??
    servers.find((server) => normalizeKey(server.name) === wanted);
  if (found) return found;
  throw new Error(`Unknown server "${query}". Available: ${describeAvailable()}`);
}

/** The read side of a tool surface: enough to look a tool up by its own name. */
interface ToolSurfaceReader {
  listServers(): ReadonlyArray<{ id: string; enabled: boolean }>;
  listTools(serverId: string): ReadonlyArray<{ name: string }>;
}

/** One tool as a flat-name lookup sees it: its name and who owns it. */
export interface ToolOwner {
  server: string;
  name: string;
}

/**
 * The outcome of a name lookup.
 *
 * `match` is set only when exactly one server offers the name; `matches` carries
 * every hit either way, so a caller can report the qualified addresses instead of
 * silently acting on the first server that happens to be registered.
 */
interface ToolLookup {
  match?: ToolOwner;
  matches: ToolOwner[];
}

/**
 * Resolve a tool by its own name across every server.
 *
 * Exact names win before normalized ones, matching `pickTool`: `page-read` and
 * `page_read` are the same tool, but a literal `page_read` on some server is not
 * overruled by a near miss elsewhere. Disabled servers stay in the candidate set
 * because "it exists but is disabled" is a different, more useful answer than
 * "no such tool" — the invoke path already explains the status.
 */
export function findToolAcrossServers(
  surface: ToolSurfaceReader,
  query: string,
): ToolLookup {
  const candidates: ToolOwner[] = [];
  for (const server of surface.listServers()) {
    for (const tool of surface.listTools(server.id)) {
      candidates.push({ server: server.id, name: tool.name });
    }
  }

  const exact = candidates.filter((tool) => tool.name === query);
  if (exact.length > 0) return settle(exact);

  const wanted = normalizeKey(query);
  return settle(candidates.filter((tool) => normalizeKey(tool.name) === wanted));
}

/** One hit resolves; several stay a list, so ambiguity is never resolved by order. */
function settle(matches: ToolOwner[]): ToolLookup {
  return matches.length === 1 ? { match: matches[0]!, matches } : { matches };
}

/**
 * Server ids close enough to a query to name in an error.
 *
 * A typo'd or abbreviated server (`page`, `net`) is the second-most common way to
 * miss a tool, and `Available: browser, page-interact, …` makes the model scan a
 * list it just failed to read. Naming the one candidate is the whole repair.
 */
export function suggestServers<T extends { id: string }>(
  servers: readonly T[],
  query: string,
  limit = 2,
): T[] {
  const wanted = normalizeKey(query);
  if (wanted.length < 2) return [];
  return servers
    .filter((server) => {
      const key = normalizeKey(server.id);
      return key.length >= 2 && (key.includes(wanted) || wanted.includes(key));
    })
    .slice(0, limit);
}

/** Resolve a tool name, refusing ambiguity instead of picking one. */
export function pickTool<T extends { name: string }>(
  tools: T[],
  serverId: string,
  query: string,
): T {
  const exact = tools.find((tool) => tool.name === query);
  if (exact) return exact;

  const wanted = normalizeKey(query);
  const matches = tools.filter((tool) => normalizeKey(tool.name) === wanted);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous tool "${query}" on ${serverId}: ${matches.map((tool) => tool.name).join(', ')}`,
    );
  }
  throw new Error(
    `Unknown tool "${query}" on ${serverId}. Available: ${tools.map((tool) => tool.name).join(', ')}`,
  );
}
