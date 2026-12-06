/**
 * `mcp` — the shell's window onto every MCP server.
 *
 *   mcp list
 *   mcp find <keyword>
 *   mcp tools <server>
 *   mcp describe <server>.<tool>
 *   mcp call <server>.<tool> '<json>' [--output path] [--quiet] [--raw] [--json]
 *
 * Resolution, normalization and invocation live in the {@link ToolGateway}; the
 * CLI itself lives in `mcp-cli.ts`, because the same command is also driven
 * without a shell (tests, and any future non-bash runtime). This module is only
 * the just-bash adapter: it decodes the interpreter's stdin and hands the
 * command its filesystem.
 *
 * Images are written into the shared VFS (`tmp/`) by the CLI and collected in
 * `attachments`; the shell tool turns those into model-visible image parts. The
 * same file is readable by `file_read` on the next turn.
 */

import { defineCommand } from './define-command';
import type { ExecResult } from 'just-bash/browser';
import type { ByteString } from 'just-bash';
import { createToolGateway, type ToolGateway } from '@/lib/tools/gateway';
import { bytesFromLatin1 } from '@/lib/shared/encoding';
import type { ShellAttachment } from './images';
import { runMcpCli } from './mcp-cli';

export type { ShellAttachment } from './images';

export interface McpCommandOptions {
  conversationId?: string;
  /** Filled by the command; read by the shell tool after `exec()`. */
  attachments?: ShellAttachment[];
  /**
   * Where tool calls go. Defaults to the registry; injecting one lets the
   * caller share a single tool-surface snapshot across `mcp` and `node`.
   */
  gateway?: ToolGateway;
}

function decodeStdin(stdin: ByteString): string {
  // `ctx.stdin` is a latin1-shaped byte string; decode the bytes as UTF-8 so
  // JSON passed through a pipe is not mangled.
  const latin1 = stdin as unknown as string;
  return new TextDecoder('utf-8').decode(bytesFromLatin1(latin1));
}

export function createMcpCommand(options: McpCommandOptions = {}) {
  // One gateway per shell execution: the server list is snapshotted here, so a
  // script cannot lose a tool mid-run because another context reconnected a
  // server, and every call shares the same resolution rules.
  const gateway = options.gateway ?? createToolGateway();

  return defineCommand('mcp', async (args, ctx): Promise<ExecResult> =>
    runMcpCli(args, {
      gateway,
      fs: ctx.fs,
      cwd: ctx.cwd,
      stdin: decodeStdin(ctx.stdin),
      ...(options.conversationId ? { conversationId: options.conversationId } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(options.attachments ? { attachments: options.attachments } : {}),
    }),
  );
}
