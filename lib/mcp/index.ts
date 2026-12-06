export * from './types';
export * from './registry';
export { BrowserMcpServer } from './browser-server';
export { PageInteractMcpServer } from './page-interact-server';
export { NetworkMonitorMcpServer } from './network-monitor-server';
export { DevToolsAdvancedMcpServer } from './devtools-advanced-server';
export { FileMcpServer } from './file-server';
export { ExternalMcpServer } from './external-server';
export { WebMcpPageServer, WebMcpServerManager } from './webmcp-server';
export { ExtensionMcpServer } from './extension-server';
export { refreshExtensionProvider, retryExtensionProviders } from './extension-registry';
export { MCP_PORT_NAME, PROBE_CHANNEL, PROBE_VERSION } from './extension-protocol';
export { fileStorage } from './file-storage';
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
} from './file-storage';
export type {
  DirectoryKind,
  DirectoryListing,
  DirectoryRecord,
  FileMetadata,
  RestoreDirectoryEntry,
  RestoreFileEntry,
  RestoreFilesResult,
  StoredFile,
} from './file-storage';
export { inferMimeType, getPreviewCategory, getLanguageFromMime, isLikelyTextContent } from './file-storage';
export { registerMcpCollectors } from './collectors';
export {
  networkLog,
  consoleLog,
  attachedTabs,
  type NetworkRequestRecord,
  type ConsoleMessageRecord,
} from './session-store';
export { WEBMCP_SESSION_KEY } from './webmcp-messages';

import { mcpRegistry } from './registry';
import { BrowserMcpServer } from './browser-server';
import { PageInteractMcpServer } from './page-interact-server';
import { NetworkMonitorMcpServer } from './network-monitor-server';
import { DevToolsAdvancedMcpServer } from './devtools-advanced-server';
import { FileMcpServer } from './file-server';
import { ExternalMcpServer } from './external-server';
import { WebMcpServerManager } from './webmcp-server';
import { storage } from '@/store/storage';
import { fileStorage } from './file-storage';
import { initExtensionProviders, syncExtensionProviders } from './extension-registry';
import { normalizeMcpSettings } from './settings';
import { applyBrokeredCatalog } from '@/lib/turn-host/brokered-server';
import type { BrokeredServer } from '@/lib/runtime-bridge';
import { onStorageChange } from '@/lib/runtime-storage';
import { deleteCredentials, normalizeOAuthCredentials } from './oauth';
import type { IMcpServer, McpHttpServerConfig, McpExternalServerConfig, McpSettings } from './types';

/**
 * Built-in servers, keyed by id so a second pass cannot register a duplicate.
 *
 * Every trusted context (background, side panel, options) needs its own
 * registry: tools execute in whichever context runs the chat, so the tool
 * definitions must exist there. Only the shared *state* is centralised, via
 * `session-store`; the event listeners that produce it are registered once in
 * the background by `registerMcpCollectors`.
 */
const BUILTIN_SERVERS: ReadonlyArray<readonly [string, () => IMcpServer]> = [
  ['browser', () => new BrowserMcpServer()],
  ['page-interact', () => new PageInteractMcpServer()],
  ['network-monitor', () => new NetworkMonitorMcpServer()],
  ['devtools-advanced', () => new DevToolsAdvancedMcpServer()],
  ['file', () => new FileMcpServer()],
];

/** The one registration pass per context, so concurrent callers share it. */
let registration: Promise<void> | undefined;
/** `onStorageChange` listeners are installed exactly once. */
let storageSyncInstalled = false;
/**
 * When set, this context cannot execute the built-in servers itself and mirrors
 * the worker's catalog instead (the offscreen turn host).
 */
let brokeredCatalogSource: (() => Promise<BrokeredServer[]>) | null = null;

/** Owns the per-page WebMCP servers for this context. */
const webMcpServers = new WebMcpServerManager();

/**
 * Register every server this context knows about, without connecting anything.
 *
 * Registration is local work — constructors plus one settings read — and it is
 * what makes a server *exist* for the UI. Connecting is network I/O and belongs
 * to `connectAllInBackground()`. Keeping the two apart is the whole point: a
 * page that awaits registration merely needs the card list, while a page that
 * awaits a connection is at the mercy of the slowest endpoint.
 *
 * Safe to call from anywhere and as often as needed: the pass is single-flight,
 * so a second caller joins the first instead of observing a half-built registry
 * (which is what the old `servers.length > 0` guard did, leaving out the servers
 * that had not been registered yet).
 */
export function initMcpRegistry(): Promise<void> {
  registration ??= registerAll().catch((error) => {
    // A failed pass must stay retryable: a transient storage error should not
    // leave the context permanently without built-in servers.
    registration = undefined;
    throw error;
  });
  return registration;
}

/**
 * Switch the built-in tool surface to worker-backed mirrors.
 *
 * Called by the offscreen turn host before its first registration pass. Passing
 * `null` restores the local servers (tests, and any context that has `chrome.*`).
 */
