import { describe, expect, it } from 'vitest'
import { parseArgs } from '../src/args.js'
import { runCommand } from '../src/commands.js'
import { fakeDeps, type FakeDeps } from './fakeDeps.js'

// Synthetic minisign boxes: the same key id in the public key and the signatures.
function box(idHex: string, extra = 32): string {
  const payload = Buffer.concat([Buffer.from('Ed'), Buffer.from(idHex, 'hex'), Buffer.alloc(extra)]).toString('base64')
  return Buffer.from(`untrusted comment: x\n${payload}\n`).toString('base64')
}
const PUB = box('0102030405060708')
const SIG = box('0102030405060708', 64)
const SECRET_KEY = Buffer.from('untrusted comment: rsign encrypted secret key\nSECRETKEYLINE\n').toString('base64')
const COMMIT = 'c'.repeat(40)
const REPO = 'me/app-public'
const CONF = 'src-tauri/tauri.conf.json'
const OUT = 'release-out/v1.1.0'
const WORK = '/tmp/trk-my-app-linux-1'

function setup(o: { platform?: NodeJS.Platform; published?: boolean } = {}): { deps: FakeDeps; events: string[] } {
  const deps = fakeDeps({ platform: o.platform ?? 'win32' })
  const events: string[] = []
  const f = deps.files
  f.set('tauri-release.config.json', JSON.stringify({
    publicRepo: REPO,
    signing: { key: '/keys/app.key' },
    bundleDir: 'bundle',
    preflight: ['pnpm test'],
    build: { windows: 'pnpm tauri build', linux: { command: 'pnpm tauri build', packageManager: 'pnpm' } },
  }))
  f.set('package.json', '{\n  "name": "app",\n  "version": "1.0.0"\n}\n')
  f.set(CONF, JSON.stringify({ productName: 'My App', version: '1.0.0', bundle: { targets: ['nsis', 'appimage'] }, plugins: { updater: { pubkey: PUB } } }, null, 2))
  f.set('src-tauri/Cargo.toml', '[package]\nname = "my-app"\nversion = "1.0.0"\n')
  f.set('/keys/app.key', SECRET_KEY)
  f.set('/keys/app.key.pub', PUB)
  // What the builds leave behind (the fake commands do not create files).
  f.set('bundle/nsis/My App_1.1.0_x64-setup.exe', 'exe')
  f.set('bundle/nsis/My App_1.1.0_x64-setup.exe.sig', SIG)
  f.set(`${WORK}/out/my-app_1.1.0_amd64.AppImage`, 'appimage')
  f.set(`${WORK}/out/my-app_1.1.0_amd64.AppImage.sig`, SIG)
  if (o.published) {
    f.set(`https://github.com/${REPO}/releases/latest/download/latest.json`, JSON.stringify({ version: '1.0.0' }))
    deps.responses[`git show v1.0.0:${CONF}`] = { stdout: JSON.stringify({ plugins: { updater: { pubkey: PUB } } }) }
  }
  deps.responses['git rev-parse --abbrev-ref HEAD'] = { stdout: 'main\n' }
  deps.responses['git rev-parse HEAD'] = { stdout: COMMIT + '\n' }
  deps.responses['git rev-parse @{u}'] = { stdout: COMMIT + '\n' }
  deps.responses['git rev-parse -q --verify refs/tags/v1.1.0^{commit}'] = { code: 1 }
  deps.responses['gh release view'] = { code: 1 }
  deps.secret = 'hunter2'

  const { run, writeFile, promptSecret, fetchText } = deps
  deps.run = async (cmd, args, opts) => { events.push([cmd, ...args].join(' ')); return run(cmd, args, opts) }
  deps.writeFile = async (path, data) => { events.push(`write ${path}`); return writeFile(path, data) }
  deps.promptSecret = async q => { events.push('prompt'); return promptSecret(q) }
  deps.fetchText = async url => { events.push(`fetch ${url}`); return fetchText(url) }
  return { deps, events }
}

