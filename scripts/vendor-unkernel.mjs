#!/usr/bin/env node
/**
 * Vendor the unkernel browser bundle and the distro image into `public/unkernel`.
 *
 * Nothing here is committed. The wasm (12.8 MB) and the base distro image
 * (3.9 MB) are release assets: the build fetches them once, checks their pinned
 * SHA-256, and assembles the folder. The image the extension actually ships is
 * *built*, not downloaded — Alpine plus the packages a bash userland needs — by
 * `vendor/unkernel-image.mjs`; see that file for why Debian was dropped.
 *
 * What lands in `public/unkernel`:
 * - `unkernel.wasm`, `web.mjs`, `chunks/`, `virgl*`, `kwvk-naga.wasm` — the
 *   kernel and its SDK, copied verbatim. `_chunks/` is renamed because Chrome
 *   reserves leading-underscore paths in an unpacked extension, and `web.mjs`'s
 *   one import is rewritten to match.
 * - `distro/alpine.erofs` — the built image (≈ 9 MB, was 43 MB of trimmed
 *   Debian). `tools/jq` and `tools/rg` used to live here as static glibc
 *   binaries; Alpine ships both as musl packages inside the image, which is also
 *   why they are no longer mounted at `/opt/tools`.
 * - `version.json` — the pinned SDK version plus the resolved Alpine release and
 *   package versions, so an image can be identified after the fact. Alpine's
 *   repositories move inside a release, so the *output* is not byte-pinned; the
 *   pinned inputs and this record are what make a build auditable.
 * - The license notices, because the kernel is GPL-2.0 and the Alpine packages
 *   carry their own licenses.
 *
 * Usage:
 *   node scripts/vendor-unkernel.mjs               # assemble what is missing
 *   node scripts/vendor-unkernel.mjs --check       # verify only (CI/build guard)
 *   node scripts/vendor-unkernel.mjs --force       # rebuild everything
 *   node scripts/vendor-unkernel.mjs --skip-image  # SDK assets only (fast)
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAlpineImage } from './vendor/unkernel-image.mjs';
import { AssetError, verifyFile } from './vendor/asset-io.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pins = JSON.parse(readFileSync(join(root, 'scripts/vendor/unkernel.pins.json'), 'utf8'));
const outDir = join(root, 'public/unkernel');

/** Assets under `chunks/` that only exist for type-checking or debugging. */
const NON_RUNTIME_ASSET = /\.(?:d\.mts|d\.ts|map)$/;
const cacheDir = join(root, 'node_modules/.cache/unkernel');
const sdkDir = join(root, 'node_modules/unkernel/dist');
const args = new Set(process.argv.slice(2));
const checkOnly = args.has('--check');
const force = args.has('--force');
const skipImage = args.has('--skip-image');

function fail(message) {
  console.error(`vendor-unkernel: ${message}`);
  process.exit(1);
}

