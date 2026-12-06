/**
 * Whether *this* context executes the built-in servers, or mirrors the worker's.
 *
 * The offscreen turn host has no `chrome.tabs`/`scripting`/`debugger`, so it
 * cannot run the built-ins itself: it receives the worker's declarations as a
 * catalog (`tools:catalog`) and proxies execution. Every other context (worker,
 * side panel, options page) registers the real servers.
 *
 * The flag lives here — not in the registration pass — because registration and
 * connection both read it and neither may import the other.
 */

import { mcpRegistry } from './registry';
import { applyBrokeredCatalog } from './brokered-server';
import type { BrokeredServer } from '@/lib/platform/runtime-bridge';

export type BrokeredCatalogSource = () => Promise<BrokeredServer[]>;

/**
 * When set, this context mirrors the worker's built-ins instead of owning them.
 * `null` means "register the real servers" (tests and any context with `chrome.*`).
 */
let source: BrokeredCatalogSource | null = null;

/** True in the offscreen host, i.e. when the built-ins belong to the worker. */
export function isBrokered(): boolean {
  return source !== null;
}

/** Read the catalog source, or `undefined` when this context owns its servers. */
export function brokeredCatalogSource(): BrokeredCatalogSource | null {
  return source;
}

/** Point this context at the worker's catalog (or restore local servers). */
export function setBrokeredCatalogSource(next: BrokeredCatalogSource | null): void {
  source = next;
}

/** Re-mirror the worker's catalog after it announced a change. */
export async function refreshBrokeredTools(): Promise<void> {
  if (!source) return;
  applyBrokeredCatalog(mcpRegistry, await source());
}
