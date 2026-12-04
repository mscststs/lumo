/**
 * The `sh` tool's declaration, kept free of the runtime.
 *
 * History conversion, the model prompt and the UI all need to name the tool and
 * describe its input, but only execution needs just-bash and QuickJS. Splitting
 * the declaration out means a turn that happens to contain an old `sh` call can
 * be converted back into a model prompt without loading the interpreter, and a
 * single constant names the tool everywhere instead of five literal `'sh'`s.
 */

import { z } from 'zod';
import { mcpToModelOutput } from '@/lib/mcp/registry';

/** The one tool that executes scripts. Referenced by UI, prompt and fingerprint. */
export const SHELL_TOOL_NAME = 'sh';

/** Per-call scope: which conversation owns files the script writes. */
export interface ShellToolContext {
  conversationId?: string;
}

/**
 * The file tools the model keeps in programmatic mode.
 *
 * Everything else the flat list used to expose is reachable from `sh` instead.
 */
export const PROGRAMMATIC_FILE_TOOLS = ['file_read', 'file_write', 'file_edit'] as const;

export const SHELL_INPUT_SCHEMA = z.object({
  command: z.string().describe('Bash script to execute'),
  cwd: z.string().optional().describe('Working directory (default: /)'),
  timeoutMs: z
    .number()
    .optional()
    .describe('Wall-clock limit in milliseconds. Omit for no limit.'),
});

/**
 * The `sh` description: syntax and environment limits, in that order.
 *
 * It stops there on purpose. Strategy (pipeline before program) lives in the
 * programmatic-mode system prompt, and the capability map lives in
 * `lib/mcp/capability-index.ts`; duplicating either here only spends tokens
 * twice and pushes the model toward whichever copy is longest.
 */
export const SHELL_TOOL_DESCRIPTION = [
  'Execute a bash script. The filesystem is shared with file_read/file_write/file_edit',
  '(`/notes.md` and `notes.md` are the same file).',
  '',
  'MCP tools are shell commands:',
  '  mcp list, mcp find <keyword>, mcp tools <server>, mcp describe <server>.<tool>',
  "  mcp call <server>.<tool> '<json>' [--output <path>] [--raw] [--json]",
  '',
  'Pipes, redirections, variables, loops and globs work. Available: rg, grep, sed, awk,',
  'jq, sort, uniq, cut, xargs, curl, tar, zip/unzip, yq, iconv. `node -e` runs JavaScript',
  'for what a pipeline cannot express.',
  '',
  'Not available: sockets, processes, python3, sqlite3, symlinks.',
  '',
  'Output is truncated at 2000 lines / 50k characters and spilled to tmp/; read the rest',
  'with file_read. Never pre-truncate with `head -c`: use `head -n` or `cut -c` for text,',
  'and reserve byte flags (`-c`, `-b`) for binary data. MCP images land in tmp/.',
].join('\n');

/**
 * A definition usable for `convertToModelMessages` without an executor.
 *
 * `toModelOutput` is the only field the AI SDK consults when replaying stored
 * tool results, so this is what lets a transcript written in one mode stay
 * readable in the other.
 */
export const shellToolDescriptor = {
  name: SHELL_TOOL_NAME,
  description: SHELL_TOOL_DESCRIPTION,
  inputSchema: SHELL_INPUT_SCHEMA,
  toModelOutput: (options: { toolCallId: string; input: unknown; output: unknown }) =>
    mcpToModelOutput(options),
} as const;
