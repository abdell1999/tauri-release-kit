import { createHash } from 'node:crypto'
import type { LinuxBuild } from './config.js'

const SIGNING_NAMES = ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD']

/** Image name for a Linux build recipe; changes only with what is baked into the image. */
export function imageTag(l: LinuxBuild): string {
  // Up to 0.1.2 a pinned npm was ignored: another tag, so those images are not reused.
  const packageManager = l.packageManager.startsWith('npm@') ? `${l.packageManager} (installed)` : l.packageManager
  const hash = createHash('sha256')
    .update([l.node, l.rust, packageManager, l.aptPackages.join(' ')].join('|'))
    .digest('hex')
    .slice(0, 12)
  return `tauri-release-kit-linux:${hash}`
}

/** Named volumes that keep the Rust target, the cargo registry and the pnpm store between builds. */
export function volumeNames(appSlug: string): { target: string; cargo: string; store: string } {
  return { target: `trk-${appSlug}-target`, cargo: `trk-${appSlug}-cargo`, store: `trk-${appSlug}-store` }
}

export const LINUX_PACKAGES = ['.AppImage', '.deb', '.rpm']

/**
 * The bash script that runs inside the container (written to /work/build.sh, LF endings).
 * `packages` are the package kinds to copy out; unmatched globs are skipped (the host
 * checks that every required package and its .sig arrived).
 */
export function containerScript(l: LinuxBuild, version: string, packages: string[] = LINUX_PACKAGES): string {
  if (!/^[0-9A-Za-z.+-]+$/.test(version)) throw new Error(`The version "${version}" cannot be used in the Linux build script.`)
  // Install scripts of dependencies run without the signing key; only the build command gets it.
  const noKey = `env ${SIGNING_NAMES.map(n => `-u ${n}`).join(' ')}`
  const install = l.packageManager.startsWith('pnpm')
    ? `pnpm config set store-dir /pnpm-store\n${noKey} pnpm install --frozen-lockfile`
    : `${noKey} npm ci`
  const globs: Record<string, string> = {
    '.AppImage': `$b/appimage/*_${version}_*.AppImage`,
    '.deb': `$b/deb/*_${version}_*.deb`,
    '.rpm': `$b/rpm/*-${version}-*.rpm`,
  }
  const pkgs = packages.map(p => globs[p]).filter((g): g is string => g !== undefined)
  const files = [...pkgs, ...pkgs.map(p => `${p}.sig`)].join(' ')
  return [
    'set -e',
    'mkdir -p /src /work/out',
    'tar -xf /work/src.tar -C /src',
    '# The archive is the whole repo: install and command run at the repo root (subfolder apps need a workspace-style command).',
    'cd /src',
    install,
    l.command,
    'b=$CARGO_TARGET_DIR/release/bundle',
    'shopt -s nullglob',
    `for f in ${files}; do cp "$f" /work/out/; done`,
    '',
  ].join('\n')
}

/**
 * Arguments for `docker run`. Every variable travels as `-e NAME` with no value: the value
 * comes from the environment of the docker process, so no secret appears in the arguments.
 */
export function dockerRunArgs(o: { work: string; image: string; appSlug: string; version: string; envNames: string[] }): string[] {
  const v = volumeNames(o.appSlug)
  const names = [...new Set([...SIGNING_NAMES, ...o.envNames])]
  return [
    'run', '--rm',
    '-v', `${o.work}:/work`,
    '-v', `${v.target}:/target`,
    '-v', `${v.cargo}:/usr/local/cargo/registry`,
    '-v', `${v.store}:/pnpm-store`,
    '-e', 'CARGO_TARGET_DIR=/target',
    '-e', 'APPIMAGE_EXTRACT_AND_RUN=1',
    '-e', `APP_VERSION=${o.version}`,
    ...names.flatMap(name => ['-e', name]),
    o.image, 'bash', '/work/build.sh',
  ]
}
