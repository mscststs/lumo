/**
 * The `chrome.runtime.Port` double the turn-host tests drive.
 *
 * A host and a panel talk over a real port, so the test needs a pair whose
 * messages arrive on a macrotask (as Chrome's do) and whose disconnect reaches
 * the other side exactly once. Everything here is transport, none of it is the
 * behaviour under test.
 */

import { vi } from 'vitest';

export class FakePort {
  readonly name: string;
  peer: FakePort | null = null;
  private messageListeners = new Set<(message: unknown) => void>();
  private disconnectListeners = new Set<() => void>();

  onMessage = {
    addListener: (listener: (message: unknown) => void) => this.messageListeners.add(listener),
    removeListener: (listener: (message: unknown) => void) => this.messageListeners.delete(listener),
  };

  onDisconnect = {
    addListener: (listener: () => void) => this.disconnectListeners.add(listener),
    removeListener: (listener: () => void) => this.disconnectListeners.delete(listener),
  };

  constructor(name: string) {
    this.name = name;
  }

  postMessage(message: unknown): void {
    const peer = this.peer;
    if (!peer) throw new Error('Attempting to use a disconnected port object');
    // Ports are asynchronous; deliver on a macrotask to interleave like Chrome.
    setTimeout(() => {
      if (this.peer === peer) peer.deliver(message);
    }, 0);
  }

  deliver(message: unknown): void {
    for (const listener of [...this.messageListeners]) listener(message);
  }

  disconnect(): void {
    const peer = this.peer;
    this.peer = null;
    if (!peer) return;
    peer.peer = null;
    for (const listener of [...peer.disconnectListeners]) listener();
  }
}

/** The host has no `chrome.storage`; the bridge stands in for it. */
export const storageData = new Map<string, Record<string, unknown>>();

/** Every bridge request the host sent to the "worker". */
export const bridgeCalls: Array<Record<string, unknown>> = [];

/** Install a `chrome` whose `runtime.connect` yields a linked `FakePort` pair. */
export async function installHostChrome(): Promise<void> {
  const { installRemoteStorage } = await import('@/lib/platform/runtime-storage');
  const connectListeners: Array<(port: FakePort) => void> = [];

  vi.stubGlobal('chrome', {
    runtime: {
      id: 'test-extension',
      connect: ({ name }: { name: string }) => {
        const hostSide = new FakePort(name);
        const clientSide = new FakePort(name);
        hostSide.peer = clientSide;
        clientSide.peer = hostSide;
        for (const listener of [...connectListeners]) listener(hostSide);
        return clientSide;
      },
      onConnect: {
        addListener: (listener: (port: FakePort) => void) => connectListeners.push(listener),
        removeListener: (listener: (port: FakePort) => void) => {
          const index = connectListeners.indexOf(listener);
          if (index >= 0) connectListeners.splice(index, 1);
        },
      },
      sendMessage: async (message: Record<string, unknown>) => {
        bridgeCalls.push(message);
        // The worker answers every request with an envelope.
        return { ok: true, value: null };
      },
      getURL: (path: string) => `chrome-extension://test/${path}`,
    },
    storage: {
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  });

  installRemoteStorage({
    get: async (area, keys) => {
      const all = storageData.get(area) ?? {};
      if (keys == null) return { ...all };
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.map((key) => [key, all[key]]));
    },
    set: async (area, values) => {
      storageData.set(area, { ...(storageData.get(area) ?? {}), ...values });
    },
    remove: async (area, keys) => {
      const all = { ...(storageData.get(area) ?? {}) };
      for (const key of Array.isArray(keys) ? keys : [keys]) delete all[key];
      storageData.set(area, all);
    },
  });
}

/** Badge counts the host pushed, in order. */
export function badgeCounts(): number[] {
  return bridgeCalls
    .filter((call) => call.lumoBridge === 'badge:set')
    .map((call) => Number(call.count));
}
