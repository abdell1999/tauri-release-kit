import { describe, expect, it } from 'vitest'
import type { LinuxBuild } from '../src/config.js'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { containerScript, dockerRunArgs, imageTag, volumeNames } from '../src/docker.js'

const LINUX: LinuxBuild = {
  command: 'pnpm tauri build',
  packageManager: 'pnpm@9.12.2',
  node: '22',
  rust: '1.98.1',
  aptPackages: ['libfoo-dev'],
  env: [],
}

describe('imageTag', () => {
  it('has 12 hex characters of the build inputs', () => {
    expect(imageTag(LINUX)).toMatch(/^tauri-release-kit-linux:[0-9a-f]{12}$/)
  })

  it('changes when node or rust changes, not otherwise', () => {
    const base = imageTag(LINUX)
    expect(imageTag({ ...LINUX, node: '20' })).not.toBe(base)
    expect(imageTag({ ...LINUX, rust: 'stable' })).not.toBe(base)
    expect(imageTag({ ...LINUX, packageManager: 'npm' })).not.toBe(base)
    expect(imageTag({ ...LINUX, aptPackages: [] })).not.toBe(base)
    expect(imageTag({ ...LINUX, command: 'other', env: ['X'] })).toBe(base)
  })

  it('leaves behind the images of 0.1.2 and earlier only for a pinned npm, which they ignored', () => {
    const old = (l: LinuxBuild) => `tauri-release-kit-linux:${createHash('sha256')
      .update([l.node, l.rust, l.packageManager, l.aptPackages.join(' ')].join('|')).digest('hex').slice(0, 12)}`
    const npm = { ...LINUX, packageManager: 'npm@12.2.3' }
    expect(imageTag(npm)).not.toBe(old(npm))
    expect(imageTag({ ...LINUX, packageManager: 'npm' })).toBe(old({ ...LINUX, packageManager: 'npm' }))
    expect(imageTag(LINUX)).toBe(old(LINUX))
  })
})

describe('linux.Dockerfile', () => {
  it('installs the npm version of packageManager', () => {
    const file = readFileSync(new URL('../templates/linux.Dockerfile', import.meta.url), 'utf8')
    expect(file).toMatch(/npm@\*\) npm install -g "\$PACKAGE_MANAGER"/)
  })
})

describe('volumeNames', () => {
  it('are per app', () => {
    expect(volumeNames('my-app')).toEqual({
      target: 'trk-my-app-target',
      cargo: 'trk-my-app-cargo',
      store: 'trk-my-app-store',
    })
  })
})

describe('containerScript', () => {
  it('installs dependencies without the signing key in the environment', () => {
    for (const pm of ['pnpm', 'npm']) {
      const s = containerScript({ ...LINUX, packageManager: pm }, '1.2.3')
      const line = s.split('\n').find(l => /pnpm install|npm ci/.test(l))!
      expect(line).toMatch(/^env -u TAURI_SIGNING_PRIVATE_KEY -u TAURI_SIGNING_PRIVATE_KEY_PASSWORD (pnpm install --frozen-lockfile|npm ci)$/)
    }
  })

  it('uses the pnpm store and a frozen lockfile for pnpm', () => {
    const s = containerScript(LINUX, '1.2.3')
    expect(s).toContain('set -e')
    expect(s).toContain('/pnpm-store')
    expect(s).toContain('pnpm install --frozen-lockfile')
    expect(s).toContain('pnpm tauri build')
    expect(s).not.toContain('npm ci')
  })

  it('uses npm ci for npm', () => {
    const s = containerScript({ ...LINUX, packageManager: 'npm', command: 'npm run tauri build' }, '1.2.3')
    expect(s).toContain('npm ci')
    expect(s).not.toContain('pnpm')
  })

  it('copies only files of the version', () => {
    const s = containerScript(LINUX, '1.2.3')
    expect(s).toContain('_1.2.3_')
    expect(s).toContain('-1.2.3-')
    expect(s).toContain('.AppImage.sig')
    expect(s).toContain('.deb.sig')
    expect(s).toContain('.rpm.sig')
    expect(s).toContain('/work/out')
  })

  it('copies only the required package kinds, tolerating missing matches', () => {
    const s = containerScript(LINUX, '1.2.3', ['.AppImage'])
    expect(s).toContain('shopt -s nullglob')
    expect(s).toContain('.AppImage')
    expect(s).not.toContain('.deb')
    expect(s).not.toContain('.rpm')
    expect(s).toContain('repo root')
  })

  it('refuses a version that is not shell safe', () => {
    expect(() => containerScript(LINUX, '1.0.0; rm -rf /')).toThrow(/version/)
  })
})

describe('dockerRunArgs', () => {
  const args = dockerRunArgs({
    work: '/tmp/work',
    image: 'img:1',
    appSlug: 'my-app',
    version: '1.2.3',
    envNames: ['VITE_KEY', 'TAURI_SIGNING_PRIVATE_KEY'],
  })

  it('never contains secret values: the signing variables are bare names', () => {
    const joined = args.join(' ')
    expect(joined).toContain('TAURI_SIGNING_PRIVATE_KEY_PASSWORD')
    for (const name of ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD', 'VITE_KEY']) {
      const i = args.indexOf(name)
      expect(i).toBeGreaterThan(0)
      expect(args[i - 1]).toBe('-e')
    }
    expect(args.filter(a => a === 'TAURI_SIGNING_PRIVATE_KEY')).toHaveLength(1)
    expect(joined).not.toMatch(/TAURI_SIGNING_PRIVATE_KEY(_PASSWORD)?=/)
  })

  it('mounts the work dir and the named volumes, then runs the script', () => {
    expect(args.slice(0, 2)).toEqual(['run', '--rm'])
    expect(args).toContain('/tmp/work:/work')
    expect(args).toContain('trk-my-app-target:/target')
    expect(args).toContain('trk-my-app-cargo:/usr/local/cargo/registry')
    expect(args).toContain('trk-my-app-store:/pnpm-store')
    expect(args).toContain('CARGO_TARGET_DIR=/target')
    expect(args).toContain('APPIMAGE_EXTRACT_AND_RUN=1')
    expect(args.slice(-3)).toEqual(['img:1', 'bash', '/work/build.sh'])
  })
})