async function run(deps: FakeDeps, argv: string[]): Promise<number> {
  const { command, positional, flags, problems } = parseArgs(argv)
  expect(problems).toEqual([])
  return runCommand(command, positional, flags, deps, '.')
}

const at = (events: string[], prefix: string): number => {
  const i = events.findIndex(e => e.startsWith(prefix))
  if (i < 0) throw new Error(`no event "${prefix}" in:\n${events.join('\n')}`)
  return i
}
const built = (events: string[]) => events.some(e => e.startsWith('cmd.exe /d /s /c "pnpm tauri build"') || e.startsWith('docker run'))

/** The working tree is clean until `command` runs; then `path` has changes. */
function dirtyAfter(deps: FakeDeps, command: string, path: string): void {
  const { run } = deps
  deps.run = async (cmd, args, opts) => {
    if ([cmd, ...args].join(' ').startsWith(command)) deps.responses['git diff'] = { stdout: `1\t1\t${path}\0` }
    return run(cmd, args, opts)
  }
}

describe('release', () => {
  it('release stops before bump when a check fails', async () => {
    const { deps, events } = setup()
    deps.responses['git diff'] = { stdout: '1\t0\tsrc/main.ts\0' }
    expect(await run(deps, ['release', '1.1.0', '--yes'])).toBe(1)
    expect(deps.logs.join('\n')).toContain('✗ uncommitted changes')
    expect(events.filter(e => e.startsWith('write '))).toEqual([])
    expect(events.some(e => e.startsWith('git commit'))).toBe(false)
    expect(built(events)).toBe(false)
    expect(events).not.toContain('prompt')
  })

  it('release --dry-run builds nothing and asks no password', async () => {
    const { deps, events } = setup()
    expect(await run(deps, ['release', '1.1.0', '--dry-run'])).toBe(0)
    expect(events).not.toContain('prompt')
    expect(built(events)).toBe(false)
    expect(events.some(e => e.startsWith('write ') || e.startsWith('git commit') || e.startsWith('git push') || e.startsWith('gh release create') || e.startsWith('docker run') || e.startsWith('docker build'))).toBe(false)
    const out = deps.logs.join('\n')
    expect(out).toContain('package.json')
    expect(out).toContain(CONF)
    expect(out).toContain('src-tauri/Cargo.toml')
    expect(out).toContain('v1.1.0')
    expect(out).toContain(REPO)
    expect(out).toContain('My App v1.1.0')
    expect(out).toMatch(/Windows/)
    expect(out).toMatch(/Linux/)
  })

  it('release runs steps in order', async () => {
    const { deps, events } = setup({ published: true })
    expect(await run(deps, ['release', '1.1.0', '--yes'])).toBe(0)
    const order = [
      'git diff',
      'git fetch --tags',
      'cmd.exe /d /s /c "pnpm test"',
      'write package.json',
      'git commit -m chore: release v1.1.0',
      'prompt',
      'cmd.exe /d /s /c "pnpm tauri build"',
      'docker run',
      `write ${OUT}/build.json`,
      `write ${OUT}/latest.json`,
      'git tag -a v1.1.0',
      'git push --atomic origin main v1.1.0',
      'gh release create v1.1.0',
    ].map(p => at(events, p))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    const latest = JSON.parse(deps.files.get(`${OUT}/latest.json`)!)
    expect(latest.version).toBe('1.1.0')
    expect(latest.pub_date).toBe('2026-01-01T00:00:00.000Z')
    expect(latest.notes).toBe('')
    expect(latest.platforms['windows-x86_64'].url).toBe(`https://github.com/${REPO}/releases/download/v1.1.0/My.App_1.1.0_x64-setup.exe`)
    expect(Object.keys(latest.platforms)).toContain('linux-x86_64')
    expect(events.filter(e => e === 'prompt')).toHaveLength(1)
  })

  it('release with --skip-linux builds only Windows', async () => {
    const { deps, events } = setup()
    expect(await run(deps, ['release', '1.1.0', '--yes', '--skip-linux', '--skip-preflight'])).toBe(0)
    expect(events.some(e => e.startsWith('cmd.exe /d /s /c "pnpm tauri build"'))).toBe(true)
    expect(events.some(e => e.startsWith('docker'))).toBe(false)
    expect(events.some(e => e.includes('pnpm test'))).toBe(false)
    const record = JSON.parse(deps.files.get(`${OUT}/build.json`)!)
    expect(record.platforms.linux).toBeUndefined()
    expect(record.platforms.windows).toEqual([`${OUT}/windows/My App_1.1.0_x64-setup.exe`])
  })

  it('stops before bump when Windows is wanted on a non-Windows host', async () => {
    const { deps, events } = setup({ platform: 'linux' })
    expect(await run(deps, ['release', '1.1.0', '--yes'])).toBe(1)
    expect(deps.logs.join('\n')).toContain('--skip-windows')
    expect(events.some(e => e.startsWith('write ') || e.startsWith('git commit'))).toBe(false)
  })

  it('a failing preflight command stops the release', async () => {
    const { deps, events } = setup()
    deps.responses['cmd.exe /d /s /c "pnpm test"'] = { code: 1 }
    expect(await run(deps, ['release', '1.1.0', '--yes'])).toBe(1)
    expect(events).not.toContain('prompt')
    expect(built(events)).toBe(false)
    // No version commit is left behind: the fix can be committed and pushed as usual.
    expect(events.some(e => e.startsWith('write ') || e.startsWith('git commit'))).toBe(false)
  })

  it('stops before the version commit when a preflight command changes tracked files', async () => {
    const { deps, events } = setup()
    dirtyAfter(deps, 'cmd.exe /d /s /c "pnpm test"', 'src/format.ts')
    expect(await run(deps, ['release', '1.1.0', '--yes'])).toBe(1)
    expect(deps.logs.join('\n')).toContain('✗ the preflight commands changed tracked files (src/format.ts)')
    expect(events.some(e => e.startsWith('write ') || e.startsWith('git commit'))).toBe(false)
  })

  it('stops after the Windows build, before Linux, when it changed tracked files, and names them', async () => {
    for (const argv of [['release', '1.1.0', '--yes'], ['build', '--windows', '--linux']]) {
      const { deps, events } = setup()
      if (argv[0] === 'build') {
        for (const file of ['package.json', CONF, 'src-tauri/Cargo.toml']) deps.files.set(file, deps.files.get(file)!.replaceAll('1.0.0', '1.1.0'))
      }
      dirtyAfter(deps, 'cmd.exe /d /s /c "pnpm tauri build"', 'src-tauri/gen/schemas/capabilities.json')
      expect(await run(deps, argv)).toBe(1)
      const out = deps.logs.join('\n')
      expect(out).toContain('✗ the Windows build changed tracked files (src-tauri/gen/schemas/capabilities.json)')
      expect(out).toContain('commit and push them')
      expect(events.some(e => e.startsWith('docker run'))).toBe(false)
      expect(events.some(e => e.startsWith('git tag') || e.startsWith('git push') || e.startsWith('gh release create'))).toBe(false)
    }
  })

  it('a prerelease or build suffix is a usage error with no side effects', async () => {
    for (const v of ['1.2.3-beta.1', '1.2.3+build.5', '01.2.3']) {
      const { deps, events } = setup()
      expect(await run(deps, ['release', v, '--yes'])).toBe(2)
      expect(events).toEqual([])
      expect(deps.logs.join('\n')).toContain('MAJOR.MINOR.PATCH')
    }
  })

  it('build, manifest and publish refuse a prerelease version in tauriConf', async () => {
    for (const command of ['build', 'manifest', 'publish']) {
      const { deps, events } = setup()
      const conf = JSON.parse(deps.files.get(CONF)!)
      conf.version = '1.1.0-beta.1'
      deps.files.set(CONF, JSON.stringify(conf))
      expect(await run(deps, [command, '--yes'].slice(0, command === 'publish' ? 2 : 1))).toBe(1)
      expect(deps.logs.join('\n')).toMatch(/1\.1\.0-beta\.1.*MAJOR\.MINOR\.PATCH/)
      expect(events).not.toContain('prompt')
      expect(built(events)).toBe(false)
    }
  })

  it('an invalid version is a usage error', async () => {
    const { deps, events } = setup()
    expect(await run(deps, ['release', 'v1.1.0'])).toBe(2)
    expect(events).toEqual([])
  })

  it('rerun after a failed push continues from the unpushed bump commit', async () => {
    const { deps, events } = setup()
    for (const [file, text] of [['package.json', deps.files.get('package.json')!], [CONF, deps.files.get(CONF)!], ['src-tauri/Cargo.toml', deps.files.get('src-tauri/Cargo.toml')!]] as const) {
      deps.files.set(file, text.replaceAll('1.0.0', '1.1.0'))
    }
    deps.responses['git rev-parse @{u}'] = { stdout: 'p'.repeat(40) + '\n' }
    deps.responses['git rev-parse HEAD~1'] = { stdout: 'p'.repeat(40) + '\n' }
    deps.responses['git log -1 --format=%s'] = { stdout: 'chore: release v1.1.0\n' }
    expect(await run(deps, ['release', '1.1.0', '--yes'])).toBe(0)
    expect(events.some(e => e.startsWith('git commit'))).toBe(false)
    expect(events.some(e => e.startsWith('git push --atomic origin main v1.1.0'))).toBe(true)
  })

  it('one commit ahead with another subject still stops', async () => {
    const { deps } = setup()
    deps.responses['git rev-parse @{u}'] = { stdout: 'p'.repeat(40) + '\n' }
    deps.responses['git rev-parse HEAD~1'] = { stdout: 'p'.repeat(40) + '\n' }
    deps.responses['git log -1 --format=%s'] = { stdout: 'feat: something\n' }
    expect(await run(deps, ['release', '1.1.0', '--yes'])).toBe(1)
    expect(deps.logs.join('\n')).toContain('✗ your branch is not in sync')
  })

  it('a failing build never prints the password', async () => {
    const { deps } = setup()
    deps.responses['cmd.exe /d /s /c "pnpm tauri build"'] = { code: 1, stderr: 'bad password hunter2' }
    expect(await run(deps, ['release', '1.1.0', '--yes', '--skip-linux'])).toBe(1)
    const out = deps.logs.join('\n')
    expect(out).toContain('✗ ')
    expect(out).not.toContain('hunter2')
  })
})

