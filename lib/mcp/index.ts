/**
 * The MCP feature's public surface.
 *
 * A barrel and nothing else: no state, no wiring, no side effects. Everything
 * below it is reachable directly (`./register`, `./connect`, `./registry`, …) and
 * modules inside this folder import each other by path, never through this file —
 * a barrel that is also a participant is the shortest route to a cycle, and this
 * folder used to have one (`index` ⇄ `turn-host/brokered-server`, now `lib/mcp/brokered-server`).
 *
 * Four responsibilities live behind it, deliberately separated:
 *
 *  - `./register`  which servers exist in this context (local work; no I/O)
 *  - `./connect`   which sessions this context opens (network; derived from
 *                  `./execution-owner`, never a hand-written list)
 *  - `./broker-state` whether the built-ins are ours or the worker's
 *  - `./servers`   the built-in tool implementations themselves
 */

export * from './types';
export * from './registry';
export { BrowserMcpServer } from './servers/browser';
export { PageInteractMcpServer } from './servers/page-interact';
export { NetworkMonitorMcpServer } from './servers/network-monitor';
export { DevToolsAdvancedMcpServer } from './servers/devtools-advanced';
export { FileMcpServer } from './servers/file';
export { ExternalMcpServer } from './external-server';
export { WebMcpPageServer, WebMcpServerManager } from './webmcp-server';
export { ExtensionMcpServer } from './extension-server';
export { refreshExtensionProvider, retryExtensionProviders } from './extension-registry';
export { MCP_PORT_NAME, PROBE_CHANNEL, PROBE_VERSION } from './extension-protocol';
export { mcpExecutionOwner, type McpExecutionOwner } from './execution-owner';
export { registerMcpCollectors } from './collectors';
export {
  networkLog,
  consoleLog,
  attachedTabs,
  type NetworkRequestRecord,
  type ConsoleMessageRecord,
} from './session-store';
export { WEBMCP_SESSION_KEY } from './webmcp-messages';

// Registration: what exists here.
export {
  initMcpRegistry,
  registerExternalServer,
  unregisterExternalServer,
  useBrokeredBuiltins,
} from './register';
export { refreshBrokeredTools, isBrokered } from './broker-state';

// Connection: what this context opens.
export {
  connectOwnedServers,
  connectAllInBackground,
  connectWorkerServers,
  initBuiltinMcpServers,
  startMcpRuntime,
} from './connect';

// The file library is its own domain (`lib/files`); re-exported here for the
// callers that still think of "the file tool" as part of MCP. New code should
// import `@/lib/files` directly.
export { fileStorage } from '@/lib/files/storage';
export {
  baseName,
  directoryKind,
  isSystemPath,
  isTempPath,
  normalizeDirPath,
  normalizeFilePath,
  parentDirPath,
  SYSTEM_DIR_PREFIXES,
  TEMP_DIR_PREFIX,
  TEMP_FILE_RETENTION_MS,
} from '@/lib/files/storage';
export type {
  DirectoryKind,
  DirectoryListing,
  DirectoryRecord,
  FileMetadata,
  RestoreDirectoryEntry,
  RestoreFileEntry,
  RestoreFilesResult,
  StoredFile,
} from '@/lib/files/storage';
export {
  inferMimeType,
  getPreviewCategory,
  getLanguageFromMime,
  isLikelyTextContent,
} from '@/lib/files/storage';
