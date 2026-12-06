/**
 * Build the Linux shell's root file system from Alpine.
 *
 * The first version of this backend shipped Debian and then removed 63 MiB of
 * packages from it (`trim-unkernel-image.mjs`, now gone), because the upstream
 * Debian image is a general-purpose 74 MiB root: apt, editors, fonts, TLS
 * libraries, PAM. The result was 41 MiB of image for a shell whose model-facing
 * contract is just-bash's 81 commands — while unkernel's own default distro is
 * Alpine, whose image is 3.9 MiB.
 *
 * So the construction is inverted: start from upstream's `alpine.erofs` (which
 * already boots and carries the `kw-init` hooks, the `user` account and the
 * `kwroot`-compatible layout) and *add* the few packages a bash userland needs.
 * One rule follows from that inversion: the package list is the specification,
 * so every entry has to earn its bytes — see `pins.alpine.packages` and the notes
 * on each group in `UNKERNEL-COMMAND-POLICY.md`.
 *
 * Cross-arch install, not a VM:
 * - `apk.static` (x86-64) resolves aarch64 packages and unpacks them into
 *   `--root`, which needs neither qemu nor a Python apk reimplementation. Its
 *   signatures are checked against the pinned `alpine-keys` package, whose keys
 *   live in `usr/share/apk/keys` (apk v3 moved them there from `etc/apk/keys`),
 *   so `--allow-untrusted` is never passed.
 * - `--no-scripts` skips post-install scripts, which could not run on this host
 *   anyway (they are aarch64). The current list needs none: bash, coreutils,
 *   grep, sed, findutils, diffutils, gawk, jq and ripgrep all work from the
 *   unpacked files, which the integration test boots and exercises. A package
 *   that does need one (`ncurses-terminfo-base` runs `tic`) cannot be added
 *   without handling that explicitly.
 * - `--usermode` lets the whole build run without root; ownership is restored by
 *   `mkfs.erofs --all-root` at pack time.
 *
 * The output is not byte-reproducible: Alpine's repositories keep moving inside
 * a release, so the resolved package versions and the output hash are recorded in
 * `version.json` instead of being pinned. The pinned inputs (base image,
 * apk-tools, keys) are what make a build auditable; `vendor-unkernel.mjs` is the
 * only supported entry point, because writing straight into `public/unkernel`
 * would leave `version.json` describing a different image.
 */

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  AssetError,
  extractErofs,
  extractTarGz,
  fetchAsset,
  packErofs,
  run,
  sha256File,
  verifyFile,
} from './asset-io.mjs';

/** Cache file name for each pinned input key in `pins.files`. */
const CACHE_FILES = {
  'alpine.erofs': 'alpine.erofs',
  'apk-tools-static': 'apk-tools-static.apk',
  'alpine-keys': 'alpine-keys.apk',
};

/**
 * Fetch one pinned input into the cache, reusing it only when its bytes match.
 *
 * A cached file that fails the hash is deleted rather than trusted: the pin is
 * the contract, and a partial download from an interrupted run is exactly the
 * case this catches.
 */
async function fetchPinned(pins, key, cacheDir, log) {
  const dest = join(cacheDir, CACHE_FILES[key]);
  const expected = pins.files[key];
  if (!expected) throw new AssetError(`pins.files["${key}"] is missing`);
  if (await verifyFile(dest, expected, key)) return dest;
  const url = pins.urls[key];
  if (!url) throw new AssetError(`pins.urls["${key}"] is missing`);
  log(`downloading ${key}`);
  await fetchAsset(url, dest);
  if (!(await verifyFile(dest, expected, key))) throw new AssetError(`${key}: checksum mismatch`);
  return dest;
}

/**
 * `apk add` for the target architecture, into an unpacked root file system.
 *
 * The signature keys travel with the call: apk v3 reads them from
 * `usr/share/apk/keys` and picks the `<arch>/` subdirectory itself, which is why
 * they are extracted from a package instead of being hard-coded here.
 */
