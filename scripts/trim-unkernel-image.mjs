#!/usr/bin/env node
/**
 * Trim the pinned Debian image for the Linux shell.
 *
 * The upstream image is a general-purpose Debian root: it carries apt's package
 * cache and lists (about 64 MB of already-compressed .debs), editors, fonts,
 * documentation, sudo, perl, dbus and TLS/network libraries that the guest can
 * never use (it has no network device). Removing them makes the image smaller
 * and removes code the model should not reach.
 *
 * The removal set is computed from the image's own dpkg status so the trim stays
 * consistent when the upstream image moves: a package is removed only when every
 * installed package that depends on it is removed as well. Files shared with a
 * kept package are never deleted.
 *
 * The image is repacked with zstd (the upstream uses it too) and the `kwroot`
 * label the unkernel base needs. No root is required: extraction runs as the
 * current user and `--all-root` restores root ownership at pack time.
 *
 * Usage:
 *   node scripts/trim-unkernel-image.mjs --input <debian.erofs> --output <debian.erofs>
 *
 * Requires `fsck.erofs` and `mkfs.erofs` (Debian/Ubuntu: `erofs-utils`).
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = process.argv.slice(2);

/** Packages removed by name. Everything they alone need is pruned below. */
const REMOVE_ROOTS = `
apt libapt-pkg7.0 libapt-private0 wget curl libcurl4t64 sudo perl-base openssl sqv
vim-tiny vim-common tmux fonts-dejavu-core fonts-dejavu-mono fontconfig fontconfig-config
libfontconfig1 libfreetype6 libpng16-16t64 zstd libjemalloc2 dbus dbus-bin dbus-daemon
ca-certificates openssl-provider-legacy libapparmor1 libexpat1 libp11-kit0 libgnutls30t64
libtasn1-6 libhogweed6t64 libnettle8t64 libidn2-0 libnghttp2-14 libnghttp3-9 libngtcp2-16
libpsl5t64 libssh2-1t64 librtmp1 libsasl2-2 libldap2 liblber2 libcom-err2 libkeyutils1
libkrb5-3 libk5crypto3 libkrb5support0 libgssapi-krb5-2 libstdc++6 libbrotli1 libunistring5
libffi8 libssl3t64 libgmp10 libsqlite3-0 libdb5.3t64 libaudit1 libcap-ng0
`.trim().split(/\s+/);

/** Dependency families that may be pruned once nothing kept needs them. */
const PRUNE_PREFIXES = [
  'libssl',
  'libcrypto',
  'libgnutls',
  'libp11',
  'libtasn1',
  'libhogweed',
  'libnettle',
  'libidn2',
  'libnghttp',
  'libpsl',
  'libssh2',
  'librtmp',
  'libsasl2',
  'libldap',
  'liblber',
  'libcom-err',
  'libkeyutils',
  'libkrb5',
  'libk5crypto',
  'libgssapi',
  'libstdc++',
  'libbrotli',
  'libunistring',
  'libffi',
  'libexpat',
  'libapparmor',
  'libjemalloc',
  'libperl',
  'libfontconfig',
  'libfreetype',
  'libpng',
];

/** Runtime data that is never read by the guest. */
const REMOVE_DIRS = [
  'var/cache/apt',
  'var/lib/apt/lists',
  'var/cache/debconf',
  'usr/share/doc',
  'usr/share/man',
  'usr/share/info',
  'usr/share/fonts',
  'usr/share/vim',
  'usr/share/bash-completion',
  'usr/share/icons',
  'usr/share/ca-certificates',
  'usr/share/keyrings',
  'etc/apt',
];

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: options.quiet ? 'pipe' : 'inherit', encoding: 'utf8' });
  if (result.error) {
    throw new Error(
      `${command} is required; install erofs-utils (Debian/Ubuntu: sudo apt-get install erofs-utils). ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}) ${result.stderr ?? ''}`);
  }
  return result;
}

function parseStatus(text) {
  const packages = new Map();
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    const fields = new Map();
    for (const line of block.split('\n')) {
      const match = /^([A-Za-z-]+): (.*)$/.exec(line);
      if (match) fields.set(match[1], match[2]);
    }
    if (fields.get('Status') !== 'install ok installed') continue;
    const name = fields.get('Package');
    if (!name) continue;
    const deps = [];
    for (const key of ['Pre-Depends', 'Depends']) {
      for (const raw of (fields.get(key) ?? '').split(',')) {
        const dep = raw.trim().split(/[ (\[<:]/, 1)[0];
        if (dep) deps.push(dep);
      }
    }
    packages.set(name, {
      deps,
      sizeKiB: Number(fields.get('Installed-Size') ?? 0) || 0,
    });
  }
  return packages;
}

function computeRemoved(packages) {
  const removed = new Set();
  const removable = (name) =>
    [...packages].every(([other, meta]) => !meta.deps.includes(name) || removed.has(other));
  for (const name of REMOVE_ROOTS) {
    if (packages.has(name) && removable(name)) removed.add(name);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of packages.keys()) {
      if (removed.has(name)) continue;
      if (!REMOVE_ROOTS.includes(name) && !PRUNE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
        continue;
      }
      if (removable(name)) {
        removed.add(name);
        changed = true;
      }
    }
  }
  for (const name of removed) {
    const users = [...packages].filter(([other, meta]) => meta.deps.includes(name) && !removed.has(other));
    if (users.length > 0) {
      throw new Error(`refusing to remove ${name}: still needed by ${users.map(([p]) => p).join(', ')}`);
    }
  }
  return removed;
}

