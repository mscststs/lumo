/**
 * The capability index — what this browser can do, in one screen.
 *
 * The tool surface is four tools (`sh` plus three file tools), so the model's
 * only map of the browser is the system prompt. Without a map every conversation
 * spends two or three steps on `mcp list` → `mcp tools <server>` →
 * `mcp describe <tool>` before it can open a tab, and pays that again on the
 * next conversation.
 *
 * Two layers, deliberately:
 *
 *  - A static skeleton for the built-ins. `entrypoints/sidepanel/main.tsx`
 *    intentionally does not await `initBuiltinMcpServers()`, so a message sent
 *    right after the panel opens would otherwise see an empty registry. The
 *    skeleton also keeps the prompt prefix identical across turns, which is
 *    what a provider's prefix cache keys on.
 *  - A dynamic tail for servers this build does not know about: user-configured
 *    MCP endpoints, page-scoped WebMCP servers, approved extension providers.
 *    It lists every server and every tool name; only schemas are deferred. A
 *    silent cap here is what made a page with tools look empty to the model.
 *
 * Schemas stay out: `mcp describe <tool>` prints one on demand. The
 * index costs ~350 tokens where all 27 built-in schemas cost more than ten
 * thousand, which is the line `mcp-command.ts` originally drew — the mistake was
 * dropping tool *names* along with the schemas.
 *
 * It prints **names, not addresses**, and states the calling convention once.
 * A tool's name is its identity (`mcp call page_read`), so repeating
 * `page-interact.` before every tool would spend ~340 characters teaching a
 * mapping the model does not need — and the one thing this section cannot
 * afford is being *silently* unhelpful: the sentence below is the only place a
 * turn says how a capability turns into a call.
 */

import { mcpRegistry } from './registry';
import { BUILTIN_CATALOG, BUILTIN_SERVER_IDS } from './builtin-catalog';
import type { McpServerState } from './types';

/** One-line, length-bounded page title for a prompt row. */
function oneLine(value: string, max = 80): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The built-in half, read from `builtin-catalog.ts`.
 *
 * Rows are data rather than prose: adding a tool there is one row, and the
 * settings page (`describeTools`), `mcp describe` and this index all follow it.
 */
function renderBuiltinSection(): string {
  const rows = BUILTIN_SERVER_IDS.map((id) => {
    const tools = BUILTIN_CATALOG[id].tools.map((tool) =>
      tool.note ? `${tool.name} (${tool.note})` : tool.name,
    );
    return `${id} — ${tools.join(', ')}`;
  });

  return [
    '## Capabilities',
    '',
    // The only statement of the calling convention in a turn. It names all three
    // ways a name becomes a call — plain, qualified, searched — because the
    // failure this replaced was a correct name under a guessed server.
    'Call one as `mcp call <tool> \'<json>\'`; `mcp describe <tool>` prints what it ' +
      'returns and its schema. `<server>.<tool>` addresses a tool whose name two ' +
      'servers share, and `mcp find <keyword>` places a name you cannot.',
    '',
    ...rows,
    '',
    '`page_*` and `browser_navigate` act on the tab this conversation belongs to ' +
      "(the active tab when the side panel follows the window); `tabId` overrides it.",
  ].join('\n');
}

/** The static part of the index, exported for tests and budget checks. */
export const CAPABILITY_INDEX_SKELETON = renderBuiltinSection();

/** Tool names the skeleton covers, per built-in server id. */
export const BUILTIN_SKELETON_TOOLS: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(
    BUILTIN_SERVER_IDS.map((id) => [id, BUILTIN_CATALOG[id].tools.map((tool) => tool.name)]),
  );

function formatServerRow(state: McpServerState): string {
  const names = state.tools.map((tool) => tool.name).join(', ') || '(no tools)';
  const page = state.info.page
    ? [
        state.info.page.title ? `"${oneLine(state.info.page.title)}"` : '',
        state.info.page.url,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  // A server that failed or is still connecting is worth saying out loud: the
  // model should not spend a call discovering it.
  const status = state.status === 'connected' ? '' : ` [${state.status}]`;
  const disabled = state.info.enabled ? '' : ' [disabled]';
  return `${state.info.id} — ${state.info.name}${page ? ` · ${page}` : ''} — ${names}${status}${disabled}`;
}

/**
 * Servers the skeleton does not describe.
 *
 * Built-ins covered by the skeleton are skipped because it already names them;
 * repeating them would double the cost of the one part of the prompt that never
 * changes. Everything else is listed in full — names are cheap, schemas are
 * not, and silent truncation is what made the model believe a page had no
 * tools. `mcp tools <server>` remains the only way to get a schema.
 */
function formatServerTail(states: McpServerState[]): string {
  const rows: string[] = [];

  for (const state of states) {
    if (state.info.builtin && BUILTIN_SKELETON_TOOLS[state.info.id]) continue;
    rows.push(`  ${formatServerRow(state)}`);
  }

  if (rows.length === 0) return '';
  return ['Other MCP servers (same `mcp` commands):', ...rows].join('\n');
}

function compose(states: McpServerState[]): string {
  const tail = formatServerTail(states);
  return tail ? `${CAPABILITY_INDEX_SKELETON}\n\n${tail}` : CAPABILITY_INDEX_SKELETON;
}

let cached: string | undefined;
let subscribed = false;

function ensureInvalidation(): void {
  if (subscribed) return;
  subscribed = true;
  // The registry notifies on register/unregister/connect, which is exactly when
  // the tail can change. The skeleton never does.
  mcpRegistry.subscribe(() => {
    cached = undefined;
  });
}

/**
 * Render the index.
 *
 * @param states Tool surface to describe. Omit to read the registry (cached until
 *   it changes); pass an explicit list in tests and in callers holding a
 *   snapshot.
 */
export function formatCapabilityIndex(states?: McpServerState[]): string {
  if (states) return compose(states);
  ensureInvalidation();
  cached ??= compose(mcpRegistry.getAllStates());
  return cached;
}
