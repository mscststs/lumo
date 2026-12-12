import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

const LOCALES_DIR = fileURLToPath(new URL('../../i18n/locales', import.meta.url));
const VIRTUAL_ID = 'virtual:lumo-worker-copy';
const RESOLVED_ID = `\0${VIRTUAL_ID}`;

/**
 * The copy a **service worker** needs, generated from the locale bundles.
 *
 * A worker cannot `import()` — Chrome rejects it on `ServiceWorkerGlobalScope`
 * (w3c/ServiceWorker#1356) — so anything it renders has to arrive through a
 * static import. It also cannot use i18next: the instance starts on the bundled
 * English fallback and only a *document* ever switches it, so `i18n.t()` in the
 * worker silently answers in English.
 *
 * What the worker renders is small and fixed: the right-click menu labels and the
 * completion notification. This plugin composes exactly those two sections out of
 * `i18n/locales/*.json` into one virtual module, so the worker ships ~45 KB of
 * copy instead of 1.5 MB of bundles — and, more importantly, the locale files
 * stay the single source of truth. Editing a translation needs no second edit and
 * no generated file to keep in sync.
 *
 * Imported as `virtual:lumo-worker-copy` (typed in `types/worker-copy.d.ts`).
 */
export function workerCopyPlugin(): Plugin {
  return {
    name: 'lumo:worker-copy',
    resolveId(source) {
      return source === VIRTUAL_ID ? RESOLVED_ID : null;
    },
    load(id) {
      if (id !== RESOLVED_ID) return null;

      const entries = readdirSync(LOCALES_DIR)
        .filter((file) => file.endsWith('.json'))
        .sort()
        .map((file) => {
          this.addWatchFile(`${LOCALES_DIR}/${file}`);
          const tag = file.replace(/\.json$/, '');
          const bundle = JSON.parse(readFileSync(`${LOCALES_DIR}/${file}`, 'utf8'));
          const copy = { menu: bundle.menu, notification: bundle.notification.turnComplete };
          return `${JSON.stringify(tag)}: ${JSON.stringify(copy)}`;
        });

      return `export const locales = {\n${entries.join(',\n')}\n};\n`;
    },
  };
}