describe('dry run and early checks', () => {
  it('publish --dry-run --yes shows the plan and makes no tag, push or gh call', async () => {
    const { deps, events } = setup()
    const conf = JSON.parse(deps.files.get(CONF)!)
    conf.version = '1.1.0'
    deps.files.set(CONF, JSON.stringify(conf))
    deps.files.set(`${OUT}/build.json`, JSON.stringify({ version: '1.1.0', commit: COMMIT, keyId: 'K', platforms: { windows: ['x'] } }))
    deps.files.set(`${OUT}/windows/My App_1.1.0_x64-setup.exe`, 'exe')
    deps.files.set(`${OUT}/windows/My App_1.1.0_x64-setup.exe.sig`, SIG)
    const entry = { signature: SIG.trim(), url: `https://github.com/${REPO}/releases/download/v1.1.0/My.App_1.1.0_x64-setup.exe` }
    deps.files.set(`${OUT}/latest.json`, JSON.stringify({ version: '1.1.0', notes: '', pub_date: 'd', platforms: { 'windows-x86_64': entry, 'windows-x86_64-nsis': entry } }))
    expect(await run(deps, ['publish', '--dry-run', '--yes'])).toBe(0)
    expect(events.some(e => e.startsWith('git tag') || e.startsWith('git push') || e.startsWith('gh release create') || e.startsWith('gh release upload'))).toBe(false)
    expect(deps.logs.join('\n')).toContain('Create release "My App v1.1.0"')
  })

  it('build --dry-run is a usage error and asks no password', async () => {
    const { deps, events } = setup()
    expect(await run(deps, ['build', '--dry-run'])).toBe(2)
    expect(events).not.toContain('prompt')
    expect(built(events)).toBe(false)
    expect(deps.logs.join('\n')).toMatch(/build itself is the rehearsal/)
  })

  it('manifest and init --dry-run are usage errors', async () => {
    const { deps } = setup()
    expect(await run(deps, ['manifest', '--dry-run'])).toBe(2)
    expect(await run(deps, ['init', '--dry-run'])).toBe(2)
    expect(deps.logs.join('\n')).toMatch(/init only writes/)
  })

  it('a missing notes file stops release --dry-run before anything', async () => {
    const { deps } = setup()
    expect(await run(deps, ['release', '1.1.0', '--dry-run', '--notes-file', 'NOTES.md'])).toBe(1)
    expect(deps.logs.join('\n')).toContain('✗ notes file not found: NOTES.md')
  })

  it('a missing --merge file stops release before bump', async () => {
    const { deps, events } = setup()
    expect(await run(deps, ['release', '1.1.0', '--yes', '--merge', 'old.json'])).toBe(1)
    expect(deps.logs.join('\n')).toContain('old.json')
    expect(events.some(e => e.startsWith('write ') || e.startsWith('git commit'))).toBe(false)
  })

  it('check reports Windows on a non-Windows host', async () => {
    const { deps } = setup({ platform: 'linux' })
    expect(await run(deps, ['check'])).toBe(1)
    expect(deps.logs.join('\n')).toContain('--skip-windows')
    deps.logs.length = 0
    expect(await run(deps, ['check', '--skip-windows'])).toBe(0)
  })
})

