/**
 * Downloading, verifying and unpacking the files the Linux shell is built from.
 *
 * Shared by `vendor-unkernel.mjs` (the SDK bundle) and `vendor/unkernel-image.mjs`
 * (the distro image) so both answer the same questions the same way: what counts
 * as the pinned bytes, how a failure is reported, and which `erofs-utils` call
 * reads or writes an image.
 *
 * Every function throws `AssetError`; the CLI entry point of each script turns
 * that into one `prefix: message` line and a non-zero exit. Nothing here writes
 * outside the destination it is given.
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export class AssetError extends Error {}

const EROFS_HINT =
  ' (install erofs-utils: `apt-get install erofs-utils` on Debian/Ubuntu, `apk add erofs-utils` on Alpine)';

function hasCommand(command) {
  return !spawnSync(command, ['--help'], { stdio: 'ignore' }).error;
}

/** SHA-256 of a file, streamed so a 40 MB image does not enter the JS heap. */
export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * True when `path` exists and holds exactly `expected` bytes.
 *
 * A missing file is a `false`, not an error: callers use this both to decide
 * whether a download is needed and to fail a `--check` run.
 */
export async function verifyFile(path, expected, label) {
  if (!existsSync(path)) return false;
  const actual = await sha256File(path);
  if (actual !== expected) {
    throw new AssetError(`${label} sha256 mismatch\n  expected ${expected}\n  actual   ${actual}`);
  }
  return true;
}

/**
 * Download `url` to `dest`, creating parent directories.
 *
 * `fetch` (undici) ignores the conventional proxy variables, curl does not, so a
 * proxied environment goes through curl. Both paths stream to disk: the image is
 * far too large to buffer.
 */
export async function fetchAsset(url, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  if (process.env.HTTPS_PROXY || process.env.https_proxy) {
    const result = spawnSync(
      'curl',
      ['-fL', '--retry', '2', '--max-time', '1800', '-o', dest, url],
      { stdio: 'inherit' },
    );
    if (result.status !== 0) throw new AssetError(`download failed: ${url}`);
    return;
  }
  let response;
  try {
    response = await fetch(url, { redirect: 'follow' });
  } catch (error) {
    throw new AssetError(`download failed: ${url} — ${error.message}`);
  }
  if (!response.ok) throw new AssetError(`download failed: ${url} (HTTP ${response.status})`);
  await writeFile(dest, new Uint8Array(await response.arrayBuffer()));
}

/** Run a command synchronously and turn a non-zero exit into an `AssetError`. */
export function run(command, args, { quiet = false } = {}) {
  const result = spawnSync(command, args, {
    stdio: quiet ? 'pipe' : 'inherit',
    encoding: 'utf8',
  });
  if (result.error) {
    const hint = command.includes('erofs') ? EROFS_HINT : '';
    throw new AssetError(`${command} could not run: ${result.error.message}${hint}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr ?? '').trim().split('\n').slice(-1)[0];
    throw new AssetError(`${command} failed (exit ${result.status})${detail ? `: ${detail}` : ''}`);
  }
  return result.stdout ?? '';
}

export function extractTarGz(file, dest) {
  // A reused work directory must not keep files from the previous apk-tools or
  // keys package: the extract is an unpack of one archive, not a merge.
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  // Alpine's apk packages carry `APK-TOOLS.checksum.*` pax headers that GNU tar
  // warns about one file at a time; the warning is noise, the extraction is not.
  const result = spawnSync('tar', ['-xzf', file, '-C', dest], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new AssetError(`could not extract ${file}: ${(result.stderr ?? '').trim()}`);
  }
}

/**
 * Unpack an erofs image into `dest`, which must not exist (`fsck.erofs` refuses a
 * non-empty target and creates the directory itself).
 */
export function extractErofs(file, dest) {
  if (!hasCommand('fsck.erofs')) {
    throw new AssetError(`fsck.erofs is required${EROFS_HINT}`);
  }
  rmSync(dest, { recursive: true, force: true });
  // `fsck.erofs` creates the target itself, which means its parent must exist.
  mkdirSync(dirname(dest), { recursive: true });
  // `--force` allows the erase-on-mount state the upstream images are built
  // with; without it fsck refuses to extract them.
  run('fsck.erofs', [`--extract=${dest}`, '--force', '--path=/', file], { quiet: true });
}

/**
 * Repack `source` as an erofs image labelled `kwroot`.
 *
 * `kwroot` is the label the unkernel base mounts as the root file system, and
 * `--all-root` restores root ownership after the cross-arch install ran as the
 * current user. `-zzstd,9` matches upstream (and the previous Debian trim).
 */
export function packErofs(source, output) {
  if (!hasCommand('mkfs.erofs')) {
    throw new AssetError(`mkfs.erofs is required${EROFS_HINT}`);
  }
  rmSync(output, { force: true });
  run('mkfs.erofs', ['-zzstd,9', '-L', 'kwroot', '--all-root', '-T', '0', output, source], {
    quiet: true,
  });
}
