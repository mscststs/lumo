import { describe, expect, it } from 'vitest';
import type { UserConfig } from 'vite';
import { utf8CharsetPlugin } from '@/lib/build/utf8-charset-plugin';

/** Runs the plugin's `config` hook as Vite would for one entrypoint build. */
function resolvedConfig(lib?: unknown): Partial<UserConfig> | undefined {
  const hook = utf8CharsetPlugin().config;
  if (typeof hook !== 'function') throw new Error('expected a config hook');
  return (hook as (config: UserConfig, env: unknown) => Partial<UserConfig> | undefined)(
    { build: lib ? { lib: lib as never } : {} } as UserConfig,
    { command: 'build', mode: 'production' },
  );
}

/** `esbuild` can be `false`; read the charset only when it is a config object. */
function charset(config: Partial<UserConfig> | undefined): unknown {
  const esbuild = config?.esbuild;
  return esbuild && typeof esbuild === 'object' ? esbuild.charset : undefined;
}

describe('utf8 charset plugin', () => {
  it('keeps extension pages and the service worker on UTF-8', () => {
    // The HTML entrypoint build has no `build.lib`.
    expect(charset(resolvedConfig())).toBe('utf8');
    expect(
      charset(
        resolvedConfig({ entry: 'virtual:wxt-background-entrypoint?/entrypoints/background.ts' }),
      ),
    ).toBe('utf8');
  });

  it('leaves classic scripts on the ASCII default', () => {
    // WXT pins ASCII because a content script is injected into pages whose own
    // encoding is unknown; overriding that is the one thing this plugin must not
    // do.
    expect(
      resolvedConfig({
        entry: 'virtual:wxt-content-script-isolated-world-entrypoint?/entrypoints/content.ts',
      }),
    ).toBeUndefined();
    expect(
      resolvedConfig({
        entry: 'virtual:wxt-unlisted-script-entrypoint?/entrypoints/content-webmcp-main.ts',
      }),
    ).toBeUndefined();
  });
});