describe('other commands', () => {
  it('check passes on a clean repo', async () => {
    const { deps } = setup()
    expect(await run(deps, ['check', '1.1.0'])).toBe(0)
    expect(deps.logs).toContain('All checks passed.')
  })

  it('check reports a tag on another commit', async () => {
    const { deps } = setup()
    deps.responses['git rev-parse -q --verify refs/tags/v1.1.0^{commit}'] = { stdout: 'd'.repeat(40) + '\n' }
    expect(await run(deps, ['check', '1.1.0'])).toBe(1)
    expect(deps.logs.join('\n')).toContain('✗ tag v1.1.0 already exists')
  })

  it('missing config points at init', async () => {
    const deps = fakeDeps()
    expect(await run(deps, ['check'])).toBe(1)
    expect(deps.logs.join('\n')).toContain('tauri-release-kit init')
  })

  it('unknown command prints usage and exits 2', async () => {
    const deps = fakeDeps()
    expect(await runCommand('frobnicate', [], parseArgs([]).flags, deps, '.')).toBe(2)
    expect(deps.logs.join('\n')).toMatch(/Usage/)
  })

  it('--help prints usage, --version the package version', async () => {
    const deps = fakeDeps()
    expect(await run(deps, ['--help'])).toBe(0)
    expect(deps.logs.join('\n')).toMatch(/release <version>/)
    deps.logs.length = 0
    expect(await run(deps, ['--version'])).toBe(0)
    expect(deps.logs[0]).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('manifest refuses the placeholder pubkey unless --allow-test-build', async () => {
    const { deps } = setup()
    const conf = JSON.parse(deps.files.get(CONF)!)
    conf.version = '1.1.0'
    conf.plugins.updater.pubkey = 'REPLACE_WITH_UPDATER_PUBLIC_KEY'
    deps.files.set(CONF, JSON.stringify(conf))
    deps.files.set(`${OUT}/build.json`, JSON.stringify({ version: '1.1.0', commit: COMMIT, keyId: '0807060504030201', platforms: { windows: ['x'] } }))
    deps.files.set(`${OUT}/windows/My App_1.1.0_x64-setup.exe`, 'exe')
    deps.files.set(`${OUT}/windows/My App_1.1.0_x64-setup.exe.sig`, SIG)
    expect(await run(deps, ['manifest'])).toBe(1)
    expect(deps.files.has(`${OUT}/latest.json`)).toBe(false)
    expect(await run(deps, ['manifest', '--allow-test-build', '--base-url', 'https://example.com/dl/'])).toBe(0)
    const latest = JSON.parse(deps.files.get(`${OUT}/latest.json`)!)
    expect(latest.platforms['windows-x86_64'].url).toBe('https://example.com/dl/My.App_1.1.0_x64-setup.exe')
  })

  it('manifest --merge auto keeps the platforms already published', async () => {
    const { deps } = setup()
    const conf = JSON.parse(deps.files.get(CONF)!)
    conf.version = '1.1.0'
    deps.files.set(CONF, JSON.stringify(conf))
    deps.files.set(`${OUT}/build.json`, JSON.stringify({ version: '1.1.0', commit: COMMIT, keyId: '0807060504030201', platforms: { linux: ['x'] } }))
    deps.files.set(`${OUT}/linux/my-app_1.1.0_amd64.AppImage`, 'a')
    deps.files.set(`${OUT}/linux/my-app_1.1.0_amd64.AppImage.sig`, SIG)
    deps.files.set(`https://github.com/${REPO}/releases/download/v1.1.0/latest.json`, JSON.stringify({
      version: '1.1.0', notes: 'From the Windows release', pub_date: 'x', platforms: { 'windows-x86_64': { signature: SIG, url: 'u' } },
    }))
    expect(await run(deps, ['manifest', '--merge', 'auto'])).toBe(0)
    const latest = JSON.parse(deps.files.get(`${OUT}/latest.json`)!)
    expect(Object.keys(latest.platforms).sort()).toEqual(['linux-x86_64', 'linux-x86_64-appimage', 'windows-x86_64'])
    expect(latest.notes).toBe('From the Windows release')
  })

  it('manifest --merge refuses merged entries signed with another key than the build', async () => {
    for (const merge of ['auto', 'old.json']) {
      const { deps } = setup()
      const conf = JSON.parse(deps.files.get(CONF)!)
      conf.version = '1.1.0'
      deps.files.set(CONF, JSON.stringify(conf))
      deps.files.set(`${OUT}/build.json`, JSON.stringify({ version: '1.1.0', commit: COMMIT, keyId: '0807060504030201', platforms: { linux: ['x'] } }))
      deps.files.set(`${OUT}/linux/my-app_1.1.0_amd64.AppImage`, 'a')
      deps.files.set(`${OUT}/linux/my-app_1.1.0_amd64.AppImage.sig`, SIG)
      const previous = JSON.stringify({
        version: '1.1.0', notes: '', pub_date: 'x', platforms: { 'windows-x86_64': { signature: box('1112131415161718', 64), url: 'u' } },
      })
      deps.files.set(`https://github.com/${REPO}/releases/download/v1.1.0/latest.json`, previous)
      deps.files.set('old.json', previous)
      expect(await run(deps, ['manifest', '--merge', merge])).toBe(1)
      expect(deps.logs.join('\n')).toMatch(/windows-x86_64.*0807060504030201/)
      expect(deps.files.has(`${OUT}/latest.json`)).toBe(false)
    }
  })

  it('build refuses uncommitted changes in tracked files', async () => {
    const { deps, events } = setup()
    deps.responses['git diff'] = { stdout: '1\t0\tsrc/main.ts\0' }
    expect(await run(deps, ['build'])).toBe(1)
    expect(deps.logs.join('\n')).toContain('✗ uncommitted changes in tracked files')
    expect(events).not.toContain('prompt')
    expect(built(events)).toBe(false)
  })

  it('reads a tauri.conf.json saved with a UTF-8 BOM', async () => {
    const { deps } = setup()
    deps.files.set(CONF, '\uFEFF' + deps.files.get(CONF)!)
    expect(await run(deps, ['check', '1.1.0'])).toBe(0)
    expect(deps.logs).toContain('All checks passed.')
  })

  it('preflight and the Windows build run through cmd.exe with verbatim arguments', async () => {
    const { deps } = setup()
    expect(await run(deps, ['release', '1.1.0', '--yes', '--skip-linux'])).toBe(0)
    const shell = deps.calls.filter(c => c.cmd === 'cmd.exe')
    expect(shell.map(c => c.args.at(-1))).toEqual(['"pnpm test"', '"pnpm tauri build"'])
    expect(shell.every(c => c.opts?.verbatim === true)).toBe(true)
  })

  it('manifest uses only the platforms listed in build.json', async () => {
    const { deps } = setup()
    const conf = JSON.parse(deps.files.get(CONF)!)
    conf.version = '1.1.0'
    deps.files.set(CONF, JSON.stringify(conf))
    deps.files.set(`${OUT}/build.json`, JSON.stringify({ version: '1.1.0', commit: COMMIT, keyId: '0807060504030201', platforms: { windows: ['x'] } }))
    deps.files.set(`${OUT}/windows/My App_1.1.0_x64-setup.exe`, 'exe')
    deps.files.set(`${OUT}/windows/My App_1.1.0_x64-setup.exe.sig`, SIG)
    // Left behind by a Linux build of an older commit.
    deps.files.set(`${OUT}/linux/my-app_1.1.0_amd64.AppImage`, 'stale')
    deps.files.set(`${OUT}/linux/my-app_1.1.0_amd64.AppImage.sig`, SIG)
    expect(await run(deps, ['manifest'])).toBe(0)
    const latest = JSON.parse(deps.files.get(`${OUT}/latest.json`)!)
    expect(Object.keys(latest.platforms).sort()).toEqual(['windows-x86_64', 'windows-x86_64-nsis'])
  })

  it('manifest refuses a build made from another commit', async () => {
    const { deps } = setup()
    const conf = JSON.parse(deps.files.get(CONF)!)
    conf.version = '1.1.0'
    deps.files.set(CONF, JSON.stringify(conf))
    deps.files.set(`${OUT}/build.json`, JSON.stringify({ version: '1.1.0', commit: 'd'.repeat(40), keyId: '0807060504030201', platforms: { windows: ['x'] } }))
    deps.files.set(`${OUT}/windows/My App_1.1.0_x64-setup.exe`, 'exe')
    deps.files.set(`${OUT}/windows/My App_1.1.0_x64-setup.exe.sig`, SIG)
    expect(await run(deps, ['manifest'])).toBe(1)
    expect(deps.logs.join('\n')).toMatch(/ddddddd.*build again/)
    expect(deps.files.has(`${OUT}/latest.json`)).toBe(false)
  })

  it('manifest fails on a signature made with another key', async () => {
    const { deps } = setup()
    const conf = JSON.parse(deps.files.get(CONF)!)
    conf.version = '1.1.0'
    deps.files.set(CONF, JSON.stringify(conf))
    deps.files.set(`${OUT}/build.json`, JSON.stringify({ version: '1.1.0', commit: COMMIT, keyId: 'FFFFFFFFFFFFFFFF', platforms: { windows: ['x'] } }))
    deps.files.set(`${OUT}/windows/My App_1.1.0_x64-setup.exe`, 'exe')
    deps.files.set(`${OUT}/windows/My App_1.1.0_x64-setup.exe.sig`, SIG)
    expect(await run(deps, ['manifest'])).toBe(1)
    expect(deps.logs.join('\n')).toContain('My App_1.1.0_x64-setup.exe')
  })
})
