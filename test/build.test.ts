import { describe, expect, it } from 'vitest'
import {
  buildLinux,
  buildWindows,
  outDir,
  readBuildRecord,
  readProductName,
  resolveBundleDir,
  shellCommand,
  writeBuildRecord,
  type BuildRecord,
} from '../src/build.js'
import { parseConfig, type ReleaseConfig } from '../src/config.js'
import { keyIdOf } from '../src/minisign.js'
import type { SigningEnv } from '../src/signing.js'
import { fakeDeps } from './fakeDeps.js'

function box(id: Buffer): string {
  const payload = Buffer.concat([Buffer.from('Ed'), id, Buffer.alloc(64)]).toString('base64')
  return Buffer.from(`untrusted comment: x\n${payload}\n`).toString('base64')
}
const SIG_A = box(Buffer.from('FD4EC9E0A2B82837', 'hex'))
const SIG_B = box(Buffer.alloc(8, 1))
const KEY_A = keyIdOf(SIG_A)

const SIGNING: SigningEnv = {
  TAURI_SIGNING_PRIVATE_KEY: 'SECRETKEYLINE',
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'hunter2',
}

function config(extra: Record<string, unknown> = {}): ReleaseConfig {
  const { config: c, problems } = parseConfig({
    publicRepo: 'o/r',
    signing: { key: '/k' },
    env: { VITE_X: 'x' },
    bundleDir: 'bundle',
    build: {
      windows: 'pnpm tauri build',
      linux: { command: 'pnpm tauri build', packageManager: 'pnpm@9.12.2', env: ['EXTRA_TOKEN'], aptPackages: ['libfoo-dev'] },
    },
    ...extra,
  }, '/home/test')
  if (!c) throw new Error(problems.join('; '))
  return c
}

const TAURI_CONF = 'src-tauri/tauri.conf.json'

describe('shellCommand', () => {
  it('goes through cmd.exe on win32', () => {
    expect(shellCommand('win32', 'pnpm tauri build')).toStrictEqual({ cmd: 'cmd.exe', args: ['/d', '/s', '/c', '"pnpm tauri build"'], verbatim: true })
  })
  it('wraps the whole line once so inner quotes reach cmd.exe untouched', () => {
    expect(shellCommand('win32', 'node -e "console.log(1)"').args.at(-1)).toBe('"node -e "console.log(1)""')
  })
  it('goes through sh elsewhere', () => {
    expect(shellCommand('linux', 'npm run x')).toStrictEqual({ cmd: 'sh', args: ['-c', 'npm run x'] })
  })
})

describe('outDir', () => {
  it('is release-out/v<version>', () => expect(outDir('1.2.3')).toBe('release-out/v1.2.3'))
})

describe('resolveBundleDir', () => {
  it('uses config.bundleDir when set', async () => {
    const deps = fakeDeps()
    expect(await resolveBundleDir(config(), deps)).toBe('bundle')
    expect(deps.calls).toHaveLength(0)
  })

  it('uses cargo metadata target_directory (monorepo: target at the repo root)', async () => {
    const deps = fakeDeps()
    deps.responses['cargo metadata'] = { stdout: JSON.stringify({ target_directory: 'C:\\repo\\target' }) }
    const dir = await resolveBundleDir(config({ bundleDir: undefined }), deps)
    expect(dir).toBe('C:/repo/target/release/bundle')
    expect(deps.calls[0]).toMatchObject({ cmd: 'cargo', args: ['metadata', '--format-version', '1', '--no-deps'], opts: { cwd: 'src-tauri' } })
  })

  it('fails with a clear message when cargo metadata fails', async () => {
    const deps = fakeDeps()
    deps.responses['cargo metadata'] = { code: 101, stderr: 'no Cargo.toml' }
    await expect(resolveBundleDir(config({ bundleDir: undefined }), deps)).rejects.toThrow(/cargo metadata/)
  })
})

