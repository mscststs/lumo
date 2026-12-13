/**
 * The width arithmetic behind split view: how many columns fit, and when the
 * current split has to give up its divider drags.
 *
 * These are boundary values, so they are pinned as a table here rather than
 * through a rendered `SplitView`: a jsdom render can only reach them by stubbing
 * `ResizeObserver` at a width somebody picked, and the widths that matter are
 * exactly the two thresholds and their predecessors.
 */
import { describe, it, expect } from 'vitest';
import {
  DIVIDER_WIDTH,
  MIN_PANEL_WIDTH,
  THRESHOLD_2_PANELS,
  THRESHOLD_3_PANELS,
  availablePanelWidth,
  computeMaxPanels,
  panelsTooNarrow,
} from '@/lib/platform/panel-columns';

describe('how many columns fit', () => {
  it('widens from 1 to 2 to 3 exactly at the thresholds', () => {
    // Both sides of each threshold: `>=` versus `>` is the whole contract, and a
    // side panel is routinely opened at a width that lands near one.
    const cases: Array<[number, number]> = [
      [0, 1],
      [THRESHOLD_2_PANELS - 1, 1],
      [THRESHOLD_2_PANELS, 2],
      [THRESHOLD_3_PANELS - 1, 2],
      [THRESHOLD_3_PANELS, 3],
      [4000, 3],
    ];
    for (const [width, columns] of cases) {
      expect(computeMaxPanels(width, 3), `${width}px → ${columns} columns`).toBe(columns);
    }
  });

  it('never exceeds the user setting, and never dips below one column', () => {
    // The setting is a cap, not a request: three panels in a 400px panel would be
    // ~130px each.
    expect(computeMaxPanels(4000, 1)).toBe(1);
    expect(computeMaxPanels(4000, 2)).toBe(2);
    expect(computeMaxPanels(THRESHOLD_2_PANELS, 1)).toBe(1);
    expect(computeMaxPanels(0, 1)).toBe(1);
  });
});

describe('width available to the columns', () => {
  it('subtracts one divider between each pair of columns', () => {
    expect(availablePanelWidth(800, 1)).toBe(800);
    expect(availablePanelWidth(800, 2)).toBe(800 - DIVIDER_WIDTH);
    expect(availablePanelWidth(800, 3)).toBe(800 - 2 * DIVIDER_WIDTH);
  });

  it('does not go up for a count below one', () => {
    // A layout with no panels still reports a width rather than a wider one; the
    // divider subtraction is a `Math.max(0, …)` on the gaps, not on the result.
    expect(availablePanelWidth(800, 0)).toBe(800);
  });
});

describe('when a split is too narrow to use', () => {
  it('accepts a column exactly at the minimum and rejects one below it', () => {
    // Two columns: available = width - 8, and each gets half. 728px is exactly
    // 360px per column.
    const exact = 2 * MIN_PANEL_WIDTH + DIVIDER_WIDTH;
    expect(panelsTooNarrow([1, 0], {}, exact)).toBe(false);
    expect(panelsTooNarrow([1, 0], {}, exact - 1)).toBe(true);
  });

  it('judges by the dragged widths, not by an equal share', () => {
    // 3 columns in 1150px: 1134 available. Even thirds are fine, but a drag that
    // left one column at a fifth of that is not.
    const width = THRESHOLD_3_PANELS;
    expect(panelsTooNarrow([2, 1, 0], {}, width)).toBe(false);
    expect(panelsTooNarrow([2, 1, 0], { 2: 0.2, 1: 0.4, 0: 0.4 }, width)).toBe(true);
  });

  it('has nothing to judge with one column or an unmeasured container', () => {
    // One column gets the whole width; before the first measurement there is no
    // layout to refuse, and refusing one would fight the restoring order.
    expect(panelsTooNarrow([0], {}, 100)).toBe(false);
    expect(panelsTooNarrow([1, 0], {}, 0)).toBe(false);
    expect(panelsTooNarrow([], {}, 800)).toBe(false);
  });
});
