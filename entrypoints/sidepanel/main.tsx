import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import '@/assets/globals.css';
import '@/i18n';
import { bootstrapPage } from '@/lib/platform/page-bootstrap';
import { initMcpRegistry } from '@/lib/mcp';
import { installExtensionRetry } from '@/lib/mcp/extension-retry';

/**
 * Last-resort visibility for rejections nothing else caught.
 *
 * A quota failure on the send path used to surface only as
 * `Uncaught (in promise) Error: Resource::kQuotaBytes quota exceeded`, with no
 * indication of which operation had died. The individual call sites now handle
 * their own failures; this keeps anything still slipping through attributable.
 */
window.addEventListener('unhandledrejection', (event) => {
  console.error('[Lumo] Unhandled promise rejection:', event.reason);
});

/**
 * Registration only — deliberately no connection pass.
 *
 * A turn runs in the offscreen host, which owns every non-worker transport and
 * opens those sessions itself (`lib/mcp/execution-owner.ts`) at each turn start.
 * The panel opens none of its own: it has no MCP surface to feed, so connecting
 * here only added a second SSE stream and a second OAuth consumer per endpoint.
 * Registering is still required — the extension-provider retry below works off
 * the registry, and the inline engine (a platform without an offscreen document)
 * connects at its own turn boundary.
 */
void initMcpRegistry().catch((error) => {
  console.error('[Lumo] Failed to register MCP servers:', error);
});

/**
 * Approving an extension provider happens in that extension's own settings tab.
 * When the user returns to the panel, retry providers that are still waiting so
 * the tool list recovers without a manual Reconnect. Shared with the options
 * page so both notice a grant the same way — see `lib/mcp/extension-retry.ts`.
 */
installExtensionRetry();

// The legacy `conversations` key is dropped by the background script, which runs
// before any extension page — see `entrypoints/background.ts`.
bootstrapPage().then(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
});
