// @vitest-environment jsdom
/**
 * Extension update checks, the background update listener, and the About page
 * actions built on them.
 *
 * Chrome only lets store-installed extensions check updates. The table pins the
 * channel split (store button present vs unpacked absent), the result mapping of
 * `requestUpdateCheck`, the session record that survives a closed About page, and
 * the confirmation gate that protects running turns from `runtime.reload()`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { installChrome } from './helpers/mocks';
import { CHROME_STORE_ID } from '@/lib/platform/extension-info';

vi.mock('react-i18next', async () => (await import('./helpers/mocks')).i18nMock());
vi.mock('@/i18n', () => ({ applyLanguage: vi.fn(async () => 'en') }));
vi.mock('@/lib/platform/theme', () => ({ useTheme: () => ({ setTheme: vi.fn() }) }));
vi.mock('@/lib/platform/storage', () => ({ storage: { exportConfig: vi.fn(), importConfig: vi.fn(), getUISettings: vi.fn() } }));
vi.mock('@/entrypoints/options/about/useStorageUsage', () => ({ useStorageUsage: () => ({ report: null, loading: false, refresh: async () => {} }) }));
vi.mock('@/entrypoints/options/about/DataTransfer', () => ({ DataTransfer: () => null }));
vi.mock('@/entrypoints/options/about/StorageUsageCard', () => ({ StorageUsageCard: () => null }));
vi.mock('@/entrypoints/options/about/AboutLinks', () => ({ AboutLinks: () => null }));

const {
  UPDATE_AVAILABLE_KEY,
  checkForUpdate,
  listenForAvailableUpdates,
  readAvailableUpdate,
  supportsUpdateCheck,
} = await import('@/lib/platform/extension-update');
const { useExtensionUpdate } = await import('@/entrypoints/options/about/useExtensionUpdate');
const { UpdateAction } = await import('@/entrypoints/options/about/UpdateAction');
const { AboutPage } = await import('@/entrypoints/options/About');

type CheckResult = { status: 'no_update' | 'throttled' | 'update_available'; version?: string };

function setManifestVersion(version: string) {
  chrome.runtime.getManifest = (() => ({ version })) as typeof chrome.runtime.getManifest;
}

function setChromeId(id: string) {
  (chrome.runtime as unknown as { id: string }).id = id;
}

function fakeUpdateRuntime() {
  const requestUpdateCheck = vi.fn<() => Promise<CheckResult>>(async () => ({ status: 'no_update' }));
  const reload = vi.fn();
  const chromeFake = installChrome();
  chrome.runtime.requestUpdateCheck = requestUpdateCheck as unknown as typeof chrome.runtime.requestUpdateCheck;
  chrome.runtime.reload = reload;
  return { chromeFake, requestUpdateCheck, reload };
}

/** Emit a session-area change; the shared test double announces local changes only. */
function emitSessionChange(chromeFake: ReturnType<typeof installChrome>, value: unknown) {
  const changes = { [UPDATE_AVAILABLE_KEY]: { newValue: value } };
  for (const listener of chromeFake.listeners) listener(changes, 'session');
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('update channel support', () => {
  it('offers checks to store builds and not to unpacked builds', () => {
    installChrome();
    expect(supportsUpdateCheck()).toBe(false);

    setChromeId(CHROME_STORE_ID);
    expect(supportsUpdateCheck()).toBe(true);
  });

  it('hides the check-update action on an unpacked build', async () => {
    installChrome();
    render(<AboutPage />);
    expect(screen.queryByRole('button', { name: 'options.about.update.check' })).toBeNull();
    cleanup();

    setChromeId(CHROME_STORE_ID);
    render(<AboutPage />);
    screen.getByRole('button', { name: 'options.about.update.check' });
  });
});
describe('available update record', () => {
  it('keeps a newer version and clears one the running build already has', async () => {
    installChrome();
    setManifestVersion('1.0.0');
    await chrome.storage.session.set({
      [UPDATE_AVAILABLE_KEY]: { version: '2.0.0', detectedAt: 5 },
    });
    expect(await readAvailableUpdate()).toEqual({ version: '2.0.0', detectedAt: 5 });

    await chrome.storage.session.set({ [UPDATE_AVAILABLE_KEY]: { version: '1.0.0', detectedAt: 5 } });
    expect(await readAvailableUpdate()).toBeNull();
    expect((await chrome.storage.session.get(UPDATE_AVAILABLE_KEY))[UPDATE_AVAILABLE_KEY]).toBeUndefined();
  });

  it('records the version the background listener hears and ignores stale ones', async () => {
    installChrome();
    let listener: ((details: { version: string }) => void) | undefined;
    (chrome.runtime as unknown as { onUpdateAvailable: unknown }).onUpdateAvailable = {
      addListener: (fn: (details: { version: string }) => void) => { listener = fn; },
    };
    setManifestVersion('1.0.0');

    listenForAvailableUpdates();
    expect(listener).toBeTypeOf('function');

    listener!({ version: '2.0.0' });
    await waitFor(async () =>
      expect((await chrome.storage.session.get(UPDATE_AVAILABLE_KEY))[UPDATE_AVAILABLE_KEY]).toMatchObject({ version: '2.0.0' }),
    );
    setManifestVersion('3.0.0');
    listener!({ version: '2.5.0' });
    await Promise.resolve();
    expect((await chrome.storage.session.get(UPDATE_AVAILABLE_KEY))[UPDATE_AVAILABLE_KEY]).toMatchObject({ version: '2.0.0' });
  });
});
describe('checkForUpdate', () => {
  it('maps every browser answer and turns a reject or missing version into error', async () => {
    const { requestUpdateCheck } = fakeUpdateRuntime();

    requestUpdateCheck.mockResolvedValueOnce({ status: 'no_update', version: undefined });
    expect(await checkForUpdate()).toEqual({ status: 'no_update' });

    requestUpdateCheck.mockResolvedValueOnce({ status: 'throttled', version: undefined });
    expect(await checkForUpdate()).toEqual({ status: 'throttled' });

    requestUpdateCheck.mockResolvedValueOnce({ status: 'update_available', version: '2.0.0' });
    expect(await checkForUpdate()).toEqual({ status: 'update_available', version: '2.0.0' });

    requestUpdateCheck.mockResolvedValueOnce({ status: 'update_available', version: undefined });
    expect(await checkForUpdate()).toEqual({ status: 'error' });

    requestUpdateCheck.mockRejectedValueOnce(new Error('offline'));
    expect(await checkForUpdate()).toEqual({ status: 'error' });

    delete (chrome.runtime as { requestUpdateCheck?: unknown }).requestUpdateCheck;
    expect(await checkForUpdate()).toEqual({ status: 'error' });
  });
});
describe('useExtensionUpdate', () => {
  it('restores a ready update recorded before the page opened', async () => {
    installChrome();
    setManifestVersion('1.0.0');
    await chrome.storage.session.set({
      [UPDATE_AVAILABLE_KEY]: { version: '2.0.0', detectedAt: 5 },
    });
    const { result } = renderHook(() => useExtensionUpdate());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.version).toBe('2.0.0');
  });

  it('goes checking → preparing → ready through the session record, then reloads', async () => {
    const { chromeFake, requestUpdateCheck, reload } = fakeUpdateRuntime();
    setManifestVersion('1.0.0');
    requestUpdateCheck.mockResolvedValueOnce({ status: 'update_available', version: '2.0.0' });

    const { result } = renderHook(() => useExtensionUpdate());
    await act(async () => {
      await result.current.check();
    });
    expect(result.current.status).toBe('preparing');
    expect(result.current.version).toBe('2.0.0');

    await act(async () => {
      await chrome.storage.session.set({
        [UPDATE_AVAILABLE_KEY]: { version: '2.0.0', detectedAt: 6 },
      });
      emitSessionChange(chromeFake, { version: '2.0.0', detectedAt: 6 });
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));

    act(() => result.current.restart());
    expect(reload).toHaveBeenCalledOnce();
  });

  it('reports up to date, throttled and failure', async () => {
    const { requestUpdateCheck } = fakeUpdateRuntime();
    setManifestVersion('1.0.0');

    const { result } = renderHook(() => useExtensionUpdate());
    requestUpdateCheck.mockResolvedValueOnce({ status: 'no_update', version: undefined });
    await act(async () => {
      await result.current.check();
    });
    expect(result.current.status).toBe('up_to_date');
    expect(result.current.checkedAt).toBeTypeOf('number');

    requestUpdateCheck.mockResolvedValueOnce({ status: 'throttled', version: undefined });
    await act(async () => {
      await result.current.check();
    });
    expect(result.current.status).toBe('throttled');

    requestUpdateCheck.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await result.current.check();
    });
    expect(result.current.status).toBe('error');
  });
});

