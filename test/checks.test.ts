import { describe, expect, it } from 'vitest'
import { parseConfig } from '../src/config.js'
import type { ReleaseConfig } from '../src/config.js'
import { repoChecks, tagProblem, versionChecks } from '../src/checks.js'
import type { CheckOptions } from '../src/checks.js'
import { fakeDeps } from './fakeDeps.js'

function config(extra: Record<string, unknown> = {}): ReleaseConfig {
  const { config } = parseConfig({ publicRepo: 'me/app', signing: { key: '/keys/app.key' }, ...extra }, '/home/test')
  return config!
}

const KEY = Buffer.from('untrusted comment: rsign encrypted secret key\nRWRTY0Iy\n').toString('base64')
const opts: CheckOptions = { linux: true, publish: true, keyPath: '/keys/app.key' }

function repo() {
  const deps = fakeDeps()
  deps.files.set('/keys/app.key', KEY)
  deps.files.set('/keys/app.key.pub', 'pub')
  deps.files.set('src-tauri/tauri.conf.json', JSON.stringify({ plugins: { updater: { pubkey: 'REALKEY' } } }))
  deps.responses = {
    'git rev-parse --abbrev-ref HEAD': { stdout: 'main\n' },
    'git rev-parse HEAD': { stdout: 'aaaaaaa1111\n' },
    'git rev-parse @{u}': { stdout: 'aaaaaaa1111\n' },
  }
  return deps
}

describe('repoChecks', () => {
  it('all good returns no problems', async () => {
    expect(await repoChecks(config(), repo(), opts)).toEqual([])
  })

  it('wrong branch', async () => {
    const deps = repo()
    deps.responses['git rev-parse --abbrev-ref HEAD'] = { stdout: 'dev\n' }
    expect(await repoChecks(config(), deps, opts)).toEqual(['you are on branch dev; releases are made from main'])
  })

  it('not a git repo returns only that problem', async () => {
    const deps = repo()
    deps.responses['git rev-parse --abbrev-ref HEAD'] = { code: 128, stderr: 'fatal: not a git repository' }
    deps.responses['docker info'] = { code: 1 }
    expect(await repoChecks(config(), deps, opts)).toEqual(['this folder is not a git repository'])
  })

  it('uncommitted tracked changes', async () => {
    const deps = repo()
    deps.responses['git status --porcelain --untracked-files=no'] = { stdout: ' M src/a.ts\n' }
    expect(await repoChecks(config(), deps, opts)).toEqual(['uncommitted changes in tracked files: commit or stash them first'])
  })

  it('local differs from upstream', async () => {
    const deps = repo()
    deps.responses['git rev-parse @{u}'] = { stdout: 'bbbbbbb2222\n' }
    expect(await repoChecks(config(), deps, opts)).toEqual(['your branch is not in sync with its remote: pull or push first'])
  })

  it('no upstream', async () => {
    const deps = repo()
    deps.responses['git rev-parse @{u}'] = { code: 128, stderr: 'fatal: no upstream' }
    expect(await repoChecks(config(), deps, opts)).toEqual(['the branch has no upstream: run git push -u origin <branch>'])
  })

  it('fetch fails', async () => {
    const deps = repo()
    deps.responses['git fetch'] = { code: 1, stderr: 'fatal: unable to access\nmore' }
    expect(await repoChecks(config(), deps, opts)).toEqual(['could not fetch from the remote: fatal: unable to access'])
  })

  it('skips remote sync when requireInSyncWithRemote is false', async () => {
    const deps = repo()
    deps.responses['git rev-parse @{u}'] = { stdout: 'bbbbbbb2222\n' }
    expect(await repoChecks(config({ requireInSyncWithRemote: false }), deps, opts)).toEqual([])
    expect(deps.calls.some(c => c.args[0] === 'fetch')).toBe(false)
  })

  it('docker not running, unless linux is skipped', async () => {
    const deps = repo()
    deps.responses['docker info'] = { code: 1 }
    expect(await repoChecks(config(), deps, opts)).toEqual(['Docker is not running (or pass --skip-linux)'])
    expect(await repoChecks(config(), deps, { ...opts, linux: false })).toEqual([])
  })

  it('gh not signed in, unless not publishing', async () => {
    const deps = repo()
    deps.responses['gh auth status'] = { code: 1 }
    expect(await repoChecks(config(), deps, opts)).toEqual(['GitHub CLI is not signed in: run gh auth login'])
    expect(await repoChecks(config(), deps, { ...opts, publish: false })).toEqual([])
  })

  it('key file missing', async () => {
    const deps = repo()
    deps.files.delete('/keys/app.key')
    expect(await repoChecks(config(), deps, opts)).toEqual(['signing key file not found: /keys/app.key'])
  })

  it('key file wrong kind, without leaking content', async () => {
    const deps = repo()
    deps.files.set('/keys/app.key', 'SECRETCONTENT')
    const problems = await repoChecks(config(), deps, opts)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/not a Tauri signing key/)
    expect(problems[0]).not.toContain('SECRETCONTENT')
  })

  it('public key file missing', async () => {
    const deps = repo()
    deps.files.delete('/keys/app.key.pub')
    expect(await repoChecks(config(), deps, opts)).toEqual(['public key file not found: /keys/app.key.pub'])
  })

  it('placeholder pubkey', async () => {
    const deps = repo()
    deps.files.set('src-tauri/tauri.conf.json', JSON.stringify({ plugins: { updater: { pubkey: 'REPLACE_WITH_UPDATER_PUBLIC_KEY' } } }))
    const problems = await repoChecks(config(), deps, opts)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/placeholder/)
  })

  it('unreadable tauri.conf.json', async () => {
    const deps = repo()
    deps.files.set('src-tauri/tauri.conf.json', '{ nope')
    const problems = await repoChecks(config(), deps, opts)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/could not read src-tauri\/tauri\.conf\.json/)
  })

  it('collects several problems', async () => {
    const deps = repo()
    deps.responses['docker info'] = { code: 1 }
    deps.responses['gh auth status'] = { code: 1 }
    expect(await repoChecks(config(), deps, opts)).toHaveLength(2)
  })
})

