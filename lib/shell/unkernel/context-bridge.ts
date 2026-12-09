/**
 * Run just-bash command implementations on the Linux host.
 *
 * Lumo's `node`, `yq`, `mcp` and archive commands are `defineCommand(name,
 * (args, ctx) => ExecResult)`: their logic only touches `ctx.fs`, `ctx.cwd`,
 * `ctx.stdin`, `ctx.env`, `ctx.exec` and `ctx.signal`. That is a small enough
 * surface to fabricate from an unkernel `HostCommandContext`, which is why the
 * experimental backend reuses those implementations instead of re-writing them.
 *
 * Three shapes need translation, and they are the only places bugs can hide:
 *
 *  - **stdin** — just-bash commands read a latin1 byte string; the guest gives a
 *    pull stream of bytes.
 *  - **cwd** — the guest's `/home/lumo` is the library's `/`, and `/tmp` is the
 *    library's `/tmp` (the host bind-mounts it), so a command that resolves a
 *    relative path must be handed the library path, not the guest path.
 *  - **root** — a bridged command runs outside the guest's mount namespace, so an
 *    absolute argument (`curl -o ~/x`, `node ~/s.js`) is still in guest
 *    coordinates. `libraryView` projects the `/home/lumo` prefix inside
 *    `resolvePath`, which is the only entry point commands use to turn an
 *    argument into a library path.
 */

import type { ByteString } from 'just-bash';
import type { ExecResult, ResolvedCommandContext } from 'just-bash/browser';
import { latin1FromBytes } from '@/lib/shared/encoding';
import type { LumoFileSystem } from '../vfs';
import type { HostCommandContext } from './types';

export interface BridgeContextOptions {
  host: HostCommandContext;
  fs: LumoFileSystem;
  /** The guest cwd translated to a library path (`/home/lumo` -> `/`). */
  cwd: string;
  /** The entire guest stdin, already read. */
  stdin: Uint8Array;
  exec: (
    command: string,
    options: { cwd?: string; env?: Record<string, string> },
  ) => Promise<ExecResult>;
  signal?: AbortSignal;
}

/**
 * Every budget at its maximum: the shell's policy lives in the host (timeout,
 * memory, the process-group kill), not in just-bash's per-command counters.
 * Values follow just-bash's `normal` profile key set so a command that reads one
 * gets a number rather than `undefined`.
 */
const LIMITS = {
  maxSourceBytes: Number.MAX_SAFE_INTEGER,
  maxExecDepth: Number.MAX_SAFE_INTEGER,
  maxCallDepth: Number.MAX_SAFE_INTEGER,
  maxCommandCount: Number.MAX_SAFE_INTEGER,
  maxLoopIterations: Number.MAX_SAFE_INTEGER,
  maxAwkIterations: Number.MAX_SAFE_INTEGER,
  maxSedIterations: Number.MAX_SAFE_INTEGER,
  maxJqIterations: Number.MAX_SAFE_INTEGER,
  maxQueryTokens: Number.MAX_SAFE_INTEGER,
  maxQueryDepth: Number.MAX_SAFE_INTEGER,
  maxQueryElements: Number.MAX_SAFE_INTEGER,
  maxAwkParserTokens: Number.MAX_SAFE_INTEGER,
  maxAwkParserDepth: Number.MAX_SAFE_INTEGER,
  maxAwkParserOperations: Number.MAX_SAFE_INTEGER,
  maxCsvRows: Number.MAX_SAFE_INTEGER,
  maxCsvCells: Number.MAX_SAFE_INTEGER,
  maxWorkUnits: Number.MAX_SAFE_INTEGER,
  maxTraversalEntries: Number.MAX_SAFE_INTEGER,
  maxTraversalDepth: Number.MAX_SAFE_INTEGER,
  maxTraversalWork: Number.MAX_SAFE_INTEGER,
  maxLiveBytes: Number.MAX_SAFE_INTEGER,
  maxInputBytes: Number.MAX_SAFE_INTEGER,
  maxFileSystemBytes: Number.MAX_SAFE_INTEGER,
  maxDatabaseBytes: Number.MAX_SAFE_INTEGER,
  maxDatabaseResultBytes: Number.MAX_SAFE_INTEGER,
  maxArchiveBytes: Number.MAX_SAFE_INTEGER,
  maxArchiveCompressedBytes: Number.MAX_SAFE_INTEGER,
  maxArchiveEntryBytes: Number.MAX_SAFE_INTEGER,
  maxArchiveEntries: Number.MAX_SAFE_INTEGER,
  maxWorkerMessageBytes: Number.MAX_SAFE_INTEGER,
  maxExecutionTimeMs: Number.MAX_SAFE_INTEGER,
  maxExtensionCleanupTimeMs: 100,
  maxSqliteTimeoutMs: 30_000,
  maxPythonTimeoutMs: 30_000,
  maxJsTimeoutMs: 30_000,
  maxJsBridgeRequests: Number.MAX_SAFE_INTEGER,
  maxGlobOperations: Number.MAX_SAFE_INTEGER,
  maxStringLength: Number.MAX_SAFE_INTEGER,
  maxArrayElements: Number.MAX_SAFE_INTEGER,
  maxHeredocSize: Number.MAX_SAFE_INTEGER,
  maxSubstitutionDepth: Number.MAX_SAFE_INTEGER,
  maxBraceExpansionResults: Number.MAX_SAFE_INTEGER,
  maxOutputSize: Number.MAX_SAFE_INTEGER,
  maxFileDescriptors: Number.MAX_SAFE_INTEGER,
  maxSourceDepth: Number.MAX_SAFE_INTEGER,
} as unknown as ResolvedCommandContext['limits'];

export function createBridgeContext(options: BridgeContextOptions): ResolvedCommandContext {
  const env = new Map(Object.entries(options.host.env));
  const context: ResolvedCommandContext = {
    fs: options.fs as unknown as ResolvedCommandContext['fs'],
    cwd: options.cwd,
    env,
    stdin: latin1FromBytes(options.stdin) as unknown as ByteString,
    limits: LIMITS,
    exportedEnv: { ...options.host.env },
    exec: options.exec,
    // Node asks for the remaining budget; the host's timeout is the real one.
    executionScope: {
      remainingTimeMs: () => Number.MAX_SAFE_INTEGER,
    } as unknown as ResolvedCommandContext['executionScope'],
    ...(options.signal ? { signal: options.signal } : {}),
  };
  return context;
}
