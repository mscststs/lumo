import { useCallback } from 'react';
import { useStorageWatch } from '@/lib/platform/use-storage-watch';
import type { FontSize, UISettings } from '@/types';

export { FONT_SIZE_OPTIONS, DEFAULT_FONT_SIZE, normalizeFontSize } from '@/lib/platform/font-size-registry';

/**
 * `localStorage` key holding the last applied font size, read by
 * `public/theme-preload.js` before first paint to prevent layout shift.
 *
 * Mirrors the same pattern as the theme mirror in `lib/theme.ts`.
 */
const MIRROR_KEY = 'lumo:font-size';

/**
 * Apply a font-size to `<html>`. All `rem`-based sizing in Tailwind and the
 * streamdown overrides scales automatically.
 *
 * Also refreshes the `localStorage` mirror the preload script reads.
 */
export function applyFontSize(size: FontSize) {
  document.documentElement.style.fontSize = `${size}px`;

  try {
    localStorage.setItem(MIRROR_KEY, String(size));
  } catch {
    // no-op — same as theme mirror
  }
}

/**
 * Keeps the font size in sync for the lifetime of the page.
 *
 * Performs *no* storage read: `theme-preload.js` paints the mirrored value
 * before the first frame and `bootstrapPage` paints the authoritative one before
 * React mounts. This component only reacts to changes from other contexts (e.g.
 * the options page updating the setting while the side panel is open).
 */
export function FontSizeInit() {
  useStorageWatch<UISettings>(
    'uiSettings',
    useCallback((newValue) => {
      if (newValue?.fontSize) {
        applyFontSize(newValue.fontSize);
      }
    }, []),
  );

  return null;
}
