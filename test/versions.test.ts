import { describe, expect, it } from 'vitest'
import { parseConfig } from '../src/config.js'
import type { ReleaseConfig } from '../src/config.js'
import {
  bump, cargoTomlPath, crateNameOf, isSemver, readVersions, setCargoTomlVersion,
  setPackageJsonVersion, setPackageLockVersion, setTauriConfVersion, versionMismatchProblems,
} from '../src/versions.js'
import { fakeDeps } from './fakeDeps.js'

function config(): ReleaseConfig {
  const { config } = parseConfig({ publicRepo: 'me/app', signing: { key: '/k' } }, '/home/test')
  return config!
}

const PKG = '{\n  "name": "app",\n  "version": "1.0.0",\n  "dependencies": {\n    "version": "2.0.0"\n  }\n}\n'
const TAURI = '{\n  "productName": "App",\n  "version": "1.0.0",\n  "bundle": {\n    "windows": { "wix": { "version": "9.9.9" } }\n  }\n}\n'
const CARGO = '[package]\nname = "my-app"\nversion = "1.0.0"\nedition = "2021"\n\n[dependencies]\nfoo = { version = "1.0" }\nversion = "7.7.7"\n'

function repo(version = '1.0.0') {
  const deps = fakeDeps()
  deps.files.set('package.json', PKG.replace('"1.0.0"', `"${version}"`))
  deps.files.set('src-tauri/tauri.conf.json', TAURI.replace('"1.0.0"', `"${version}"`))
  deps.files.set('src-tauri/Cargo.toml', CARGO.replace('"1.0.0"', `"${version}"`))
  deps.files.set('src-tauri/Cargo.lock', '# lock')
  return deps
}

describe('setters', () => {
  it('setCargoTomlVersion changes only [package] version', () => {
    const out = setCargoTomlVersion(CARGO, '1.2.3')
    expect(out).toBe(CARGO.replace('version = "1.0.0"', 'version = "1.2.3"'))
    expect(out).toContain('foo = { version = "1.0" }')
    expect(out).toContain('version = "7.7.7"')
  })

  it('setters keep formatting', () => {
    expect(setPackageJsonVersion(PKG, '1.2.3')).toBe(PKG.replace('"version": "1.0.0"', '"version": "1.2.3"'))
    expect(setTauriConfVersion(TAURI, '1.2.3')).toBe(TAURI.replace('"version": "1.0.0"', '"version": "1.2.3"'))
    const crlf = PKG.replace(/\n/g, '\r\n')
    expect(setPackageJsonVersion(crlf, '2.0.0')).toBe(crlf.replace('"1.0.0"', '"2.0.0"'))
    expect(setPackageJsonVersion(PKG, '2.0.0').endsWith('}\n')).toBe(true)
  })

  it('setters throw when there is no version field', () => {
    expect(() => setPackageJsonVersion('{ "name": "x" }', '1.0.0')).toThrow(/version/)
    expect(() => setCargoTomlVersion('[package]\nname = "x"\n', '1.0.0')).toThrow(/version/)
  })

  it('crateNameOf reads the [package] name', () => {
    expect(crateNameOf(CARGO)).toBe('my-app')
  })
})

describe('readVersions', () => {
  it('reads package.json, tauri.conf.json and Cargo.toml', async () => {
    const files = await readVersions(config(), repo())
    expect(files).toEqual([
      { path: 'package.json', kind: 'package.json', version: '1.0.0' },
      { path: 'src-tauri/tauri.conf.json', kind: 'tauri.conf.json', version: '1.0.0' },
      { path: 'src-tauri/Cargo.toml', kind: 'Cargo.toml', version: '1.0.0' },
    ])
    expect(cargoTomlPath(config())).toBe('src-tauri/Cargo.toml')
  })

  it('reports null when a file has no version', async () => {
    const deps = repo()
    deps.files.set('package.json', '{ "name": "x" }')
    const files = await readVersions(config(), deps)
    expect(files[0]!.version).toBeNull()
  })
})

describe('missing Cargo.toml', () => {
  it('readVersions reports null and a mismatch problem', async () => {
    const deps = repo()
    deps.files.delete('src-tauri/Cargo.toml')
    const files = await readVersions(config(), deps)
    expect(files[2]).toEqual({ path: 'src-tauri/Cargo.toml', kind: 'Cargo.toml', version: null })
    expect(versionMismatchProblems(files, '1.0.0')).toEqual([expect.stringContaining('src-tauri/Cargo.toml')])
  })

  it('bump throws without writing or running anything', async () => {
    const deps = repo()
    deps.files.delete('src-tauri/Cargo.toml')
    const before = new Map(deps.files)
    await expect(bump(config(), '1.2.3', deps, { dryRun: false })).rejects.toThrow(/Cannot read src-tauri\/Cargo\.toml/)
    expect(deps.files).toEqual(before)
    expect(deps.calls).toEqual([])
  })
})

describe('versionMismatchProblems', () => {
  it('lists each file with its version', () => {
    const problems = versionMismatchProblems([
      { path: 'package.json', kind: 'package.json', version: '1.0.0' },
      { path: 'src-tauri/tauri.conf.json', kind: 'tauri.conf.json', version: '1.2.3' },
      { path: 'src-tauri/Cargo.toml', kind: 'Cargo.toml', version: null },
    ], '1.2.3')
    expect(problems).toHaveLength(2)
    expect(problems[0]).toContain('package.json')
    expect(problems[0]).toContain('1.0.0')
    expect(problems[1]).toContain('Cargo.toml')
  })

  it('is empty when all match', () => {
    expect(versionMismatchProblems([{ path: 'a', kind: 'package.json', version: '1.2.3' }], '1.2.3')).toEqual([])
  })
})