function listPath(root, pkg) {
  const path = join(root, 'var/lib/dpkg/info', `${pkg}.list`);
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
}

function deleteTree(root, relative) {
  const path = join(root, relative);
  if (!existsSync(path)) return;
  rmSync(path, { recursive: true, force: true });
}

/**
 * Trim `input` into `output`; returns the packages removed and the byte sizes.
 * Safe to call from the vendor script.
 */
export function trimImage({ input, output, log = console.log }) {
  if (!existsSync(input)) throw new Error(`input image not found: ${input}`);
  for (const tool of ['fsck.erofs', 'mkfs.erofs']) {
    const probe = spawnSync(tool, ['--version'], { stdio: 'pipe' });
    if (probe.error) {
      throw new Error(
        `${tool} is required; install erofs-utils (Debian/Ubuntu: sudo apt-get install erofs-utils)`,
      );
    }
  }

  const scratch = join(dirname(output), `.trim-${process.pid}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(dirname(scratch), { recursive: true });
  try {
    // fsck.erofs creates the target itself; a pre-existing directory is an error.
    log(`trim: extracting ${input}`);
    run('fsck.erofs', [`--extract=${scratch}`, '--force', '--path=/', input], { quiet: true });

    const statusPath = join(scratch, 'var/lib/dpkg/status');
    const statusText = readFileSync(statusPath, 'utf8');
    const packages = parseStatus(statusText);
    const removed = computeRemoved(packages);

    const keptPaths = new Set();
    for (const pkg of packages.keys()) {
      if (removed.has(pkg)) continue;
      for (const path of listPath(scratch, pkg)) keptPaths.add(path);
    }

    let deleted = 0;
    for (const pkg of removed) {
      for (const path of listPath(scratch, pkg)) {
        if (keptPaths.has(path)) continue;
        const full = join(scratch, path.replace(/^\/+/, ''));
        try {
          const stat = lstatSync(full);
          if (stat.isDirectory()) {
            if (readdirSync(full).length === 0) rmdirSync(full);
          } else {
            unlinkSync(full);
            deleted += 1;
          }
        } catch {
          // Already absent, or a directory shared by another package.
        }
      }
      for (const suffix of [
        '.list',
        '.md5sums',
        '.postinst',
        '.prerm',
        '.preinst',
        '.postrm',
        '.conffiles',
        '.triggers',
        '.shlibs',
        '.symbols',
      ]) {
        const info = join(scratch, 'var/lib/dpkg/info', `${pkg}${suffix}`);
        if (existsSync(info)) unlinkSync(info);
      }
    }

    for (const relative of REMOVE_DIRS) deleteTree(scratch, relative);

    // Drop the removed packages from the dpkg status so `dpkg -l` tells the truth
    // (and a later trim does not think they still exist).
    const keptBlocks = statusText.split('\n\n').filter((block) => {
      const match = /^Package: (.+)$/m.exec(block);
      return !match || !removed.has(match[1]);
    });
    writeFileSync(statusPath, `${keptBlocks.join('\n\n').trimEnd()}\n`);

    const installedMiB = Math.round(
      [...removed].reduce((sum, pkg) => sum + packages.get(pkg).sizeKiB, 0) / 1024,
    );
    log(
      `trim: removed ${removed.size} packages / ${deleted} files (${installedMiB} MiB installed)`,
    );

    rmSync(output, { force: true });
    log('trim: repacking with zstd');
    run('mkfs.erofs', ['-zzstd,9', '-L', 'kwroot', '--all-root', '-T', '0', output, scratch], {
      quiet: true,
    });

    const report = {
      removedPackages: [...removed].sort(),
      removedInstalledMiB: installedMiB,
      inputBytes: statSync(input).size,
      outputBytes: statSync(output).size,
    };
    log(
      `trim: ${input} (${Math.round(report.inputBytes / 1048576)} MiB) -> ${output} (${Math.round(
        report.outputBytes / 1048576,
      )} MiB)`,
    );
    return report;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const args = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--input') args.set('input', argv[++i]);
    else if (argv[i] === '--output') args.set('output', argv[++i]);
  }
  return args;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.get('input') || !args.get('output')) {
    console.error('usage: node scripts/trim-unkernel-image.mjs --input <image> --output <image>');
    process.exit(2);
  }
  try {
    const report = trimImage({ input: args.get('input'), output: args.get('output') });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(`trim failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
