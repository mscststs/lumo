#!/usr/bin/env node
/**
 * Vendor the unkernel browser bundle and its Debian image into `public/unkernel`.
 *
 * Nothing here is committed: the wasm (12.8 MB), the distro image (78 MB) and the
 * static `jq` (1.7 MB) are release assets, so the build fetches them once, checks
 * the pinned SHA-256, and copies them into the extension package.
 *
 * The only transform is a rename: the SDK's `_chunks/` directory is reserved by
 * Chrome in an unpacked extension ("Filenames starting with \"_\" are reserved"),
 * so it becomes `chunks/` and `web.mjs`'s one import is rewritten.
 *
 * Usage:
 *   node scripts/vendor-unkernel.mjs            # fetch/copy what is missing
 *   node scripts/vendor-unkernel.mjs --check    # verify only (CI/build guard)
 *   node scripts/vendor-unkernel.mjs --force    # re-copy/re-fetch everything
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pins = JSON.parse(readFileSync(join(root, 'scripts/vendor/unkernel.pins.json'), 'utf8'));
const outDir = join(root, 'public/unkernel');
const cacheDir = join(root, 'node_modules/.cache/unkernel');
const sdkDir = join(root, 'node_modules/unkernel/dist');
const args = new Set(process.argv.slice(2));
const checkOnly = args.has('--check');
const force = args.has('--force');
const trim = args.has('--trim');

function fail(message) {
  console.error(`vendor-unkernel: ${message}`);
  process.exit(1);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function verify(path, expected, label) {
  if (!existsSync(path)) return false;
  const actual = sha256(path);
  if (actual !== expected) fail(`${label} sha256 mismatch\n  expected ${expected}\n  actual   ${actual}`);
  return true;
}

function copy(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

function fetchTo(url, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  if (process.env.HTTPS_PROXY || process.env.https_proxy) {
    // `fetch` (undici) ignores the conventional proxy variables; curl does not.
    const result = spawnSync('curl', ['-fL', '--retry', '2', '--max-time', '1800', '-o', dest, url], {
      stdio: 'inherit',
    });
    if (result.status !== 0) fail(`download failed: ${url}`);
    return;
  }
  return fetch(url, { redirect: 'follow' })
    .then(async (response) => {
      if (!response.ok) fail(`download failed: ${url} (HTTP ${response.status})`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      writeFileSync(dest, bytes);
    })
    .catch((error) => fail(`download failed: ${url} — ${error.message}`));
}

function sdkFile(name) {
  const path = join(sdkDir, name);
  if (!existsSync(path)) {
    fail(`missing ${path}. Run \`npm install\` first (unkernel is a devDependency).`);
  }
  return path;
}

async function main() {
  if (checkOnly) {
    // `web.mjs` is rewritten (the `_chunks` rename), so its output hash differs
    // from the pinned source; the binary assets are the ones worth hashing.
    const versionFile = join(outDir, 'version.json');
    const version = existsSync(versionFile) ? JSON.parse(readFileSync(versionFile, 'utf8')) : null;
    if (version?.trimmed) {
      // A trimmed image is built from the pinned upstream, not downloaded, so
      // its bytes are not pinned; the upstream cache and this build's report are.
      if (!existsSync(join(outDir, 'distro', pins.image))) {
        fail(`missing public/unkernel/distro/${pins.image}`);
      }
      if (version.version !== pins.version) fail('version.json does not match the pins');
    } else if (!verify(join(outDir, 'distro', pins.image), pins.files[pins.image], pins.image)) {
      fail(`missing public/unkernel/distro/${pins.image}`);
    }
    for (const [rel, hash] of [
      ['unkernel.wasm', pins.files['unkernel.wasm']],
      ['tools/jq', pins.files['jq-linux-arm64']],
      ['tools/rg', pins.rg.binarySha256],
    ]) {
      if (!verify(join(outDir, rel), hash, rel)) fail(`missing public/unkernel/${rel}`);
    }
    for (const rel of ['web.mjs', 'chunks/core.mjs']) {
      if (!existsSync(join(outDir, rel))) fail(`missing public/unkernel/${rel}`);
    }
    const web = readFileSync(join(outDir, 'web.mjs'), 'utf8');
    if (web.includes('./_chunks/') || !web.includes('./chunks/')) {
      fail('public/unkernel/web.mjs was not rewritten for the chunks/ rename');
    }
    console.log(`vendor-unkernel: ok (${pins.version})`);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  mkdirSync(join(outDir, 'chunks'), { recursive: true });
  mkdirSync(join(outDir, 'distro'), { recursive: true });
  mkdirSync(join(outDir, 'tools'), { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  const existingVersionPath = join(outDir, 'version.json');
  const existingVersion = existsSync(existingVersionPath)
    ? JSON.parse(readFileSync(existingVersionPath, 'utf8'))
    : null;
  const alreadyTrimmed =
    trim &&
    !force &&
    existingVersion?.trimmed === true &&
    existingVersion.version === pins.version &&
    existsSync(join(outDir, 'distro', pins.image));

  // 1. The SDK's browser bundle. `web.mjs` is imported by URL at runtime.
  const web = sdkFile('web.mjs');
  if (force || !verify(web, pins.files['web.mjs'], 'web.mjs')) {
    fail('node_modules/unkernel does not match the pinned version; run `npm install`');
  }
  const rewritten = readFileSync(web, 'utf8').replaceAll('./_chunks/', './chunks/');
  if (rewritten === readFileSync(web, 'utf8')) {
    fail('web.mjs no longer imports ./_chunks/; update this vendor script');
  }
  writeFileSync(join(outDir, 'web.mjs'), rewritten);
  copy(sdkFile('unkernel.wasm'), join(outDir, 'unkernel.wasm'));
  copy(sdkFile('virgl.mjs'), join(outDir, 'virgl.mjs'));
  copy(sdkFile('virgl.wasm'), join(outDir, 'virgl.wasm'));
  copy(sdkFile('kwvk-naga.wasm'), join(outDir, 'kwvk-naga.wasm'));
  for (const file of readdirSync(join(sdkDir, '_chunks'))) {
    copy(join(sdkDir, '_chunks', file), join(outDir, 'chunks', file));
  }
  // The kernel is GPL-2.0 and the SDK is MIT; the notices travel with the binary.
  for (const file of ['LICENSE', 'LICENSE-MIT', 'THIRD-PARTY.md']) {
    const from = join(root, 'node_modules/unkernel', file);
    if (existsSync(from)) copy(from, join(outDir, file));
  }

  // 2. The distro image. Cached by hash; a release asset, never committed.
  // When a trimmed image from the same pins is already present (the CI cache),
  // do not re-download 78 MB and re-trim just to get the same result.
  if (!alreadyTrimmed) {
    const imageHash = pins.files[pins.image];
    const cached = join(cacheDir, pins.image);
    if (force || !verify(cached, imageHash, pins.image)) {
      if (existsSync(cached)) rmSync(cached);
      console.log(`downloading ${pins.image} (${pins.urls[pins.image]})`);
      await fetchTo(pins.urls[pins.image], cached);
      if (!verify(cached, imageHash, pins.image)) fail(`${pins.image} checksum`);
    }
    copy(cached, join(outDir, 'distro', pins.image));
  } else {
    console.log('vendor-unkernel: reused the trimmed image already in public/unkernel');
  }

  // 3. jq for the guest. Static aarch64, so it runs on Debian unchanged.
  const jqHash = pins.files['jq-linux-arm64'];
  const jqCache = join(cacheDir, 'jq-linux-arm64');
  if (force || !verify(jqCache, jqHash, 'jq-linux-arm64')) {
    if (existsSync(jqCache)) rmSync(jqCache);
    console.log(`downloading jq (${pins.urls['jq-linux-arm64']})`);
    await fetchTo(pins.urls['jq-linux-arm64'], jqCache);
    if (!verify(jqCache, jqHash, 'jq-linux-arm64')) fail('jq checksum');
  }
  copy(jqCache, join(outDir, 'tools/jq'));

  // 4. ripgrep for the guest (just-bash ships `rg`; Debian does not).
  const rgHash = pins.rg.tarballSha256;
  const rgCache = join(cacheDir, 'rg.tar.gz');
  if (force || !verify(rgCache, rgHash, 'rg.tar.gz')) {
    if (existsSync(rgCache)) rmSync(rgCache);
    console.log(`downloading ripgrep (${pins.rg.url})`);
    await fetchTo(pins.rg.url, rgCache);
    if (!verify(rgCache, rgHash, 'rg.tar.gz')) fail('ripgrep checksum');
  }
  const rgExtract = join(cacheDir, 'rg-extract');
  rmSync(rgExtract, { recursive: true, force: true });
  mkdirSync(rgExtract, { recursive: true });
  const untar = spawnSync('tar', ['-xzf', rgCache, '-C', rgExtract], { stdio: 'inherit' });
  if (untar.status !== 0) fail('could not extract ripgrep');
  const rgDir = readdirSync(rgExtract).find((name) => name.startsWith('ripgrep-'));
  if (!rgDir) fail('ripgrep archive has no top-level directory');
  const rgBinary = join(rgExtract, rgDir, 'rg');
  if (!verify(rgBinary, pins.rg.binarySha256, 'rg')) fail('ripgrep binary checksum');
  copy(rgBinary, join(outDir, 'tools/rg'));
  chmodSync(join(outDir, 'tools/rg'), 0o755);

  let trimmed = null;
  if (trim && !alreadyTrimmed) {
    const { trimImage } = await import('./trim-unkernel-image.mjs');
    trimmed = trimImage({
      input: join(outDir, 'distro', pins.image),
      output: join(outDir, 'distro', pins.image),
    });
  } else if (alreadyTrimmed) {
    trimmed = {
      removedPackages: existingVersion.removedPackages,
      removedInstalledMiB: existingVersion.removedInstalledMiB,
      inputBytes: existingVersion.inputBytes,
      outputBytes: existingVersion.outputBytes,
    };
  }

  writeFileSync(
    join(outDir, 'version.json'),
    `${JSON.stringify(
      {
        version: pins.version,
        image: pins.image,
        jq: '1.7.1',
        rg: pins.rg.version,
        ...(trimmed ? { trimmed: true, ...trimmed } : {}),
      },
      null,
      2,
    )}\n`,
  );
  console.log(
    `vendor-unkernel: wrote public/unkernel (${pins.version}, ${pins.image}${trimmed ? ', trimmed' : ''})`,
  );
}

main().catch((error) => fail(error.stack ?? String(error)));
