/**
 * `consumePortError` exists to clear `chrome.runtime.lastError` on a port that
 * closes for an expected reason. What matters is that reading it is observable
 * (Chrome clears it on read) and that a context without `chrome` is not a crash.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { consumePortError } from '@/lib/platform/runtime-errors';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('consumePortError', () => {
  it('returns the message once, the way Chrome clears it on read', () => {
    let pending: { message: string } | undefined = {
      message: 'Could not establish connection. Receiving end does not exist.',
    };
    vi.stubGlobal('chrome', {
      runtime: {
        get lastError() {
          const value = pending;
          pending = undefined;
          return value;
        },
      },
    });
    expect(consumePortError()).toContain('Could not establish connection');
    expect(consumePortError()).toBeUndefined();
  });

  it('is a no-op when there is no pending error', () => {
    vi.stubGlobal('chrome', { runtime: {} });
    expect(consumePortError()).toBeUndefined();
  });

  it('is a no-op outside an extension context', () => {
    vi.stubGlobal('chrome', undefined);
    expect(consumePortError()).toBeUndefined();
  });
});
