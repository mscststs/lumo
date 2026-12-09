/**
 * The scope this side panel document is currently showing.
 *
 * React context would be the obvious carrier, and it is the wrong one: the
 * decision it feeds — whether an unmounting panel should keep its turn running
 * or stop it — is made inside an unmount cleanup, where the captured context
 * value is by definition the one from the last render (the *old* scope). React
 * also runs cleanups during a commit, after the state that caused the change was
 * applied, so a module-level value that was updated **before** the render is the
 * only source that agrees with the commit that is running.
 *
 * `lib/platform/active-tab.ts` writes to it synchronously from the Chrome tab
 * event, and `lib/hooks/use-panel-scope.ts` renders from it. Nothing else may
 * write: a second writer would make the value's timing depend on effect order,
 * which is exactly what this module exists to avoid.
 */

import { sameScope, type PanelScope } from '@/lib/platform/panel-scope';

let current: PanelScope | null = null;
const listeners = new Set<() => void>();

/** `null` until the document has resolved its window and active tab. */
export function getPanelScope(): PanelScope | null {
  return current;
}

/**
 * Publish the resolved scope.
 *
 * Keeps the previous object when nothing meaningful changed, so
 * `useSyncExternalStore` sees a stable snapshot instead of a new object on every
 * tab event that did not actually move the scope.
 */
export function setPanelScope(next: PanelScope | null): void {
  if (next === null ? current === null : sameScope(current, next)) return;
  current = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      console.error('[Lumo] Panel scope listener failed:', error);
    }
  }
}

export function subscribePanelScope(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
