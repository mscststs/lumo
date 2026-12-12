/**
 * The copy a service worker renders.
 *
 * A worker cannot fetch a language bundle (Chrome rejects `import()` there) and
 * cannot switch an i18next instance, so its copy arrives as one generated table
 * and is looked up against the stored preference. Getting that lookup wrong is
 * silent — every locale falls back to English, with one console line — which is
 * exactly how the right-click menu stayed English while every panel was
 * translated.
 *
 * The oracle for "what zh-CN says" is the locale bundle itself, not the module
 * under test: what is pinned is the language → copy lookup and the degradation of
 * copy that is missing a key.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import en from '@/i18n/locales/en.json';
import de from '@/i18n/locales/de.json';
import zhCN from '@/i18n/locales/zh-CN.json';
import zhTW from '@/i18n/locales/zh-TW.json';
import { LOCALE_TAGS } from '@/i18n/locales';
import { workerCopyPlugin } from '@/lib/build/worker-copy-plugin';
import {
  formatCopy,
  loadWorkerCopy,
  menuLabel,
  type MenuLabels,
} from '@/lib/platform/worker-copy';
import { installChrome } from './helpers/mocks';

afterEach(() => vi.unstubAllGlobals());

describe('worker copy', () => {
  it('resolves the copy in the language the user picked', async () => {
    const stored = installChrome({ stored: { uiSettings: { language: 'zh-CN' } } });

    const { copy, tag } = await loadWorkerCopy();

    expect(tag).toBe('zh-CN');
    expect(menuLabel(copy.menu, 'summarizePage')).toBe(zhCN.menu.summarizePage);
    expect(copy.notification.title).toBe(zhCN.notification.turnComplete.title);
    // A regional tag must reach its own bundle rather than the fallback.
    stored.seed({ uiSettings: { language: 'zh-TW' } });
    expect(menuLabel((await loadWorkerCopy()).copy.menu, 'summarizePage')).toBe(
      zhTW.menu.summarizePage,
    );
    expect(zhCN.menu.summarizePage).not.toBe(en.menu.summarizePage);
  });

  it('borrows the English copy for a label a table is missing', () => {
    // A bundle edited after the fact must cost one label, not the menu item: the
    // fallback is what stops an action from silently leaving the submenu.
    expect(menuLabel({ root: 'Lumo' } as MenuLabels, 'ask')).toBe(en.menu.ask);
  });

  it('says out loud when the stored copy cannot be read', async () => {
    // Degrading to the browser language is fine; doing it silently is what let
    // the original bug live for weeks.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('navigator', { language: 'de-DE', languages: ['de-DE'] });
    // `extra.storage` replaces the whole area: the point is a read that fails.
    installChrome({
      extra: {
        storage: {
          local: {
            get: async () => {
              throw new Error('storage unavailable');
            },
          },
        },
      },
    });

    const { copy, tag } = await loadWorkerCopy();

    expect(tag).toBe('de');
    expect(menuLabel(copy.menu, 'ask')).toBe(de.menu.ask);
    expect(warn).toHaveBeenCalled();
  });

  it('fills the placeholders the bundles use', () => {
    expect(formatCopy('Reply ready: {{title}}', { title: 'Task' })).toBe('Reply ready: Task');
    // An absent value must not render as "undefined" inside the copy.
    expect(formatCopy('Reply ready: {{title}}', {})).toBe('Reply ready: {{title}}');
  });

  it('generates copy for every language the build ships', () => {
    // The table is generated, not hand-listed: a language the plugin skips is a
    // menu and a notification that silently fall back to English for that user.
    const load = workerCopyPlugin().load as unknown as (
      this: { addWatchFile: () => void },
      id: string,
    ) => string;
    const emitted = load.call({ addWatchFile: () => {} }, '\0virtual:lumo-worker-copy');
    const table = JSON.parse(
      emitted.replace(/^export const locales =\s*/, '').replace(/;?\s*$/, ''),
    ) as Record<string, { menu: Record<string, string>; notification: Record<string, string> }>;

    const missing = LOCALE_TAGS.filter((tag) => !table[tag]);
    expect(missing, 'languages without generated copy').toEqual([]);
    for (const tag of LOCALE_TAGS) {
      expect(table[tag]!.menu.ask, `${tag} menu label`).toBeTruthy();
      expect(table[tag]!.notification.title, `${tag} notification title`).toBeTruthy();
    }
  });
});