function installPackages({ rootfs, spec, apk, keys, log }) {
  const arch = spec.arch ?? 'aarch64';
  log(`installing ${spec.packages.length} packages for ${arch}`);
  run(apk, [
    '--usermode',
    '--root',
    rootfs,
    '--arch',
    arch,
    '--initdb',
    '--no-scripts',
    '--no-cache',
    '--keys-dir',
    join(keys, 'usr/share/apk/keys'),
    ...spec.repositories.flatMap((repository) => ['-X', repository]),
    'add',
    ...spec.packages,
  ]);
}

/** Remove the paths in `pins.alpine.remove` (builtins, docs, apk repositories). */
function trimRootfs({ rootfs, spec }) {
  for (const relative of spec.remove ?? []) {
    rmSync(join(rootfs, relative), { recursive: true, force: true });
  }
}

/** `P:`/`V:` pairs from the apk database, so `version.json` can list them. */
function installedPackages(rootfs) {
  const path = join(rootfs, 'lib/apk/db/installed');
  if (!existsSync(path)) return {};
  const packages = {};
  for (const block of readFileSync(path, 'utf8').split('\n\n')) {
    let name = null;
    let version = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('P:')) name = line.slice(2);
      else if (line.startsWith('V:')) version = line.slice(2);
    }
    if (name && version) packages[name] = version;
  }
  return packages;
}

/** Bytes of regular files under `dir`; symlinks are not followed or counted. */
function directoryBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += directoryBytes(path);
    else if (entry.isSymbolicLink()) continue;
    else total += statSync(path).size;
  }
  return total;
}

/** What `version.json` needs to describe a built image, plus a sanity check. */
async function describeImage({ rootfs, spec, output }) {
  const releaseFile = join(rootfs, 'etc/alpine-release');
  const release = existsSync(releaseFile) ? readFileSync(releaseFile, 'utf8').trim() : spec.release;
  const packages = installedPackages(rootfs);
  // A count check would pass on any 40 packages; what matters is that the ones
  // the shell's command surface relies on actually landed in the database.
  const missing = spec.packages.filter((name) => !(name in packages));
  if (missing.length > 0) {
    throw new AssetError(`the image is missing ${missing.join(', ')} (apk installed without it?)`);
  }
  return {
    name: spec.name,
    release,
    packages,
    installedBytes: directoryBytes(rootfs),
    outputBytes: statSync(output).size,
    sha256: await sha256File(output),
  };
}

/**
 * Build the image and return what `version.json` needs to describe it.
 *
 * `cacheDir` holds the pinned downloads and the unpacked tree. A repeat build
 * reuses the downloads (hash-checked) and re-unpacks over the previous tree, so
 * whatever the caller decides to do with `--force`, no state can leak from one
 * build into the next.
 */
export async function buildAlpineImage({ pins, output, cacheDir, log = console.log }) {
  const spec = pins.alpine;
  if (!spec) throw new AssetError('pins.alpine is missing');
  if (!Array.isArray(spec.packages) || spec.packages.length === 0) {
    throw new AssetError('pins.alpine.packages is empty');
  }

  const base = await fetchPinned(pins, 'alpine.erofs', cacheDir, log);
  const apkPackage = await fetchPinned(pins, 'apk-tools-static', cacheDir, log);
  const keysPackage = await fetchPinned(pins, 'alpine-keys', cacheDir, log);

  const work = join(cacheDir, 'build');
  const rootfs = join(work, 'root');
  log('unpacking the base image');
  extractErofs(base, rootfs);

  const tools = join(work, 'tools');
  extractTarGz(apkPackage, tools);
  const keys = join(work, 'keys');
  extractTarGz(keysPackage, keys);
  const apk = join(tools, 'sbin/apk.static');
  if (!existsSync(apk)) throw new AssetError(`${apkPackage} does not contain sbin/apk.static`);

  installPackages({ rootfs, spec, apk, keys, log });
  trimRootfs({ rootfs, spec });

  log('packing the image');
  packErofs(rootfs, output);
  return describeImage({ rootfs, spec, output });
}