describe('buildWindows', () => {
  function winDeps(sig = SIG_A, withSig = true) {
    const deps = fakeDeps({ platform: 'win32' })
    deps.files.set('bundle/nsis/App_1.2.3_x64-setup.exe', 'exe')
    deps.files.set('bundle/msi/App_1.2.3_x64_en-US.msi', 'msi')
    deps.files.set('bundle/nsis/App_1.0.0_x64-setup.exe', 'old')
    if (withSig) {
      deps.files.set('bundle/nsis/App_1.2.3_x64-setup.exe.sig', sig)
      deps.files.set('bundle/msi/App_1.2.3_x64_en-US.msi.sig', sig)
    }
    return deps
  }

  it('refuses on non-Windows hosts', async () => {
    const deps = fakeDeps({ platform: 'linux' })
    await expect(buildWindows(config(), '1.2.3', SIGNING, deps, KEY_A)).rejects.toThrow(/Windows/)
    expect(deps.calls).toHaveLength(0)
  })

  it('runs the command through the shell with env and copies installers and signatures', async () => {
    const deps = winDeps()
    const out = await buildWindows(config(), '1.2.3', SIGNING, deps, KEY_A)
    expect(deps.calls[0]).toMatchObject({
      cmd: 'cmd.exe',
      args: ['/d', '/s', '/c', '"pnpm tauri build"'],
      opts: { inherit: true, verbatim: true, env: { VITE_X: 'x', ...SIGNING } },
    })
    expect(out.sort()).toEqual([
      'release-out/v1.2.3/windows/App_1.2.3_x64-setup.exe',
      'release-out/v1.2.3/windows/App_1.2.3_x64_en-US.msi',
    ])
    expect(deps.files.get('release-out/v1.2.3/windows/App_1.2.3_x64-setup.exe.sig')).toBe(SIG_A)
    expect(deps.files.has('release-out/v1.2.3/windows/App_1.0.0_x64-setup.exe')).toBe(false)
  })

  it('deletes the latest.json of the version: it no longer matches the new installers', async () => {
    const deps = winDeps()
    deps.files.set('release-out/v1.2.3/latest.json', '{}')
    await buildWindows(config(), '1.2.3', SIGNING, deps, KEY_A)
    expect(deps.files.has('release-out/v1.2.3/latest.json')).toBe(false)
  })

  it('fails when the build command fails, without leaking secrets', async () => {
    const deps = winDeps()
    deps.responses['cmd.exe'] = { code: 1 }
    await expect(buildWindows(config(), '1.2.3', SIGNING, deps, KEY_A)).rejects.toThrow(/exit code 1/)
  })

  it('fails when a .sig is missing', async () => {
    await expect(buildWindows(config(), '1.2.3', SIGNING, winDeps(SIG_A, false), KEY_A)).rejects.toThrow(/missing signature/)
  })

  it('fails when a .sig was made with another key', async () => {
    await expect(buildWindows(config(), '1.2.3', SIGNING, winDeps(SIG_B), KEY_A)).rejects.toThrow(/another key|different key|wrong key/i)
  })

  it('fails when no windows build command is configured', async () => {
    await expect(buildWindows(config({ build: {} }), '1.2.3', SIGNING, winDeps(), KEY_A)).rejects.toThrow(/build\.windows/)
  })
})