function copy(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

function sdkFile(name) {
  const path = join(sdkDir, name);
  if (!existsSync(path)) {
    fail(`missing ${path}. Run \`npm install\` first (unkernel is a dependency).`);
  }
  return path;
}

function readVersion() {
  const path = join(outDir, 'version.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

/**
 * Fingerprint of what the image is made of.
 *
 * Comparing only the SDK version and the file name is not enough: editing
 * `pins.alpine` (a package, a removed path, a repository) has to rebuild the
 * image, or the extension keeps shipping the previous root file system while
 * `version.json` claims the new one.
 */
function imageSpec() {
  return createHash('sha256').update(JSON.stringify(pins.alpine)).digest('hex').slice(0, 16);
}

function imageUpToDate(version) {
  return (
    version?.version === pins.version &&
    version?.image === pins.image &&
    version?.distro?.spec === imageSpec() &&
    existsSync(join(outDir, 'distro', pins.image))
  );
}

/**
 * The SDK bundle: hash-checked against the pinned `node_modules/unkernel`, then
 * copied with the `chunks/` rename applied to `web.mjs`.
 */
async function vendorSdk() {
  const web = sdkFile('web.mjs');
  // A mismatch is a hard failure, not something `--force` may paper over: the
  // bundle and `unkernel.wasm` have to come from the version the pins name, or
  // the image and the kernel could be from different releases.
  await verifyFile(web, pins.files['web.mjs'], 'web.mjs').catch((error) => {
    fail(`${error.message}\nnode_modules/unkernel does not match the pinned version; run \`npm install\``);
  });
  const rewritten = readFileSync(web, 'utf8').replaceAll('./_chunks/', './chunks/');
  if (rewritten === readFileSync(web, 'utf8')) {
    fail('web.mjs no longer imports ./_chunks/; update this vendor script');
  }
  writeFileSync(join(outDir, 'web.mjs'), rewritten);
  copy(sdkFile('unkernel.wasm'), join(outDir, 'unkernel.wasm'));
  // Lazy GL/Vulkan backends. `ShellEngine` never boots with `gl` or `vk`; they
  // stay because the SDK resolves them by relative URL and a future feature (or
  // an SDK bump) may load them without warning.
  copy(sdkFile('virgl.mjs'), join(outDir, 'virgl.mjs'));
  copy(sdkFile('virgl.wasm'), join(outDir, 'virgl.wasm'));
  copy(sdkFile('kwvk-naga.wasm'), join(outDir, 'kwvk-naga.wasm'));
  // Types and source maps are not runtime assets: the SDK's `index.d.mts` is
  // 431 KB (127 KB gzipped) of TypeScript declarations that nothing loads, and
  // it used to be copied verbatim because the whole `_chunks/` directory was.
  for (const file of readdirSync(join(sdkDir, '_chunks'))) {
    if (NON_RUNTIME_ASSET.test(file)) continue;
    copy(join(sdkDir, '_chunks', file), join(outDir, 'chunks', file));
  }
  // Older vendor passes copied them; drop the leftovers so an install that has
  // been updated in place does not keep shipping them.
  for (const file of readdirSync(join(outDir, 'chunks'))) {
    if (NON_RUNTIME_ASSET.test(file)) unlinkSync(join(outDir, 'chunks', file));
  }
  // The kernel is GPL-2.0 and the SDK is MIT; the notices travel with the binary.
  for (const file of ['LICENSE', 'LICENSE-MIT', 'THIRD-PARTY.md']) {
    const from = join(root, 'node_modules/unkernel', file);
    if (existsSync(from)) copy(from, join(outDir, file));
  }
}

async function main() {
  if (checkOnly) {
    const version = readVersion();
    if (!version) fail('public/unkernel/version.json is missing; run `npm run vendor:unkernel`');
    if (version.version !== pins.version) fail('version.json does not match the pins');
    if (version.image !== pins.image) fail(`version.json does not describe ${pins.image}`);
    if (!existsSync(join(outDir, 'distro', pins.image))) {
      fail(`missing public/unkernel/distro/${pins.image}`);
    }
    if (!version.distro?.packages || Object.keys(version.distro.packages).length === 0) {
      fail('version.json records no installed packages');
    }
    if (version.distro.spec !== imageSpec()) {
      fail('version.json was written from a different pins.alpine; rerun `npm run vendor:unkernel`');
    }
    if (!(await verifyFile(join(outDir, 'unkernel.wasm'), pins.files['unkernel.wasm'], 'unkernel.wasm'))) {
      fail('missing public/unkernel/unkernel.wasm');
    }
    if (!existsSync(join(outDir, 'web.mjs'))) fail('missing public/unkernel/web.mjs');
    const web = readFileSync(join(outDir, 'web.mjs'), 'utf8');
    if (web.includes('./_chunks/') || !web.includes('./chunks/')) {
      fail('public/unkernel/web.mjs was not rewritten for the chunks/ rename');
    }
    for (const rel of ['chunks/core.mjs', 'virgl.wasm', 'kwvk-naga.wasm']) {
      if (!existsSync(join(outDir, rel))) fail(`missing public/unkernel/${rel}`);
    }
    // `tools/` is gone with the Debian image: jq and rg come from Alpine now.
    if (existsSync(join(outDir, 'tools'))) {
      fail('public/unkernel/tools is stale; delete it (the image provides jq and rg)');
    }
    console.log(`vendor-unkernel: ok (${pins.version}, ${version.distro.name} ${version.distro.release})`);
    return;
  }

  mkdirSync(join(outDir, 'chunks'), { recursive: true });
  mkdirSync(join(outDir, 'distro'), { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  await vendorSdk();

  const version = readVersion();
  let distro = version?.distro ?? null;
  if (skipImage) {
    if (!imageUpToDate(version)) {
      fail('--skip-image was passed but public/unkernel has no up-to-date image; run without it once');
    }
    console.log('vendor-unkernel: skipped the image');
  } else if (!force && imageUpToDate(version)) {
    console.log('vendor-unkernel: reused the image already in public/unkernel');
  } else {
    const built = await buildAlpineImage({
      pins,
      output: join(outDir, 'distro', pins.image),
      cacheDir: join(cacheDir, 'build-cache'),
    });
    distro = { ...built, spec: imageSpec() };
  }

  writeFileSync(
    join(outDir, 'version.json'),
    `${JSON.stringify({ version: pins.version, image: pins.image, distro }, null, 2)}\n`,
  );
  console.log(
    `vendor-unkernel: wrote public/unkernel (${pins.version}, ${pins.image}${
      distro ? `, ${Object.keys(distro.packages).length} packages, ${distro.outputBytes} bytes` : ''
    })`,
  );
}

main().catch((error) => {
  if (error instanceof AssetError) fail(error.message);
  fail(error instanceof Error ? error.stack ?? error.message : String(error));
});
