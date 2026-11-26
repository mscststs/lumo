/**
 * Page-side WebMCP access.
 *
 * Chrome moved WebMCP from `navigator.modelContext` (Chrome ≤ 149) to
 * `document.modelContext` (Chrome ≥ 150) and removed the synchronous
 * `navigator.modelContextTesting` testing API. Discovery therefore has to go
 * through the producer-facing `document.modelContext.getTools()`, which is
 * async, while the testing API remains only as a fallback for older engines.
 *
 * The WebMCP polyfill is *not* a discovery path: version 4 returns early as soon
 * as `document.modelContext` exists, so it never installs its testing shim on a
 * Chrome that has the native API. Rather than re-inject that removed interface
 * into every page, this module talks to whichever standard surface the engine
 * exposes and keeps the old testing API for engines that only have that.
 *
 * Everything is resolved per call, never cached at module scope: the MAIN-world
 * script runs at `document_start`, and the native `document.modelContext` may
 * not be usable yet at that point.
 *
 * Invocation follows the standard, not a compatibility matrix: a context that
 * describes its tools is called as `executeTool(registeredTool, argsObject)` and
 * nothing else. Argument strings exist only inside the shims (the polyfill and
 * the removed testing API) that parse them themselves; a native binding is
 * never given one, because WebIDL rejects it before the tool runs.
 */

import type { WebMcpToolInfo } from './types';
import type { WebMcpExecuteToolResponse } from './webmcp-messages';

/** Structural view of `document.modelContext` (producer-facing WebMCP). */
interface PageModelContext {
  getTools?: () => Promise<unknown>;
  executeTool?: (
    tool: unknown,
    input: Record<string, unknown> | string,
  ) => Promise<unknown>;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

/** Structural view of `navigator.modelContextTesting` (removed in Chrome 150+). */
interface PageTestingContext {
  listTools?: () => unknown;
  executeTool?: (toolName: string, inputArgsJson: string) => Promise<unknown>;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  registerToolsChangedCallback?: (callback: () => void) => void;
}

interface ModelContextCandidates {
  document: PageModelContext | null;
  navigator: PageModelContext | null;
  all: PageModelContext[];
}

/** Where the page's WebMCP surface was found, for diagnostics. */
export interface PageModelContextStatus {
  source: 'document' | 'navigator' | 'none';
  canListTools: boolean;
  canExecuteTools: boolean;
  hasTestingApi: boolean;
}

function debug(message: string, detail?: unknown): void {
  console.debug(
    `[Lumo WebMCP] ${message}`,
    ...(detail === undefined ? [] : [detail]),
  );
}

function readModelContext(target: object): unknown {
  return (target as { modelContext?: unknown }).modelContext;
}

/**
 * Narrow an arbitrary value to something that looks like a model context.
 *
 * The two engines differ in which members they expose, so the check is "has at
 * least one member we know", not a single capability.
 */
function toModelContext(value: unknown): PageModelContext | null {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) {
    return null;
  }
  const context = value as PageModelContext;
  const known =
    typeof context.getTools === 'function' ||
    typeof context.executeTool === 'function' ||
    typeof context.addEventListener === 'function';
  return known ? context : null;
}

function resolveCandidates(): ModelContextCandidates {
  const documentContext =
    typeof document === 'undefined'
      ? null
      : toModelContext(readModelContext(document));

  /*
   * Only touch `navigator.modelContext` when the document surface cannot answer.
   * Both discovery and native execution need `getTools()`, so a document
   * context without it is not enough. The polyfill also aliases the navigator
   * name through a deprecation-warning getter, so reading it on a native Chrome
   * would print a warning on every page load.
   */
  const documentAnswers =
    documentContext !== null && typeof documentContext.getTools === 'function';

  const navigatorContext =
    documentAnswers || typeof navigator === 'undefined'
      ? null
      : toModelContext(readModelContext(navigator));

  const all: PageModelContext[] = [];
  for (const context of [documentContext, navigatorContext]) {
    if (context && !all.includes(context)) all.push(context);
  }

  return { document: documentContext, navigator: navigatorContext, all };
}

function resolveTestingContext(): PageTestingContext | null {
  if (typeof navigator === 'undefined') return null;
  const value = (navigator as { modelContextTesting?: unknown })
    .modelContextTesting;
  if (!value || typeof value !== 'object') return null;
  const context = value as PageTestingContext;
  const known =
    typeof context.listTools === 'function' ||
    typeof context.executeTool === 'function' ||
    typeof context.addEventListener === 'function' ||
    typeof context.registerToolsChangedCallback === 'function';
  return known ? context : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emptyInputSchema(): Record<string, unknown> {
  return { type: 'object', properties: {} };
}

/**
 * `inputSchema` is a JSON *string* in both the native `getTools()` result and
 * the testing `listTools()` result, but older polyfills returned an object.
 */
function normalizeInputSchema(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return isPlainRecord(parsed) ? parsed : emptyInputSchema();
    } catch {
      return emptyInputSchema();
    }
  }
  return isPlainRecord(value) ? value : emptyInputSchema();
}

