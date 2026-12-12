/**
 * Lazy locale resource source.
 *
 * Fifty-five full translation bundles at ~20 KB each is ~1 MB. Eagerly importing
 * them would put all of that in every entry point — the side panel, the options
 * page and the background service worker — while each session only ever needs
 * one. `import.meta.glob` (without `eager`) emits one chunk per locale, so the
 * active language costs a single local file read and the rest are never fetched.
 *
 * English is the exception: it is the fallback bundle i18next resolves missing
 * keys against, so it is imported statically — and explicitly excluded from the
 * glob below. Without the exclusion the same module would be both statically
 * inlined and dynamically imported, and Rollup would warn that it cannot move
 * `en.json` into its own chunk.
 *
 * Nothing here knows about i18next: this module answers "what are the strings
 * for this tag?" and `i18n/backend.ts` is the i18next adapter around it. That
 * split is what keeps the UI stack (i18next, React) out of every non-UI caller.
 *
 * **Not for the service worker.** A Chrome service worker cannot `import()` — it
 * is rejected on `ServiceWorkerGlobalScope` by the HTML specification — so a lazy
 * chunk can never arrive there. The right-click menu labels therefore live in
 * `lib/platform/worker-copy.ts`, which bundles its own (much smaller) table
 * statically, and `npm run check:background` fails the build if anything in the
 * worker's import closure reintroduces a dynamic import.
 */

import en from './locales/en.json';
import { DEFAULT_LOCALE } from './locales';

/** Shape of a translation bundle. `en.json` is the canonical schema. */
export type LocaleBundle = typeof en;

/**
 * A bundle this build ships could not be produced for the requested tag.
 *
 * Thrown — never swallowed into English — because "the caller asked for zh-CN
 * and got English" is indistinguishable from success at the type level: the
 * previous `return en` shape is what let a failed chunk load render an English
 * UI while the settings picker still claimed 简体中文. Callers that can live with
 * English say so explicitly, and log it.
 */
export class LocaleLoadError extends Error {
  /** The tag that could not be loaded. */
  readonly tag: string;

  constructor(tag: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LocaleLoadError';
    this.tag = tag;
  }
}

const loaders = import.meta.glob<{ default: LocaleBundle }>([
  './locales/*.json',
  '!./locales/en.json',
]);

const cache = new Map<string, LocaleBundle>([[DEFAULT_LOCALE, en as LocaleBundle]]);

/** How many times one bundle may be fetched before the failure is reported. */
const ATTEMPTS = 2;

/**
 * Load a bundle by BCP-47 tag.
 *
 * Rejects with `LocaleLoadError` for a tag this build does not ship and for a
 * chunk that failed to fetch. The second attempt is a real fetch — a module
 * registry does not cache a rejected dynamic import, and a dev-server restart
 * or an evicted chunk entry is exactly the transient case worth one retry.
 */
export async function loadLocaleBundle(tag: string): Promise<LocaleBundle> {
  const cached = cache.get(tag);
  if (cached) return cached;

  const loader = loaders[`./locales/${tag}.json`];
  if (!loader) {
    throw new LocaleLoadError(tag, `This build does not ship a "${tag}" bundle.`);
  }

  let failure: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    try {
      const module = await loader();
      cache.set(tag, module.default);
      return module.default;
    } catch (error) {
      failure = error;
    }
  }

  throw new LocaleLoadError(tag, `Failed to load the "${tag}" language bundle.`, {
    cause: failure,
  });
}

/** Drop a cached bundle (used by tests). */
export function clearLocaleCache(): void {
  cache.clear();
  cache.set(DEFAULT_LOCALE, en as LocaleBundle);
}