describe('UpdateAction', () => {
  const makeUpdate = (status: 'ready' | 'checking' | 'idle') => ({
    status,
    version: status === 'ready' ? '2.0.0' : null,
    checkedAt: null,
    check: vi.fn(async () => {}),
    restart: vi.fn(),
  });

  it('disables the button while checking and calls check when idle', async () => {
    const checking = makeUpdate('checking');
    render(<UpdateAction update={checking} />);
    expect(screen.getByRole('button', { name: 'options.about.update.checking' }).hasAttribute('disabled')).toBe(true);
    cleanup();

    const idle = makeUpdate('idle');
    render(<UpdateAction update={idle} />);
    await act(async () => {
      screen.getByRole('button', { name: 'options.about.update.check' }).click();
    });
    expect(idle.check).toHaveBeenCalledOnce();
  });

  it('asks before restarting and only reloads after confirmation', async () => {
    const ready = makeUpdate('ready');
    render(<UpdateAction update={ready} />);

    const trigger = screen.getByRole('button', { name: 'options.about.update.restart' });
    await act(async () => {
      trigger.click();
    });
    let dialog = screen.getByRole('dialog');
    await act(async () => {
      within(dialog).getByRole('button', { name: 'common.cancel' }).click();
    });
    expect(ready.restart).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await act(async () => {
      trigger.click();
    });
    dialog = screen.getByRole('dialog');
    await act(async () => {
      within(dialog).getByRole('button', { name: 'options.about.update.restart' }).click();
    });
    expect(ready.restart).toHaveBeenCalledOnce();
  });
});
