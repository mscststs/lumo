import type { ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';

/**
 * The one way a settings row appears and disappears on a conditions change.
 *
 * Rows that only exist while a precondition holds (a tab-scoped panel, an
 * enabled compaction budget, a theme that follows the system) must not appear
 * or vanish instantly: the rows below them would jump by a row height plus the
 * group gap, which reads as a rendering glitch rather than as cause and effect.
 * Every such row in the options page goes through this component so the motion
 * is identical — same height-and-fade, same 150ms ease-out, same `AnimatePresence`
 * timing as `ConfirmDeleteBar` and `CollapsibleContent`.
 *
 * The gap inside a `space-y-5` group is what makes this more than a `motion.div`.
 * Tailwind v4 puts that gap on the *previous* sibling's `margin-block-end`, so a
 * wrapper that animates its own height leaves the gap behind: it would pop in
 * and out. `-mt-5` cancels the preceding margin and the inner `pt-5` restores it
 * *inside* the animated box, so the gap grows and shrinks with the rows instead
 * of jumping. That is also the contract of this component: it must follow at
 * least one row of the same group (every call site does), because `-mt-5` needs
 * a preceding margin to cancel.
 */
export function SettingsReveal({
  show,
  children,
}: {
  /** The precondition. `false` unmounts the rows — a disabled dead row is worse. */
  show: boolean;
  children: ReactNode;
}) {
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div
          key="reveal"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ duration: 0.15, ease: 'easeOut' }}
          className="-mt-5 overflow-hidden"
        >
          <div className="space-y-5 pt-5">{children}</div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
