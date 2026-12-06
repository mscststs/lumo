/**
 * The VM subsystem's single logger.
 *
 * One prefix, one place: the offscreen document has no UI, so every diagnostic
 * from the kernel session, the executor and the port host has to be findable in
 * one filter (`[lumo:vm]` in the offscreen console).
 */
export function vmLog(...args: unknown[]): void {
  console.warn('[lumo:vm]', ...args);
}
