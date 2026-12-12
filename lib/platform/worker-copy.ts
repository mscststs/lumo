/**
 * The copy a service worker renders, and the only localisation seam it can use.
 *
 * Two constraints decide this module's whole shape:
 *
 * 1. **No dynamic import.** Chrome rejects `import()` on
 *    `ServiceWorkerGlobalScope` (w3c/ServiceWorker#1356), so the worker cannot
 *    fetch a language chunk the way `i18n/load-locale.ts` does for pages. Every
 *    language has to be a static import, which means the payload has to be small
 *    and fixed — hence one table of exactly what the worker renders.
 * 2. **No i18next instance.** The worker has no React and no `bootstrapPage()`,
 *    so the instance stays on its bundled English fallback; `i18n.t()` there
 *    answers in English no matter what the user picked.
 *
 * The table is generated from `i18n/locales/*.json` at build time
 * (`lib/build/worker-copy-plugin.ts`), so translations still have exactly one
 * home. What the worker needs from them is the right-click menu labels and the
 * completion-notification copy; both live in `copy`.
 *
 * Everything else — the panel, the options page, the docs — keeps using i18next,
 * where copy follows the language actually on screen.
 */

import { locales } from 'virtual:lumo-worker-copy';
import en from '@/i18n/locales/en.json';
import { DEFAULT_LOCALE, resolveLanguage, type LocaleTag } from '@/i18n/locales';

/** One locale's right-click menu labels. `en.json` is the canonical schema. */
export type MenuLabels = typeof en.menu;

/** A key every menu bundle is expected to carry — the registry's `titleKey`. */
export type MenuLabelKey = keyof MenuLabels;

/** One locale's completion-notification copy. */
export type NotificationCopy = typeof en.notification.turnComplete;

/** Everything the worker renders, for one language. */
interface WorkerCopy {
  menu: MenuLabels;
  notification: NotificationCopy;
}

/**
 * The worker copy plus the language it is actually in.
 *
 * The tag is carried explicitly because it can differ from what was asked for: a
 * build that lost a bundle serves English, and a caller that reports the
 * requested tag would be describing text the user is not looking at.
 */
export interface WorkerCopyLocale {
  tag: LocaleTag;
  copy: WorkerCopy;
}

const BY_TAG = new Map<string, WorkerCopy>(
  Object.entries(locales as Record<string, WorkerCopy>).map(([tag, copy]) => [
    tag.toLowerCase(),
    copy,
  ]),
);

/** English is the fallback, and the build always carries it. */
const FALLBACK: WorkerCopy = { menu: en.menu, notification: en.notification.turnComplete };

/**
 * The worker's copy for the user's current language.
 *
 * Reads the same `uiSettings` record the UI does, and never rejects: a menu or a
 * notification that cannot be localised must still be usable, but the fallback is
 * announced instead of swallowed. Silently answering in English is precisely how
 * every locale's right-click menu stayed English while every panel was
 * translated.
 */
export async function loadWorkerCopy(): Promise<WorkerCopyLocale> {
  let preference: unknown;
  try {
    const stored = await chrome.storage.local.get('uiSettings');
    preference = (stored.uiSettings as { language?: unknown } | undefined)?.language;
  } catch (error) {
    // Settings are unreadable, not the copy: `undefined` means "auto", which
    // resolves to the browser's own language rather than a hard-coded English.
    console.warn('[Lumo] Could not read the stored language; following the browser:', error);
  }

  const requested = resolveLanguage(preference);
  const copy = BY_TAG.get(requested.toLowerCase());
  if (copy) return { tag: requested, copy };

  console.warn(
    `[Lumo] This build carries no worker copy for "${requested}"; using "${DEFAULT_LOCALE}".`,
  );
  return { tag: DEFAULT_LOCALE, copy: FALLBACK };
}

/**
 * One menu label, falling back to English for a key a locale has not translated.
 *
 * The type already guarantees the key exists in the canonical bundle, and
 * `i18n:check` guarantees it exists in every other one; the fallback covers what
 * is left (a bundle edited after the fact) without dropping a menu item, which
 * would leave a submenu silently missing an action.
 */
export function menuLabel(labels: MenuLabels, key: MenuLabelKey): string {
  return (labels as Record<string, string | undefined>)[key] ?? FALLBACK.menu[key];
}

/**
 * Fill the `{{name}}` slots the bundles use.
 *
 * The notification copy is translated with the same `{{…}}` syntax as the rest of
 * the bundles — deliberately, so `i18n:check` validates its placeholders like any
 * other key — but it is rendered here rather than by i18next.
 */
export function formatCopy(template: string, values: Record<string, string | undefined>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name: string) => {
    const value = values[name];
    return value === undefined ? match : value;
  });
}
