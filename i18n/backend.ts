/**
 * i18next backend over the code-split bundles.
 *
 * This is i18next's own extension point for "resources come from somewhere
 * else": instead of the app hand-feeding `addResourceBundle` (and keeping its own
 * `loaded` bookkeeping in sync with it), i18next asks for a language, the answer
 * lands in its store, and `changeLanguage` resolves only after that round trip.
 *
 * Two constraints follow from that, and `i18n/index.ts` sets both:
 *
 * - `partialBundledLanguages` — English is bundled statically (it is the
 *   fallback every other bundle is resolved against), otherwise i18next skips
 *   the backend entirely once `resources` is passed.
 * - `load: 'currentOnly'` — we ship exact tags only (`zh-CN`), so resolving
 *   `zh-CN` → `zh` would ask this backend for a bundle that does not exist.
 */

import type { BackendModule, ReadCallback } from 'i18next';
import { loadLocaleBundle, type LocaleBundle } from './load-locale';

/**
 * The i18next `ResourceKey` shape: a namespace tree of strings. `LocaleBundle`
 * is the same object with literal keys, so no conversion is needed.
 */
function toResources(bundle: LocaleBundle): Record<string, unknown> {
  return bundle as unknown as Record<string, unknown>;
}

export const bundleBackend: BackendModule = {
  type: 'backend',

  // Nothing to configure: the bundle map is compiled into the chunk.
  init() {},

  read(language: string, _namespace: string, callback: ReadCallback) {
    loadLocaleBundle(language).then(
      (bundle) => callback(null, toResources(bundle) as never),
      // A load failure is reported to i18next, not papered over with English:
      // `i18n/resolvedLanguage` then keeps pointing at the fallback bundle, which
      // is how `applyLanguage` notices that the switch did not really happen.
      (error: unknown) => callback(error as Error, false),
    );
  },
};
