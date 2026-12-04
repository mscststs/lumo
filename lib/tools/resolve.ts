/**
 * Server/tool name resolution, shared by the registry gateway and the Linux
 * host's frozen-surface gateway.
 *
 * Kept free of the registry import on purpose: the experimental shell's offscreen
 * document freezes a tool surface per execution and must resolve names without
 * pulling the MCP client into its bundle.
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