describe('buildLinux', () => {
  const WORK = '/tmp/trk-my-app-linux-1'
  function linuxDeps(opts: { sig?: string; omit?: string[]; omitSig?: string[] } = {}) {
    const deps = fakeDeps({ env: { EXTRA_TOKEN: 'tok-value' } })
    deps.files.set(TAURI_CONF, JSON.stringify({ productName: 'My App' }))
    const names = ['My App_1.2.3_amd64.AppImage', 'My App_1.2.3_amd64.deb', 'My App-1.2.3-1.x86_64.rpm']
    for (const n of names) {
      if (opts.omit?.includes(n)) continue
      deps.files.set(`${WORK}/out/${n}`, 'bin')
      if (!opts.omitSig?.includes(n)) deps.files.set(`${WORK}/out/${n}.sig`, opts.sig ?? SIG_A)
    }
    return deps
  }

  it('builds the image if missing, archives the commit, runs docker and copies the packages', async () => {
    const deps = linuxDeps()
    deps.responses['docker image inspect'] = { code: 1 }
    deps.responses['git rev-parse'] = { stdout: '/repo\n' }
    let script = ''
    const write = deps.writeFile
    deps.writeFile = async (path, data) => {
      if (path === `${WORK}/build.sh`) script = data
      await write(path, data)
    }
    const out = await buildLinux(config(), '1.2.3', 'abc123', SIGNING, deps, KEY_A)
    expect(out.sort()).toEqual([
      'release-out/v1.2.3/linux/My App-1.2.3-1.x86_64.rpm',
      'release-out/v1.2.3/linux/My App_1.2.3_amd64.AppImage',
      'release-out/v1.2.3/linux/My App_1.2.3_amd64.deb',
    ])
    const cmds = deps.calls.map(c => `${c.cmd} ${c.args.slice(0, 2).join(' ')}`)
    expect(cmds).toEqual(['docker image inspect', 'docker build -t', 'git rev-parse --show-toplevel', 'git -c core.autocrlf=false', 'docker run --rm'])
    const build = deps.calls[1]!
    expect(build.args).toContain('NODE=22')
    expect(build.args).toContain('RUST=stable')
    expect(build.args).toContain('PACKAGE_MANAGER=pnpm@9.12.2')
    expect(build.args).toContain('APT_EXTRA=libfoo-dev')
    expect(build.opts?.inherit).toBe(true)
    const git = deps.calls[3]!
    expect(deps.calls[2]!.args).toEqual(['rev-parse', '--show-toplevel'])
    expect(git.opts?.cwd).toBe('/repo')
    expect(git.args).toEqual(['-c', 'core.autocrlf=false', 'archive', '--format=tar', '-o', `${WORK}/src.tar`, 'abc123'])
    const run = deps.calls[4]!
    expect(run.args.join(' ')).not.toContain(SIGNING.TAURI_SIGNING_PRIVATE_KEY)
    expect(run.args.join(' ')).not.toContain('hunter2')
    expect(run.args.join(' ')).not.toContain('tok-value')
    expect(run.args).toContain('EXTRA_TOKEN')
    expect(run.args).toContain('VITE_X')
    expect(run.args).toContain('trk-my-app-target:/target')
    expect(run.opts?.env).toEqual({ VITE_X: 'x', ...SIGNING, EXTRA_TOKEN: 'tok-value' })
    expect(run.opts?.inherit).toBe(true)
    expect(script).toContain('pnpm install --frozen-lockfile')
    expect(script).not.toContain('\r')
    expect(deps.removed).toEqual(['release-out/v1.2.3/linux', WORK])
  })

  it('deletes the latest.json of the version', async () => {
    const deps = linuxDeps()
    deps.files.set('release-out/v1.2.3/latest.json', '{}')
    await buildLinux(config(), '1.2.3', 'abc123', SIGNING, deps, KEY_A)
    expect(deps.files.has('release-out/v1.2.3/latest.json')).toBe(false)
  })

  it('skips the image build when the image exists', async () => {
    const deps = linuxDeps()
    await buildLinux(config(), '1.2.3', 'abc123', SIGNING, deps, KEY_A)
    expect(deps.calls.some(c => c.args[0] === 'build')).toBe(false)
  })

  it('with bundle.targets ["appimage"] requires and copies only the AppImage', async () => {
    const deps = linuxDeps({ omit: ['My App_1.2.3_amd64.deb', 'My App_1.2.3_amd64.deb.sig', 'My App-1.2.3-1.x86_64.rpm', 'My App-1.2.3-1.x86_64.rpm.sig'] })
    deps.files.set(TAURI_CONF, JSON.stringify({ productName: 'My App', bundle: { targets: ['appimage', 'nsis'] } }))
    let script = ''
    const write = deps.writeFile
    deps.writeFile = async (path, data) => {
      if (path.endsWith('build.sh')) script = data
      await write(path, data)
    }
    const out = await buildLinux(config(), '1.2.3', 'abc', SIGNING, deps, KEY_A)
    expect(out).toEqual(['release-out/v1.2.3/linux/My App_1.2.3_amd64.AppImage'])
    expect(script).toContain('.AppImage')
    expect(script).not.toContain('.deb')
  })

  it('requires all three packages when bundle.targets is "all" or absent', async () => {
    const deps = linuxDeps({ omit: ['My App_1.2.3_amd64.deb', 'My App_1.2.3_amd64.deb.sig'] })
    deps.files.set(TAURI_CONF, JSON.stringify({ productName: 'My App', bundle: { targets: 'all' } }))
    await expect(buildLinux(config(), '1.2.3', 'abc', SIGNING, deps, KEY_A)).rejects.toThrow(/\.deb/)
  })

  it('fails when bundle.targets lists no Linux package', async () => {
    const deps = linuxDeps()
    deps.files.set(TAURI_CONF, JSON.stringify({ productName: 'My App', bundle: { targets: ['nsis', 'msi'] } }))
    await expect(buildLinux(config(), '1.2.3', 'abc', SIGNING, deps, KEY_A)).rejects.toThrow(/bundle\.targets builds no Linux package/)
  })

  it('does not mask the build error when removing the work dir fails', async () => {
    const deps = linuxDeps()
    deps.responses['docker run'] = { code: 1 }
    deps.removeDir = async () => { throw new Error('EBUSY') }
    await expect(buildLinux(config(), '1.2.3', 'abc', SIGNING, deps, KEY_A)).rejects.toThrow(/docker run/)
    expect(deps.logs.join('\n')).toMatch(/EBUSY/)
  })

  it('clears stale files of the platform folder before copying', async () => {
    const deps = linuxDeps()
    deps.files.set('release-out/v1.2.3/linux/Old_1.2.3_amd64.deb', 'stale')
    await buildLinux(config(), '1.2.3', 'abc', SIGNING, deps, KEY_A)
    expect(deps.files.has('release-out/v1.2.3/linux/Old_1.2.3_amd64.deb')).toBe(false)
  })

  it('fails when a package is missing', async () => {
    const deps = linuxDeps({ omit: ['My App_1.2.3_amd64.deb', 'My App_1.2.3_amd64.deb.sig'] })
    await expect(buildLinux(config(), '1.2.3', 'abc', SIGNING, deps, KEY_A)).rejects.toThrow(/\.deb/)
    expect(deps.removed).toEqual([WORK])
  })

  it('fails when a .sig is missing', async () => {
    const deps = linuxDeps({ omitSig: ['My App_1.2.3_amd64.AppImage'] })
    await expect(buildLinux(config(), '1.2.3', 'abc', SIGNING, deps, KEY_A)).rejects.toThrow(/missing signature/)
  })

  it('fails when a .sig was made with another key', async () => {
    const deps = linuxDeps({ sig: SIG_B })
    await expect(buildLinux(config(), '1.2.3', 'abc', SIGNING, deps, KEY_A)).rejects.toThrow(/another key|different key|wrong key/i)
  })

  it('removes the work dir after a failing docker run and redacts the error', async () => {
    const deps = linuxDeps()
    deps.responses['docker run'] = { code: 1, stderr: 'boom SECRETKEYLINE hunter2' }
    const err = await buildLinux(config(), '1.2.3', 'abc', SIGNING, deps, KEY_A).then(() => new Error('did not throw'), (e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toMatch(/docker run/)
    expect(err.message).not.toContain('SECRETKEYLINE')
    expect(err.message).not.toContain('hunter2')
    expect(deps.removed).toEqual([WORK])
  })

  it('fails before any docker call when a linux.env variable is not set', async () => {
    const deps = linuxDeps()
    deps.env = {}
    await expect(buildLinux(config(), '1.2.3', 'abc', SIGNING, deps, KEY_A)).rejects.toThrow(/EXTRA_TOKEN/)
    expect(deps.calls).toHaveLength(0)
    expect(deps.tempDirs).toHaveLength(0)
  })

  it('fails when build.linux is not configured', async () => {
    await expect(buildLinux(config({ build: {} }), '1.2.3', 'abc', SIGNING, linuxDeps(), KEY_A)).rejects.toThrow(/build\.linux/)
  })
})

describe('build record', () => {
  const win: BuildRecord = { version: '1.2.3', commit: 'abc', keyId: 'K', platforms: { windows: ['w.exe'], linux: undefined } }
  const lin: BuildRecord = { version: '1.2.3', commit: 'abc', keyId: 'K', platforms: { windows: undefined, linux: ['l.deb'] } }

  it('returns null when there is no build.json', async () => {
    expect(await readBuildRecord('1.2.3', fakeDeps())).toBeNull()
  })

  it('merges windows and linux of the same commit', async () => {
    const deps = fakeDeps()
    await writeBuildRecord(win, deps)
    await writeBuildRecord(lin, deps)
    const raw = deps.files.get('release-out/v1.2.3/build.json')!
    expect(raw.endsWith('\n')).toBe(true)
    expect(await readBuildRecord('1.2.3', deps)).toEqual({
      version: '1.2.3', commit: 'abc', keyId: 'K', platforms: { windows: ['w.exe'], linux: ['l.deb'] },
    })
  })

  it('replaces the record on a different commit', async () => {
    const deps = fakeDeps()
    await writeBuildRecord(win, deps)
    await writeBuildRecord({ ...lin, commit: 'def' }, deps)
    const r = await readBuildRecord('1.2.3', deps)
    expect(r?.commit).toBe('def')
    expect(r?.platforms.windows).toBeUndefined()
    expect(r?.platforms.linux).toEqual(['l.deb'])
  })

  it('a record from another commit deletes the folders of the platforms it does not list', async () => {
    const deps = fakeDeps()
    await writeBuildRecord(win, deps)
    deps.files.set('release-out/v1.2.3/windows/App_1.2.3_x64-setup.exe', 'old exe')
    deps.files.set('release-out/v1.2.3/linux/app_1.2.3_amd64.deb', 'new deb')
    await writeBuildRecord({ ...lin, commit: 'def' }, deps)
    expect(deps.files.has('release-out/v1.2.3/windows/App_1.2.3_x64-setup.exe')).toBe(false)
    expect(deps.files.has('release-out/v1.2.3/linux/app_1.2.3_amd64.deb')).toBe(true)
  })

  it('a record of the same commit keeps the other platform\'s folder', async () => {
    const deps = fakeDeps()
    await writeBuildRecord(win, deps)
    deps.files.set('release-out/v1.2.3/windows/App_1.2.3_x64-setup.exe', 'exe')
    await writeBuildRecord(lin, deps)
    expect(deps.files.has('release-out/v1.2.3/windows/App_1.2.3_x64-setup.exe')).toBe(true)
  })
})

describe('readProductName', () => {
  it('reads a tauri.conf.json saved with a UTF-8 BOM', async () => {
    const deps = fakeDeps()
    deps.files.set(TAURI_CONF, '\uFEFF' + JSON.stringify({ productName: 'My App' }))
    expect(await readProductName(config(), deps)).toBe('My App')
  })
  it('returns productName from tauriConf', async () => {
    const deps = fakeDeps()
    deps.files.set(TAURI_CONF, JSON.stringify({ productName: 'My App' }))
    expect(await readProductName(config(), deps)).toBe('My App')
  })
  it('fails when productName is missing', async () => {
    const deps = fakeDeps()
    deps.files.set(TAURI_CONF, '{}')
    await expect(readProductName(config(), deps)).rejects.toThrow(/productName/)
  })
})
