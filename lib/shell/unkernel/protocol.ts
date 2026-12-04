/**
 * The port between a side panel and the extension's one Linux VM.
 *
 * A side panel owns the registry (MCP servers, WebMCP tools scoped to its tab)
 * and the AI turn's abort signal; the offscreen document owns the kernel. The
 * protocol keeps the tool *surface* on the client side (frozen per execution,
 * like the just-bash gateway) and sends only invocations across, so an `mcp`
 * call still resolves against the window that asked for it.
 */

import type { ShellAttachment } from '../images';
import type { NormalizedToolResult, ToolServerSummary, ToolSummary } from '@/lib/tools/gateway';

export const VM_PORT_NAME = 'lumo:vm';

/** A frozen view of the tool surface, captured by the client at exec start. */
export interface ToolSurface {
  servers: ToolServerSummary[];
  tools: Record<string, ToolSummary[]>;
}

export type ToolRequest =
  | { op: 'invoke'; serverId: string; toolName: string; params: unknown };

export interface VmExecRequest {
  type: 'exec';
  id: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  conversationId?: string;
  surface: ToolSurface;
}

export interface VmAbortRequest {
  type: 'abort';
  id: string;
}

export interface VmPingRequest {
  type: 'ping';
}

export type ClientMessage = VmExecRequest | VmAbortRequest | VmPingRequest;

/** A tool invocation the VM host needs the owning side panel to perform. */
export interface ToolCallMessage {
  type: 'tool-call';
  execId: string;
  callId: string;
  request: ToolRequest;
}

export interface ToolResultMessage {
  type: 'tool-result';
  callId: string;
  ok: boolean;
  value?: NormalizedToolResult;
  error?: string;
}

export interface ExecResultMessage {
  type: 'exec-result';
  id: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  truncated: boolean;
  fullOutputPath?: string;
  attachments: ShellAttachment[];
  /** Wall clock of the guest run, for the debug panel. */
  durationMs: number;
}

export interface ExecErrorMessage {
  type: 'exec-error';
  id: string;
  message: string;
  code?: string;
}

export interface PongMessage {
  type: 'pong';
  uptimeMs: number;
  cpus: number;
  booted: boolean;
}

export type HostMessage = ToolCallMessage | ExecResultMessage | ExecErrorMessage | PongMessage;
