/**
 * How many panel columns fit, and how wide each one ends up.
 *
 * All of split view's geometry derives from one measured number — the container's
 * width — so it lives here as pure functions instead of inline in `SplitView`:
 * the thresholds are boundary values, and a boundary that is only reachable
 * through a stubbed `ResizeObserver` never actually gets probed.
 *
 * A column narrower than `MIN_PANEL_WIDTH` is not usable — the transcript, the
 * composer and the toolbar all stop fitting — so such a layout is refused rather
 * than rendered squeezed.
 */

/** Minimum width of a panel, in pixels. Below this its own UI breaks. */
export const MIN_PANEL_WIDTH = 360;
/** Width of the draggable divider between two panels, in pixels. */
export const DIVIDER_WIDTH = 8;
/** Container width at which a second column starts to fit. */
export const THRESHOLD_2_PANELS = 750;
/** Container width at which a third column starts to fit. */
export const THRESHOLD_3_PANELS = 1150;

/** Most columns split view can ever show. */
export type MaxPanels = 1 | 2 | 3;

/**
 * How many columns the container can show, capped by the user's own setting.
 *
 * `userMax` is a preference, not an override: asking for three panels in a 400px
 * side panel gets one, because three would each be ~130px wide.
 */
export function computeMaxPanels(containerWidth: number, userMax: MaxPanels): number {
  let allowed: MaxPanels = 1;
  if (containerWidth >= THRESHOLD_3_PANELS) {
    allowed = 3;
  } else if (containerWidth >= THRESHOLD_2_PANELS) {
    allowed = 2;
  }
  return Math.min(allowed, userMax);
}

/** Width available to the columns themselves, once the dividers are subtracted. */
export function availablePanelWidth(containerWidth: number, visibleCount: number): number {
  return containerWidth - Math.max(0, visibleCount - 1) * DIVIDER_WIDTH;
}

/**
 * Whether the current split leaves a column too narrow to be usable.
 *
 * Called on every resize, so the layout can fall back to an equal split instead
 * of remembering a divider drag that only worked at the previous width.
 */
export function panelsTooNarrow(
  order: readonly number[],
  ratios: Readonly<Record<number, number>>,
  containerWidth: number,
): boolean {
  const count = order.length;
  // Nothing can be too narrow with one column: it gets the whole width.
  if (count <= 1) return false;
  const available = availablePanelWidth(containerWidth, count);
  // Unmeasured (or impossibly small) container: there is no layout to judge yet.
  if (available <= 0) return false;
  return order.some(
    (slot) => (ratios[slot] ?? 1 / count) * available < MIN_PANEL_WIDTH,
  );
}
