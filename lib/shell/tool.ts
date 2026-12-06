/**
 * The `sh` tool — one execution surface for the whole browser.
 *
 * Programmatic mode exposes four tools: `file_read`, `file_write`, `file_edit`
 * and `sh`. Everything else is reachable from the script through `mcp`:
 *
 *   mcp call page-interact.page_snapshot | jq -r '.content[0].text' | grep Submit
 *   mcp call network-monitor.network_requests | jq '.content[0].text | fromjson'
 *
 * The filesystem is the same IndexedDB library the file tools use, so a script
 * can write a file and the model can read it with `file_read` (and vice versa).
 *
 * Two backends are parallel:
 *
 *  - `just-bash` (default): the in-process interpreter, behind a dynamic import
 *    in `./runtime/execute`.
 *  - `unkernel` (experimental): a shared Linux VM hosted by the extension's
 *    offscreen document, behind a dynamic import in `./runtime/unkernel-client`.
 *
 * This module is deliberately light: it owns the tool's declaration and result
 * shape, while the interpreter lives behind those dynamic imports. `lib/ai/chat.ts`
 * imports this file for the programmatic tool set, so a static import of either
 * runtime would put the whole interpreter in the side panel for users who never
 * enable the feature.
 */

import { tool } from 'ai';
import type { ToolSet } from 'ai';
import { mcpToModelOutput } from '@/lib/mcp/registry';
import type { ShellResult } from './runtime/execute';
import type { ShellEngine } from './engine';
import {
  PROGRAMMATIC_FILE_TOOLS,
  SHELL_INPUT_SCHEMA,
  shellToolDescription,
  SHELL_TOOL_NAME,
  shellToolDescriptor,
  type ShellToolContext,
} from './descriptor';

export {
  PROGRAMMATIC_FILE_TOOLS,
  SHELL_INPUT_SCHEMA,
  SHELL_TOOL_DESCRIPTION,
  shellToolDescription,
  SHELL_TOOL_NAME,
  shellToolDescriptor,
  type ShellToolContext,
} from './descriptor';

export type { ShellResult } from './runtime/execute';

/**
 * Replace the flat MCP tool list with four tools: three file tools and `sh`.
 *
 * A missing file tool is omitted rather than replaced, so a registry that failed
 * to connect the file server cannot advertise a tool with no executor; `sh` is
 * always present because it is built here, not discovered.
 */
export function buildProgrammaticToolSet(
  allTools: ToolSet,
  context: ShellToolContext = {},
  engine: ShellEngine = 'just-bash',
): ToolSet {
  const picked: ToolSet = {};
  for (const name of PROGRAMMATIC_FILE_TOOLS) {
    const fileTool = allTools[name];
    if (fileTool) picked[name] = fileTool;
  }
  picked[SHELL_TOOL_NAME] = createShellTool(context, engine) as ToolSet[string];
  return picked;
}

export function createShellTool(context: ShellToolContext, engine: ShellEngine = 'just-bash') {
  return tool({
    description: shellToolDescription(engine),
    inputSchema: SHELL_INPUT_SCHEMA,
    execute: async ({ command, cwd, timeoutMs }, options) => {
      let result: ShellResult;
      try {
        // The lazy boundary: only the first `sh` call loads the backend.
        const input = {
          command,
          ...(cwd ? { cwd } : {}),
          ...(timeoutMs ? { timeoutMs } : {}),
        };
        if (engine === 'unkernel') {
          const { executeUnkernel } = await import('./runtime/unkernel-client');
          result = await executeUnkernel(context, input, options?.abortSignal);
        } else {
          const { executeJustBash } = await import('./runtime/execute');
          result = await executeJustBash(context, input, options?.abortSignal);
        }
      } catch (error) {
        result = {
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
          exitCode: 1,
          truncated: false,
          attachments: [],
        };
      }

      const summary = {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        ...(result.truncated ? { truncated: true } : {}),
        ...(result.fullOutputPath ? { fullOutputPath: result.fullOutputPath } : {}),
        ...(result.attachments.length > 0
          ? {
              attachments: result.attachments.map(({ path, mimeType }) => ({ path, mimeType })),
            }
          : {}),
      };

      // Return a CallToolResult so the existing registry/model-output path
      // (text + image content parts) handles it unchanged.
      return {
        content: [
          { type: 'text' as const, text: JSON.stringify(summary, null, 2) },
          ...result.attachments.map((attachment) => ({
            type: 'image' as const,
            data: attachment.data,
            mimeType: attachment.mimeType,
          })),
        ],
        isError: result.exitCode !== 0,
      };
    },
    toModelOutput: (options) => mcpToModelOutput(options) as never,
  });
}
