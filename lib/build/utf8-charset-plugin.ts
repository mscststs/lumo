import type { Plugin } from 'vite';

/**
 * WXT entrypoints that are emitted as classic scripts and injected into pages.
 * Their encoding is the one case where the page's own charset can matter, so
 * they keep WXT's ASCII-safe default; everything else in the extension is
 * parsed as UTF-8.
 */
const CLASSIC_SCRIPT_ENTRY = /wxt-(?:content-script|unlisted-script)-/;

function isClassicScriptBuild(lib: unknown): boolean {
  const entry =
    lib && typeof lib === 'object' && 'entry' in lib ? (lib as { entry?: unknown }).entry : undefined;
  const entries = Array.isArray(entry) ? entry : [entry];
  return entries.some((value) => typeof value === 'string' && CLASSIC_SCRIPT_ENTRY.test(value));
}

/**
 * Re-enables UTF-8 output for every build where it is unambiguously safe.
 *
 * WXT pins `esbuild.charset` to `"ascii"` for **all** builds
 * (`wxt/dist/core/builders/vite/index.mjs`). The default is defensive: a classic
 * content script is injected into documents whose encoding is not ours to
 * assume. But extension pages, the module service worker and the shared chunks
 * they import are always UTF-8, and escaping every non-ASCII character as
 * `\uXXXX` (six bytes per code unit) inflates the 55 shipped language bundles
 * by roughly 1.6x on disk — ~1.5 MB of the installed extension, all of it
 * translation text that gzip does not fully recover because the escape
 * sequences themselves are repetitive but the source characters are not.
 *
 * The decision is made per Rollup build (WXT builds each entrypoint group
 * separately), so content scripts keep the ASCII behaviour without a global
 * trade-off.
 */
export function utf8CharsetPlugin(): Plugin {
  return {
    name: 'lumo:utf8-charset',
    config(config) {
      if (isClassicScriptBuild(config.build?.lib)) return;
      return { esbuild: { charset: 'utf8' } };
    },
  };
}