function normalizeToolInfo(raw: unknown): WebMcpToolInfo | null {
  if (!isPlainRecord(raw)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) return null;
  return {
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    inputSchema: normalizeInputSchema(raw.inputSchema),
  };
}

function normalizeToolList(raw: unknown): WebMcpToolInfo[] {
  if (!Array.isArray(raw)) return [];
  const tools: WebMcpToolInfo[] = [];
  for (const item of raw) {
    const tool = normalizeToolInfo(item);
    if (tool) tools.push(tool);
  }
  return tools;
}

/**
 * Read raw descriptors from a producer-facing context.
 *
 * `null` means "this context cannot answer" (no `getTools`, it threw, or it
 * returned a non-array); an empty array is a real, authoritative answer.
 */
async function listRawTools(
  context: PageModelContext,
): Promise<unknown[] | null> {
  if (typeof context.getTools !== 'function') return null;
  try {
    const raw: unknown = await context.getTools();
    return Array.isArray(raw) ? raw : null;
  } catch (error) {
    debug('modelContext.getTools() failed', error);
    return null;
  }
}

/**
 * List the tools the current page exposes.
 *
 * The standard producer API wins whenever it answers; the testing shim is used
 * only when no standard surface exists (Chrome ≤ 149, or the polyfill's own
 * context).
 */
export async function listPageTools(): Promise<WebMcpToolInfo[]> {
  for (const context of resolveCandidates().all) {
    const raw = await listRawTools(context);
    if (raw !== null) return normalizeToolList(raw);
  }

  const testing = resolveTestingContext();
  if (testing && typeof testing.listTools === 'function') {
    try {
      return normalizeToolList(await testing.listTools());
    } catch (error) {
      debug('modelContextTesting.listTools() failed', error);
    }
  }

  return [];
}

function findRawTool(
  rawTools: unknown[],
  name: string,
): Record<string, unknown> | null {
  for (const raw of rawTools) {
    if (isPlainRecord(raw) && raw.name === name) return raw;
  }
  return null;
}

