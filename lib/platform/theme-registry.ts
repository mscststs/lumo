/**
 * Theme registry — the single source of truth for which themes exist.
 *
 * Deliberately free of React and storage imports: `store/storage-schema` needs
 * `normalizeTheme` to sanitise persisted values, while `lib/theme` (the React
 * layer) imports storage. Keeping the registry here breaks that cycle.
 */

import type { ResolvedTheme, Theme } from '@/types';

/**
 * `dark: true` makes the `.dark` variant (and the Shiki dark overrides in
 * globals.css) apply, so a new dark palette inherits the whole dark-mode
 * treatment and only has to override the tokens it actually changes.
 *
 * `labelKey` lives here rather than in the settings UI so a theme can never
 * ship with a hard-coded English label: the record is keyed by `ResolvedTheme`,
 * so TypeScript rejects a union extension until a label is supplied.
 */
export const THEMES: Record<ResolvedTheme, { dark: boolean; labelKey: string }> = {
  light: { dark: false, labelKey: 'options.ui.themeLight' },
  dark: { dark: true, labelKey: 'options.ui.themeDark' },
  midnight: { dark: true, labelKey: 'options.ui.themeMidnight' },
};

/** Selectable options in display order, `system` last as the "no opinion" pick. */
export const THEME_OPTIONS: { value: Theme; labelKey: string }[] = [
  ...(Object.keys(THEMES) as ResolvedTheme[]).map((value) => ({
    value: value as Theme,
    labelKey: THEMES[value].labelKey,
  })),
  { value: 'system', labelKey: 'options.ui.themeSystem' },
];

/** Theme used when nothing valid is stored. */
export const DEFAULT_THEME: Theme = 'system';

/**
 * Palette `system` paints when the OS asks for dark and the user has not chosen
 * one yet.
 *
 * Kept as the default rather than "whatever is registered first" so the setting
 * ships with the behaviour existing installs already had: `system` used to mean
 * "light/dark", and dark has to stay dark for them.
 */
export const DEFAULT_SYSTEM_DARK_THEME: ResolvedTheme = 'dark';

/**
 * Palettes offered for the `system`-is-dark choice, in registry order.
 *
 * Derived from `THEMES.dark` rather than listed separately, so a new dark
 * palette becomes selectable the moment it is registered — and a light one can
 * never end up here. Labels are reused from the theme options, so the choice
 * reads with the same names the theme picker uses.
 */
export const SYSTEM_DARK_OPTIONS: { value: ResolvedTheme; labelKey: string }[] = (
  Object.keys(THEMES) as ResolvedTheme[]
)
  .filter((name) => THEMES[name].dark)
  .map((name) => ({ value: name, labelKey: THEMES[name].labelKey }));

/**
 * Coerce a persisted system-dark choice into a registered *dark* palette.
 *
 * Rejects `'light'` as firmly as an unknown string: both would leave an
 * OS-dark page painting light tokens, and the user would have no way to tell
 * that from "the OS is light". A missing field — every config written before
 * this setting existed — lands on {@link DEFAULT_SYSTEM_DARK_THEME}.
 */
export function normalizeSystemDarkTheme(value: unknown): ResolvedTheme {
  if (typeof value === 'string' && value in THEMES) {
    const name = value as ResolvedTheme;
    if (THEMES[name].dark) return name;
  }
  return DEFAULT_SYSTEM_DARK_THEME;
}

/**
 * Coerce an arbitrary persisted value into a known theme.
 *
 * Guards two real cases: a config exported by a newer build that knows a theme
 * this build does not, and a config predating the field entirely. Without this
 * an unknown string would land in `data-theme`, match no token block, and leave
 * the UI on light tokens with no way to tell why.
 */
export function normalizeTheme(value: unknown): Theme {
  if (value === 'system') return 'system';
  if (typeof value === 'string' && value in THEMES) return value as Theme;
  return DEFAULT_THEME;
}
