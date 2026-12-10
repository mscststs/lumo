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
import type { ShellEngine } from './engine';

/** The one tool that executes scripts. Referenced by UI, prompt and fingerprint. */
export const SHELL_TOOL_NAME = 'sh';

/** Per-call scope: which conversation owns files the script writes. */
export interface ShellToolContext {
  conversationId?: string;
  /**
   * Whether the model can consume image output.
   *
   * `false` hides the tools whose only answer is an image from the `mcp` surface
   * this script sees, which is what keeps it consistent with the flat tool list
   * the model was given. Omitted hides nothing, so callers that are not a turn
   * (tests, the debug surface) keep the whole registry.
   */
  canViewImages?: boolean;
}

/**
 * The file tools the model keeps in programmatic mode.
 *
 * Everything else the flat list used to expose is reachable from `sh` instead.
 */
export const PROGRAMMATIC_FILE_TOOLS = ['file_read', 'file_write', 'file_edit'] as const;

export const SHELL_INPUT_SCHEMA = z.object({
  command: z.string().describe('Bash script to execute'),
  cwd: z
    .string()
    .optional()
    .describe('Working directory (default: the shared library root; `/` also names it)'),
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
 *
 * The two engines differ in exactly one thing the model must know before it
 * writes its first path: where the shared file library lives. just-bash's `/`
 * *is* the library; the Linux engine is a real machine whose `/` is its own
 * root, with the library mounted at `$HOME`.
 */
const JUST_BASH_DESCRIPTION = [
  'Execute a bash script. The filesystem is shared with file_read/file_write/file_edit',
  '(`/notes.md` and `notes.md` are the same file).',
  '',
  'MCP tools are shell commands, by name:',
  '  mcp list, mcp find <keyword>, mcp tools <server>, mcp describe <tool>',
  "  mcp call <tool> '<json>' [--output <path>] [--raw] [--json] [--peek <n>]",
  '  <server>.<tool> also works, for a shared name.',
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

const UNKERNEL_DESCRIPTION = [
  'Execute a bash script on a sandboxed Linux VM (Alpine, aarch64) shared by every Lumo',
  'window. The file library is mounted at `$HOME` (`/home/lumo`): `notes.md`,',
  '`$HOME/notes.md` and file_read\'s `notes.md` are the same file. Paths in the skills',
  'index and file tools are relative to `$HOME`: run `sh skills/<name>/<script>` or',
  '`sh ~/skills/...`; never prefix a library path with `/` (`/` is the Linux root and',
  '`/skills` is not a library path). `/tmp` is the library\'s `tmp/`, so spills are',
  'readable by file_read and vice versa.',
  '',
  'Real bash, GNU coreutils, grep/sed/gawk, find, diff, rg, tar/gzip/zip, jq, yq, iconv,',
  'and `node -e` (QuickJS) are available. `curl`/`wget` use the browser\'s fetch.',
  '',
  'MCP tools are shell commands, by name:',
  '  mcp list, mcp find <keyword>, mcp tools <server>, mcp describe <tool>',
  "  mcp call <tool> '<json>' [--output <path>] [--raw] [--json] [--peek <n>]",
  '  <server>.<tool> also works, for a shared name.',
  '',
  'Pipes, redirections, variables, loops and globs work. Background processes are stopped',
  'when the script ends. There is no guest network: `apk add` is refused and `pip`/`npm`',
  'are blocked. No symlinks or hard links in the library.',
  '',
  'Output is truncated at 2000 lines / 50k characters and spilled to tmp/; read the rest',
  'with file_read. Never pre-truncate with `head -c`: use `head -n` or `cut -c` for text,',
  'and reserve byte flags (`-c`, `-b`) for binary data. MCP images land in tmp/.',
].join('\n');

/** The shipped just-bash description, kept as a named export for callers. */
export const SHELL_TOOL_DESCRIPTION = JUST_BASH_DESCRIPTION;

/** The description for a specific backend. */
export function shellToolDescription(engine: ShellEngine = 'just-bash'): string {
  return engine === 'unkernel' ? UNKERNEL_DESCRIPTION : JUST_BASH_DESCRIPTION;
}

/**
 * A definition usable for `convertToModelMessages` without an executor.
 *
 * `toModelOutput` is the only field the AI SDK consults when replaying stored
 * tool results, so this is what lets a transcript written in one mode stay
 * readable in the other.
 */
export function shellToolDescriptor(engine: ShellEngine = 'just-bash') {
  return {
    name: SHELL_TOOL_NAME,
    description: shellToolDescription(engine),
    inputSchema: SHELL_INPUT_SCHEMA,
    toModelOutput: (options: { toolCallId: string; input: unknown; output: unknown }) =>
      mcpToModelOutput(options),
  } as const;
}

/** The default descriptor: history conversion only needs the declaration. */
export const defaultShellToolDescriptor = shellToolDescriptor();
