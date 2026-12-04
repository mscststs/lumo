/**
 * The small slice of the unkernel SDK this extension uses.
 *
 * The package is a build-time vendor: the offscreen document imports its browser
 * bundle from `public/unkernel/web.mjs` at runtime, so app code cannot import its
 * types (they are not installed for the side panel). These structural types are
 * the contract the host relies on; keeping them local also keeps the SDK out of
 * the TypeScript project for developers who never vendor the assets.
 */

export interface GuestExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  user?: string;
  input?: string | Uint8Array;
  encoding?: 'utf8' | 'buffer';
  maxBuffer?: number;
  signal?: AbortSignal;
}

export interface GuestExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: number | null;
}

export interface GuestKernel {
  exec(file: string, args: string[], options?: GuestExecOptions): Promise<GuestExecResult>;
  stop(): Promise<unknown>;
  stats(): { uptimeMs: number; cpus: number };
  readonly exited: Promise<unknown>;
  mount?(path: string, fs: unknown, options?: unknown): Promise<unknown>;
}

/** What a host command receives (mirrors the SDK's `HostCommandContext`). */
export interface HostCommandContext {
  readonly name: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly pid: number;
  readonly uid: number;
  readonly gid: number;
  readonly stdin: ReadableStream<Uint8Array>;
  readonly stdout: WritableStream<Uint8Array | string>;
  readonly stderr: WritableStream<Uint8Array | string>;
  readonly signal: AbortSignal;
}

export type HostCommand = (ctx: HostCommandContext) => unknown | Promise<unknown>;

export type CreateKernel = (options: Record<string, unknown>) => Promise<GuestKernel>;

/** The vendored browser module, as much of it as the host touches. */
export interface UnkernelModule {
  createKernel: CreateKernel;
  MemoryFs: new (tree?: Record<string, string | Uint8Array>) => {
    writeFile(path: string, content: string | Uint8Array, opts?: { mode?: number }): void;
  };
  checkSupport(): Promise<{ ok: boolean; jspi: boolean; problems?: string[] }>;
}