describe('isSemver', () => {
  it('accepts semver and rejects the rest', () => {
    for (const v of ['1.2.3', '0.0.0', '1.2.3-rc.1', '1.2.3+build.5', '1.2.3-beta.1+x']) expect(isSemver(v)).toBe(true)
    for (const v of ['1.2', 'v1.2.3', '01.2.3', '1.2.3-', '1.2.3.4', '']) expect(isSemver(v)).toBe(false)
  })
})

describe('bump', () => {
  it('rejects non-semver', async () => {
    await expect(bump(config(), '1.2', repo(), { dryRun: false })).rejects.toThrow(/semver|version/i)
    await expect(bump(config(), 'v1.2.3', repo(), { dryRun: false })).rejects.toThrow(/semver|version/i)
  })

  it('does nothing when every file already has the version', async () => {
    const deps = repo('1.2.3')
    const res = await bump(config(), '1.2.3', deps, { dryRun: false })
    expect(res).toEqual({ changed: [], committed: false })
    expect(deps.calls).toEqual([])
  })

  it('writes, runs cargo update and commits', async () => {
    const deps = repo()
    const res = await bump(config(), '1.2.3', deps, { dryRun: false })
    expect(res.committed).toBe(true)
    expect(res.changed).toEqual(['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml'])
    expect(deps.files.get('package.json')).toContain('"version": "1.2.3"')
    expect(deps.files.get('src-tauri/Cargo.toml')).toContain('version = "1.2.3"')
    expect(deps.calls.map(c => [c.cmd, ...c.args])).toEqual([
      ['cargo', 'update', '-p', 'my-app', '--offline'],
      ['git', 'add', '--', 'package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock'],
      ['git', 'commit', '-m', 'chore: release v1.2.3'],
    ])
    expect(deps.calls[0]!.opts?.cwd).toBe('src-tauri')
    expect(JSON.stringify(deps.calls)).not.toContain('Co-Authored-By')
  })

  it('stops without committing when cargo update fails', async () => {
    const deps = repo()
    deps.responses['cargo update'] = { code: 101, stderr: 'no matching package' }
    await expect(bump(config(), '1.2.3', deps, { dryRun: false })).rejects.toThrow(/no matching package/)
    expect(deps.calls.some(c => c.cmd === 'git')).toBe(false)
  })

  it('in dry run writes nothing', async () => {
    const deps = repo()
    const before = new Map(deps.files)
    const res = await bump(config(), '1.2.3', deps, { dryRun: true })
    expect(res).toEqual({ changed: ['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml'], committed: false })
    expect(deps.files).toEqual(before)
    expect(deps.calls).toEqual([])
  })
})

const LOCK = '{\n  "name": "app",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n  "requires": true,\n  "packages": {\n    "": {\n      "name": "app",\n      "version": "1.0.0",\n      "dependencies": {\n        "foo": "^1.0.0"\n      }\n    },\n    "node_modules/foo": {\n      "version": "1.0.0"\n    }\n  }\n}\n'

describe('package-lock.json', () => {
  it('sets the root version and packages[""].version, nothing else', () => {
    const out = setPackageLockVersion(LOCK, '1.2.3')
    expect(out).toBe(LOCK.replace('"version": "1.0.0",\n  "lockfileVersion"', '"version": "1.2.3",\n  "lockfileVersion"')
      .replace('"name": "app",\n      "version": "1.0.0"', '"name": "app",\n      "version": "1.2.3"'))
    expect(JSON.parse(out).packages['node_modules/foo'].version).toBe('1.0.0')
  })

  it('bump updates the package-lock.json next to a bumped package.json and commits it', async () => {
    const deps = repo()
    deps.files.set('package-lock.json', LOCK)
    const res = await bump(config(), '1.2.3', deps, { dryRun: false })
    expect(res.changed).toEqual(['package.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'package-lock.json'])
    const lock = JSON.parse(deps.files.get('package-lock.json')!)
    expect(lock.version).toBe('1.2.3')
    expect(lock.packages[''].version).toBe('1.2.3')
    expect(deps.calls.find(c => c.cmd === 'git' && c.args[0] === 'add')!.args).toContain('package-lock.json')
  })

  it('bump leaves a stale package-lock.json alone (it did not follow package.json)', async () => {
    const deps = repo()
    const stale = LOCK.replaceAll('"version": "1.0.0",\n  "lockfileVersion"', '"version": "0.1.0",\n  "lockfileVersion"')
    deps.files.set('package-lock.json', stale)
    const res = await bump(config(), '1.2.3', deps, { dryRun: false })
    expect(res.changed).not.toContain('package-lock.json')
    expect(deps.files.get('package-lock.json')).toBe(stale)
  })

  it('bump in dry run lists the lockfile but writes nothing', async () => {
    const deps = repo()
    deps.files.set('package-lock.json', LOCK)
    const res = await bump(config(), '1.2.3', deps, { dryRun: true })
    expect(res.changed).toContain('package-lock.json')
    expect(deps.files.get('package-lock.json')).toBe(LOCK)
  })
})
