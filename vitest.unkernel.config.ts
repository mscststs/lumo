import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config';

/**
 * Config for the Linux backend's integration suite (`npm run test:unkernel`).
 *
 * The kernel needs WebAssembly JSPI, and Node exposes it only behind
 * `--experimental-wasm-jspi`. Vitest runs tests in forked children, which do not
 * inherit the parent's CLI flags, so without this the suite silently skipped
 * itself on every CI run — the assets were there, the distro booted nowhere.
 */
export default mergeConfig(
  base,
  defineConfig({
    test: {
      // Vitest 4 flattened the old `poolOptions.forks` into top-level options.
      pool: 'forks',
      execArgv: ['--experimental-wasm-jspi'],
    },
  }),
);
