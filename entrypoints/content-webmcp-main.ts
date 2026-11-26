/**
 * WebMCP MAIN world content script.
 *
 * Runs in the page's MAIN world to access `document.modelContext`.
 * Responsibilities:
 * 1. Initialize the WebMCP polyfill for engines that have no native API
 * 2. Hand off to the page monitor (`webmcp-page-monitor.ts`), which discovers
 *    tools, reports changes to the ISOLATED-world bridge, and executes calls
 *
 * Discovery does **not** depend on `navigator.modelContextTesting`: Chrome 150+
 * moved WebMCP to `document.modelContext` and later removed the testing API.
 * The polyfill only runs when the native API is absent — with the API present it
 * returns early, which is why filling in a testing shim was never a viable
 * compatibility path.
 *
 * Injection is hand-rolled in `webmcp-manager.ts` (MAIN world, document_start)
 * and only happens when the WebMCP feature is enabled in settings.
 *
 * `defineUnlistedScript`, not `defineContentScript`: WXT types an entrypoint by
 * *file name*, and only `content.ts` / `*.content.ts` become content scripts.
 * This file is built as an unlisted script whatever it declares, so the
 * `matches` / `world` / `runAt` / `registration` keys that used to sit here were
 * silently ignored — they described a registration WXT never performed, while
 * the real one lives in `webmcp-manager.ts`. Worse, the content-script form
 * promises a `ContentScriptContext` argument that an unlisted script is never
 * given.
 */
import { initializeWebMCPPolyfill } from '@mcp-b/webmcp-polyfill';
import { startWebMcpPageMonitor } from '@/lib/mcp/webmcp-page-monitor';

export default defineUnlistedScript(() => {
  // `enableWebMcp` registers the script *and* injects it into open tabs, so
  // the same file lands in one document twice on the enabling pass. A second
  // copy would install a second monitor and double every report.
  const guard = window as typeof window & { __lumoWebmcpMainReady?: boolean };
  if (guard.__lumoWebmcpMainReady) return;
  guard.__lumoWebmcpMainReady = true;

  /*
   * No-op on Chrome 150+ (native `document.modelContext` already exists); on
   * older engines it provides `document.modelContext` plus the testing shim the
   * page API falls back to. Either way, nothing here reads the shim directly.
   */
  initializeWebMCPPolyfill({ installTestingShim: 'if-missing' });

  startWebMcpPageMonitor();
});