export function useBrokeredBuiltins(
  source: (() => Promise<BrokeredServer[]>) | null,
): void {
  brokeredCatalogSource = source;
  // The next `initMcpRegistry` must run again with the new source.
  registration = undefined;
}

/** Re-mirror the worker's catalog after it announced a change. */
export async function refreshBrokeredTools(): Promise<void> {
  const source = brokeredCatalogSource;
  if (!source) return;
  applyBrokeredCatalog(mcpRegistry, await source());
}

async function registerAll(): Promise<void> {
  if (brokeredCatalogSource) {
    // The worker owns these servers; mirror its declarations so the prompt,
    // stored tool calls and the capability index see the identical surface.
    applyBrokeredCatalog(mcpRegistry, await brokeredCatalogSource());
  } else {
    for (const [id, create] of BUILTIN_SERVERS) {
      if (!mcpRegistry.getServer(id)) mcpRegistry.register(create());
    }
  }

  let settings: McpSettings | undefined;
  try {
    settings = await storage.getMcpSettings();
  } catch (error) {
    // Built-ins are registered and the storage listener below will repair the
    // rest once it can read settings, so this is a degraded start, not a dead one.
    console.error('Failed to load MCP settings:', error);
  }

  if (settings) {
    // One page-scoped server per tab that reports tools. The manager reads
    // session storage, so WebMCP's tool surface is always attributable to a
    // page rather than aggregated into a single opaque server.
    //
    // Skipped in brokered mode: the worker's registry already owns those page
    // servers (it is the context that talks to content scripts), and mirroring
    // its catalog is what brings them here.
    if (!brokeredCatalogSource) {
      await syncWebMcpServers(settings.webmcpEnabled);
    }

    // Load and register external MCP servers from storage
    initExternalMcpServers(settings);

    // Register installed extension providers. They are connected by the same
    // connect pass as every other source; the provider probe happens in
    // `ExtensionMcpServer.connect()`.
    initExtensionProviders(settings);
  }

  // Start listening for cross-context storage changes to keep registry in sync
  if (!storageSyncInstalled) {
    setupMcpStorageSync();
    storageSyncInstalled = true;
  }

  // One-time data repair plus scratch-file retention. Both are storage
  // concerns that used to be smuggled into the shell's VFS refresh path.
  void fileStorage
    .migrateLegacyShellArtifacts()
    .then(() => fileStorage.pruneTempFiles())
    .catch((error) => console.warn('[lumo] file housekeeping failed:', error));

  mcpRegistry.notifyChange();
}

/**
 * Register everything, then wait for every enabled server to finish connecting.
 *
 * Kept for callers that want the connected state in hand (the background worker
 * logs it once at startup). Any *page* should prefer the split:
 * `await initMcpRegistry()` before the first frame, `connectAllInBackground()`
 * after it. Awaiting connections in a render path is what held the options page
 * on a spinner for as long as a remote server took to fail.
 *
 * Safe to call multiple times — registration is single-flight and `connect()` is
 * itself serialised per server.
 */
export async function initBuiltinMcpServers(): Promise<void> {
  await initMcpRegistry();
  await mcpRegistry.connectAll();
}

/**
 * Open every enabled server without awaiting the result.
 *
 * This is the only connection entry point a page may use. Progress and failure
 * reach the UI through `mcpRegistry.subscribe`, per server, so one stalled
 * endpoint can neither delay the first frame nor blank the whole list.
 */
export function connectAllInBackground(): void {
  void mcpRegistry.connectAll().catch((error) => {
    // `connectAll` settles every promise individually; this only catches a
    // synchronous throw from a server's `connect()`.
    console.warn('[lumo] MCP connect pass failed:', error);
  });
}

/**
 * Register the external MCP servers of a settings record.
 *
 * Takes the record the caller already read so a context start pays one storage
 * round trip, not two.
 */
function initExternalMcpServers(settings: McpSettings): void {
  for (const serverConfig of settings.servers) {
    if (serverConfig.transport === 'webmcp') continue; // WebMCP handled separately
    registerExternalServer(serverConfig);
  }
}

/**
 * Register a single external MCP server in the registry.
 * Does not connect it - call mcpRegistry.connectAll() or server.connect() after.
 */
export function registerExternalServer(config: McpHttpServerConfig): ExternalMcpServer {
  // Unregister existing server with same ID if present
  const existing = mcpRegistry.getServer(config.id);
  if (existing) {
    mcpRegistry.unregister(config.id);
  }

  const server = new ExternalMcpServer(config, () => mcpRegistry.notifyChange());
  mcpRegistry.register(server);
  return server;
}

/**
 * Unregister an external MCP server and remove the credentials it was using.
 *
 * Tokens are per server id; leaving them behind would resurrect a session for a
 * server the user just deleted, and would keep a secret in storage forever.
 */
export function unregisterExternalServer(id: string): void {
  void deleteCredentials(id);
  mcpRegistry.unregister(id);
}