function normalizeToolName(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * How the second `executeTool` argument has to be encoded for one surface.
 *
 * - `object` is the only encoding an implementation of the standard may see:
 *   Chrome's native binding enforces it through WebIDL and rejects a JSON
 *   string with `parameter 2 is not of type 'object'` before the tool runs.
 *   Forwarding the transport's string here is exactly the bug this module used
 *   to have.
 * - `json-string` belongs to the shims only (`@mcp-b/webmcp-polyfill`, and the
 *   removed `navigator.modelContextTesting`), which `JSON.parse` the argument
 *   themselves. The standard itself is never given a string.
 */
type ArgsEncoding = 'object' | 'json-string';

const POLYFILL_MARKER = '__isWebMCPPolyfill';

function isPolyfillContext(context: PageModelContext): boolean {
  return (
    (context as unknown as Record<string, unknown>)[POLYFILL_MARKER] === true
  );
}

/**
 * Whether `value` is a native binding rather than JavaScript.
 *
 * `Function.prototype.toString` reports `function executeTool() { [native
 * code] }` for a browser API. That is a stronger signal than any marker a page
 * can define, so a shim that claims to be the native surface (or a page that
 * forges the polyfill marker) still gets the standard encoding.
 */
function isNativeFunction(value: unknown): boolean {
  if (typeof value !== 'function') return false;
  try {
    return /\{\s*\[native code\]\s*\}/.test(
      Function.prototype.toString.call(value),
    );
  } catch {
    return false;
  }
}

/**
 * The encoding one surface expects.
 *
 * The standard is the default; a JSON string is only produced for a context that
 * is a known shim, and never for a native binding regardless of its markers.
 */
function argsEncoding(context: PageModelContext): ArgsEncoding {
  if (isNativeFunction(context.executeTool)) return 'object';
  return isPolyfillContext(context) ? 'json-string' : 'object';
}

function encodeArgs(
  args: Record<string, unknown>,
  encoding: ArgsEncoding,
): Record<string, unknown> | string {
  return encoding === 'object' ? args : JSON.stringify(args);
}

/**
 * Normalise caller-supplied arguments to an object.
 *
 * Objects pass through untouched (the only shape that may reach the native
 * API); a JSON string is still accepted so an older caller or a replayed call
 * keeps working, and is parsed exactly once, here.
 */
function toArgsObject(value: unknown): Record<string, unknown> | null {
  if (isPlainRecord(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The caller's argument type, for error messages that can actually be acted on. */
function describeArgsKind(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function serializeToolResult(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * Surface what was actually sent alongside the page's own error.
 *
 * The reported failure named neither the encoding nor the caller's input type,
 * which is what made a transport bug look like a page bug.
 */
function describeExecutionError(
  error: unknown,
  received: unknown,
  encoding: ArgsEncoding,
): string {
  return `${describeError(error)} [WebMCP sent ${encoding} arguments; caller passed ${describeArgsKind(received)}]`;
}

function hasExecutionPath(
  candidates: ModelContextCandidates,
  testing: PageTestingContext | null,
): boolean {
  return (
    candidates.all.some((context) => typeof context.executeTool === 'function') ||
    (testing !== null && typeof testing.executeTool === 'function')
  );
}

/**
 * Execute a page tool by name.
 *
 * The standard API executes the *descriptor obtained from `getTools()`* with an
 * object of arguments, so the descriptor is re-read at call time and the
 * arguments are parsed before the call; a tool that unregistered between
 * discovery and invocation is reported as such instead of being run against
 * stale state.
 *
 * Execution errors are returned, never retried through another signature or
 * through the fallback API — retrying would risk running a side-effecting tool
 * twice.
 */
export async function executePageTool(
  toolName: unknown,
  args: unknown,
): Promise<WebMcpExecuteToolResponse> {
  const name = normalizeToolName(toolName);
  if (!name) {
    return { success: false, error: 'WebMCP tool name is missing' };
  }

  const argsObject = toArgsObject(args);
  if (!argsObject) {
    return {
      success: false,
      error: `WebMCP tool arguments must be a JSON object (received ${describeArgsKind(args)})`,
    };
  }

  const candidates = resolveCandidates();

  for (const context of candidates.all) {
    if (
      typeof context.getTools !== 'function' ||
      typeof context.executeTool !== 'function'
    ) {
      continue;
    }

    const rawTools = await listRawTools(context);
    const descriptor = rawTools ? findRawTool(rawTools, name) : null;
    if (!descriptor) continue;

    const encoding = argsEncoding(context);
    try {
      const result = await context.executeTool(
        descriptor,
        encodeArgs(argsObject, encoding),
      );
      return { success: true, result: serializeToolResult(result) };
    } catch (error) {
      return {
        success: false,
        error: describeExecutionError(error, args, encoding),
      };
    }
  }

  // The testing shim is the only surface left for an engine without the
  // standard producer API; its contract (name + JSON string) belongs to the
  // shim itself, never to the standard path above.
  const testing = resolveTestingContext();
  if (testing && typeof testing.executeTool === 'function') {
    const argsJson = JSON.stringify(argsObject);
    try {
      const result = await testing.executeTool(name, argsJson);
      return { success: true, result: serializeToolResult(result) };
    } catch (error) {
      return {
        success: false,
        error: describeExecutionError(error, args, 'json-string'),
      };
    }
  }

  return {
    success: false,
    error: hasExecutionPath(candidates, testing)
      ? `WebMCP tool "${name}" is no longer registered on this page`
      : 'This page exposes no WebMCP execution API',
  };
}

/**
 * Subscribe to tool-list changes across both surfaces.
 *
 * `addEventListener('toolchange')` is preferred; `registerToolsChangedCallback`
 * is kept for engines that predate the event and has no unsubscribe contract,
 * so such a listener lives for the page's lifetime. The returned function
 * removes everything that can be removed.
 */
export function onPageToolsChanged(listener: () => void): () => void {
  const removers: Array<() => void> = [];

  for (const context of resolveCandidates().all) {
    if (typeof context.addEventListener !== 'function') continue;
    context.addEventListener('toolchange', listener);
    if (typeof context.removeEventListener === 'function') {
      removers.push(() => context.removeEventListener?.('toolchange', listener));
    }
  }

  const testing = resolveTestingContext();
  if (testing) {
    if (typeof testing.addEventListener === 'function') {
      testing.addEventListener('toolchange', listener);
      if (typeof testing.removeEventListener === 'function') {
        removers.push(() =>
          testing.removeEventListener?.('toolchange', listener),
        );
      }
    } else if (typeof testing.registerToolsChangedCallback === 'function') {
      testing.registerToolsChangedCallback(listener);
    }
  }

  return () => {
    for (const remove of removers) remove();
  };
}

/** Snapshot of which WebMCP surface the page currently exposes. */
export function getPageModelContextStatus(): PageModelContextStatus {
  const candidates = resolveCandidates();
  const testing = resolveTestingContext();
  return {
    source: candidates.document
      ? 'document'
      : candidates.navigator
        ? 'navigator'
        : 'none',
    canListTools:
      candidates.all.some((context) => typeof context.getTools === 'function') ||
      (testing !== null && typeof testing.listTools === 'function'),
    canExecuteTools:
      candidates.all.some(
        (context) => typeof context.executeTool === 'function',
      ) || (testing !== null && typeof testing.executeTool === 'function'),
    hasTestingApi: testing !== null,
  };
}