describe('versionChecks', () => {
  it('reports files that do not match the version', async () => {
    const deps = fakeDeps()
    deps.files.set('package.json', '{ "version": "1.0.0" }')
    deps.files.set('src-tauri/tauri.conf.json', '{ "version": "1.0.0" }')
    deps.files.set('src-tauri/Cargo.toml', '[package]\nname = "a"\nversion = "1.0.0"\n')
    expect(await versionChecks(config(), deps, '1.0.0')).toEqual([])
    expect((await versionChecks(config(), deps, '1.1.0')).length).toBeGreaterThan(0)
  })
})

describe('tagProblem', () => {
  const TAG = 'git rev-parse -q --verify refs/tags/v1.0.0^{commit}'

  it('no tag is fine', async () => {
    const deps = fakeDeps()
    deps.responses[TAG] = { code: 1 }
    expect(await tagProblem(deps, '1.0.0', 'aaaaaaa1111')).toBeNull()
  })

  it('tag on the same commit is fine', async () => {
    const deps = fakeDeps()
    deps.responses[TAG] = { stdout: 'aaaaaaa1111\n' }
    expect(await tagProblem(deps, '1.0.0', 'aaaaaaa1111')).toBeNull()
  })

  it('tag on a different commit is a problem naming both', async () => {
    const deps = fakeDeps()
    deps.responses[TAG] = { stdout: 'bbbbbbb2222\n' }
    const p = await tagProblem(deps, '1.0.0', 'aaaaaaa1111')
    expect(p).toContain('v1.0.0')
    expect(p).toContain('bbbbbbb')
    expect(p).toContain('aaaaaaa')
  })
})