/**
 * Listen for `chrome.storage.onChanged` and keep the local registry in sync, so
 * a change made in one context (e.g. the options page) reaches the others (e.g.
 * the side panel) without a reload.
 *
 * Handles:
 * - Toggling `enabled` on/off for external servers
 * - Adding new external servers
 * - Removing external servers
 * - Toggling WebMCP on/off
 * - OAuth credentials arriving from another context's consent flow
 */
function setupMcpStorageSync(): void {
  onStorageChange((area, changes) => {
    if (area !== 'local') return;
    if (!changes.mcpSettings) return;

    const newSettings = changes.mcpSettings.newValue as
      | Parameters<typeof normalizeMcpSettings>[0]
      | undefined;

    if (!newSettings) return;

    const settings = normalizeMcpSettings(newSettings);
    syncExternalServers(settings.servers);
    if (!brokeredCatalogSource) void syncWebMcpServers(settings.webmcpEnabled);
    syncExtensionProviders(settings);
  });

  // OAuth credentials are written by whichever context ran the consent flow;
  // every other context holds a server instance stuck in `unauthorized`. Tokens
  // landing is the signal to retry there, so the side panel connects without a
  // reload after the options page authorizes.
  onStorageChange((area, changes) => {
    if (area !== 'local') return;
    const credentials = changes.mcpOAuthCredentials;
    if (!credentials) return;
    void reconnectAuthorizedServers(credentials.newValue);
  });
}

/**
 * Retry servers whose credentials were just refreshed elsewhere.
 *
 * Only servers that are stuck (unauthorized/error) are retried: a connected
 * server already has a live session, and one that is connecting may be the very
 * flow that wrote the token — reconnecting it would close its own client.
 */
async function reconnectAuthorizedServers(rawCredentials: unknown): Promise<void> {
  const credentials = normalizeOAuthCredentials(rawCredentials);
  for (const server of mcpRegistry.getAllServers()) {
    const info = server.getInfo();
    // Only servers with an OAuth grant can be waiting for credentials; built-in
    // and extension providers answer `info.transport`.
    if (info.builtin || info.transport === 'webmcp' || info.transport === 'extension') continue;
    if (!info.enabled) continue;
    if (server.getStatus() !== 'unauthorized' && server.getStatus() !== 'error') continue;
    if (!credentials[info.id]?.tokens?.access_token) continue;
    void server.connect();
  }
}

/**
 * Reconcile the local registry's external servers with the latest storage state.
 */
async function syncExternalServers(
  latestConfigs: McpExternalServerConfig[],
): Promise<void> {
  // Filter out WebMCP configs - they are handled separately
  const httpConfigs = latestConfigs.filter(
    (c): c is McpHttpServerConfig => c.transport !== 'webmcp',
  );

  const latestById = new Map(httpConfigs.map((c) => [c.id, c]));

  // 1. Handle servers that currently exist in the registry
  for (const server of mcpRegistry.getAllServers()) {
    const info = server.getInfo();
    // Skip built-in servers and extension providers: the former are not in
    // `mcpSettings.servers`, and the latter are reconciled by
    // `syncExtensionProviders`.
    if (info.builtin || info.transport === 'extension') continue;

    const latestConfig = latestById.get(info.id);

    if (!latestConfig) {
      // Server was removed in settings → unregister locally and forget the
      // credentials the user granted it.
      mcpRegistry.unregister(info.id);
      void deleteCredentials(info.id);
      continue;
    }

    // Server still exists — check if enabled state changed
    if (typeof (server as { updateConfig?: unknown }).updateConfig === 'function') {
      const currentEnabled = info.enabled;
      const newEnabled = latestConfig.enabled;

      if (currentEnabled !== newEnabled) {
        (server as unknown as { updateConfig(config: McpHttpServerConfig): void }).updateConfig(
          latestConfig,
        );

        if (newEnabled) {
          // Was disabled, now enabled → connect
          server.connect();
        } else {
          // Was enabled, now disabled → disconnect
          server.disconnect();
        }
      }
    }
  }

  // 2. Handle newly added servers (exist in settings but not in registry)
  for (const config of httpConfigs) {
    if (!mcpRegistry.getServer(config.id)) {
      const server = registerExternalServer(config);
      if (config.enabled) {
        server.connect();
      }
    }
  }

  mcpRegistry.notifyChange();
}

/**
 * Synchronize the page-scoped WebMCP servers with the feature setting.
 *
 * Enabling starts the manager (which reads session storage and registers one
 * server per tab with tools); disabling removes every page server it created.
 * Idempotent: the manager ignores repeated starts.
 */
async function syncWebMcpServers(enabled: boolean): Promise<void> {
  try {
    if (enabled) {
      await webMcpServers.start();
    } else {
      await webMcpServers.stop();
    }
  } catch (error) {
    // WebMCP discovery is additive. A storage listener failure must not take
    // the rest of the registry (and therefore every other tool) down with it.
    console.error('[Lumo MCP] WebMCP page-server sync failed:', error);
  }
}
