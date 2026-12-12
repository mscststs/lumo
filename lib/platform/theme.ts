import { useEffect, useState, useCallback } from 'react';
import { storage } from '@/lib/platform/storage';
import { useStorageWatch } from '@/lib/platform/use-storage-watch';
import type { ResolvedTheme, Theme, UISettings } from '@/types';
import {
  DEFAULT_SYSTEM_DARK_THEME,
  DEFAULT_THEME,
  THEMES,
  normalizeSystemDarkTheme,
  normalizeTheme,
} from '@/lib/platform/theme-registry';

export {
  THEMES,
  THEME_OPTIONS,
  SYSTEM_DARK_OPTIONS,
  DEFAULT_THEME,
  DEFAULT_SYSTEM_DARK_THEME,
  normalizeTheme,
} from '@/lib/platform/theme-registry';

/**
 * `localStorage` key holding the last painted palette, read by
 * `public/theme-preload.js` before first paint.
 *
 * A cache, never the source of truth — that stays `chrome.storage.local`. It
 * exists solely because `chrome.storage` is async and so cannot be consulted
 * before the browser paints; `localStorage` is synchronous and shared across
 * every page on the extension origin. Only ever holds a `ResolvedTheme` (never
 * `'system'`), so the preload script does not have to re-run media queries for
 * a value that was already resolved here.
 */
const MIRROR_KEY = 'lumo:resolved-theme';

/**
 * `localStorage` key holding which palette `system` paints when the OS asks for
 * dark, mirrored for the same reason as {@link MIRROR_KEY}.
 *
 * The preload needs it only in its fallback branch (no resolved mirror yet —
 * a fresh profile, cleared storage), where it must still pick the user's
 * dark palette rather than the shipped default. Written on every apply so it
 * is never older than the setting itself.
 */
const SYSTEM_DARK_MIRROR_KEY = 'lumo:system-dark-theme';

/** Resolve a preference to the palette that should actually be painted. */
function resolveTheme(theme: Theme, systemDarkTheme: ResolvedTheme): ResolvedTheme {
  if (theme !== 'system') return theme;
  return window.matchMedia('(prefers-color-scheme: dark)').matches
    ? systemDarkTheme
    : 'light';
}

/**
 * Paint a theme onto `<html>` via two coordinated channels:
 * - `.dark` class — drives Tailwind's `dark:` variant and the Shiki overrides,
 *   shared by every dark palette.
 * - `data-theme` attribute — selects the specific token block. Dark palettes
 *   layer on top of `.dark` as `.dark[data-theme='…']`, so each one only
 *   restates the tokens it changes.
 *
 * `systemDarkTheme` only matters for `theme: 'system'`; it defaults to the
 * shipped palette so a caller that predates the setting (or a config without
 * it) paints exactly what it used to.
 *
 * Also refreshes the `localStorage` mirrors the preload script reads, so the
 * *next* page load in this palette starts out already correct.
 */
export function applyTheme(
  theme: Theme,
  systemDarkTheme: ResolvedTheme = DEFAULT_SYSTEM_DARK_THEME,
) {
  const root = document.documentElement;
  const resolved = resolveTheme(theme, systemDarkTheme);
  root.classList.toggle('dark', THEMES[resolved].dark);
  root.dataset.theme = resolved;

  // Hand the first-paint inline styles back to the stylesheet.
  //
  // `theme-preload.js` writes an inline background and `color-scheme` because in
  // dev builds no stylesheet exists yet at first paint. Inline styles beat any
  // rule, so leaving them would freeze the page on the palette that was mirrored
  // and make every later theme switch a no-op for the canvas. By the time this
  // runs the stylesheet is live and owns both properties, so clearing them is
  // safe — and doing it here (rather than on a timer) means there is no frame in
  // which neither the inline style nor the stylesheet applies.
  if (root.hasAttribute('data-theme-preload')) {
    root.removeAttribute('data-theme-preload');
    root.style.backgroundColor = '';
    root.style.colorScheme = '';
  }

  // Swallowed deliberately: a failed mirror write (quota, disabled storage,
  // partitioned context) costs a flash on the next load and nothing more, so it
  // must not take down the paint that just succeeded.
  try {
    localStorage.setItem(MIRROR_KEY, resolved);
    localStorage.setItem(SYSTEM_DARK_MIRROR_KEY, systemDarkTheme);
  } catch {
    // no-op
  }
}

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(DEFAULT_THEME);
  const [systemDarkTheme, setSystemDarkTheme] = useState<ResolvedTheme>(
    DEFAULT_SYSTEM_DARK_THEME,
  );

  /** Publish both halves of the preference: what to follow, and what to paint. */
  const apply = useCallback((settings: UISettings) => {
    const nextTheme = normalizeTheme(settings.theme);
    const nextSystemDark = normalizeSystemDarkTheme(settings.systemDarkTheme);
    setTheme(nextTheme);
    setSystemDarkTheme(nextSystemDark);
    applyTheme(nextTheme, nextSystemDark);
  }, []);

  useEffect(() => {
    storage.getUISettings().then(apply);
  }, [apply]);

  // Watch for theme changes from other contexts (e.g. options page)
  useStorageWatch<UISettings>(
    'uiSettings',
    useCallback(
      (newValue) => {
        if (newValue) apply(newValue);
      },
      [apply],
    ),
  );

  const updateTheme = async (newTheme: Theme) => {
    setTheme(newTheme);
    applyTheme(newTheme, systemDarkTheme);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, theme: newTheme });
  };

  /**
   * Store and paint the `system`-is-dark palette.
   *
   * Applied immediately even when the current theme is explicit: the choice is
   * a preference, not a paint, and an explicit theme ignores it until the user
   * goes back to `system`.
   */
  const updateSystemDarkTheme = async (newSystemDarkTheme: ResolvedTheme) => {
    const next = normalizeSystemDarkTheme(newSystemDarkTheme);
    setSystemDarkTheme(next);
    applyTheme(theme, next);
    const settings = await storage.getUISettings();
    await storage.setUISettings({ ...settings, systemDarkTheme: next });
  };

  return {
    theme,
    setTheme: updateTheme,
    systemDarkTheme,
    setSystemDarkTheme: updateSystemDarkTheme,
  };
}

/**
 * Keeps the painted theme correct for the lifetime of the page.
 *
 * Performs *no* storage read on mount: `theme-preload.js` paints the mirrored
 * palette before the first frame and `bootstrapPage` paints the authoritative
 * one before React mounts, so a read here would be the third read of the same
 * record on every panel open and could not change the result. This component
 * only reacts to change — the OS flipping appearance, or another context
 * editing the setting.
 */
export function ThemeInit() {
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => {
      storage.getUISettings().then((settings) => {
        if (normalizeTheme(settings.theme) === 'system') {
          applyTheme('system', normalizeSystemDarkTheme(settings.systemDarkTheme));
        }
      });
    };
    mediaQuery.addEventListener('change', handler);
    return () => {
      mediaQuery.removeEventListener('change', handler);
    };
  }, []);

  // Watch for theme changes from other contexts (e.g. options page)
  useStorageWatch<UISettings>(
    'uiSettings',
    useCallback((newValue) => {
      if (!newValue) return;
      applyTheme(
        normalizeTheme(newValue.theme),
        normalizeSystemDarkTheme(newValue.systemDarkTheme),
      );
    }, []),
  );

  return null;
}
