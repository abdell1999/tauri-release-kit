import { describe, expect, it } from 'vitest'
import { parseConfig, type ReleaseConfig } from '../src/config.js'
import { describePlan, planPublish, publish, releaseTitle } from '../src/publish.js'
import { fakeDeps, type FakeDeps } from './fakeDeps.js'

const COMMIT = 'a'.repeat(40)
const OTHER = 'b'.repeat(40)
const OUT = 'release-out/v1.2.3'

function config(): ReleaseConfig {
  const { config: c, problems } = parseConfig({ publicRepo: 'o/r', signing: { key: '/k' } }, '/home/test')
  if (!c) throw new Error(problems.join(', '))
  return c
}

const URL = 'https://github.com/o/r/releases/download/v1.2.3'

/** The latest.json `manifest` would write for the installers of setup(). */
function latestJson(over: { version?: string; windowsSig?: string; extra?: Record<string, { signature: string; url: string }> } = {}): string {
  const win = { signature: over.windowsSig ?? 'sig-w', url: `${URL}/My.App_1.2.3_x64-setup.exe` }
  return JSON.stringify({
    version: over.version ?? '1.2.3', notes: '', pub_date: 'd',
    platforms: { 'windows-x86_64': win, 'windows-x86_64-nsis': win, 'linux-x86_64-deb': { signature: 'sig-d', url: `${URL}/my-app_1.2.3_amd64.deb` }, ...over.extra },
  })
}

function setup(over: { buildCommit?: string; head?: string } = {}): FakeDeps {
  const deps = fakeDeps({ confirmAnswer: 'publish' })
  deps.files.set('src-tauri/tauri.conf.json', JSON.stringify({ productName: 'My App' }))
  deps.files.set(`${OUT}/build.json`, JSON.stringify({
    version: '1.2.3', commit: over.buildCommit ?? COMMIT, keyId: 'K', platforms: { windows: ['x'], linux: ['y'] },
  }))
  deps.files.set(`${OUT}/latest.json`, latestJson())
  deps.files.set(`${OUT}/windows/My.App_1.2.3_x64-setup.exe`, 'a')
  deps.files.set(`${OUT}/windows/My.App_1.2.3_x64-setup.exe.sig`, 'sig-w\n')
  deps.files.set(`${OUT}/linux/my-app_1.2.3_amd64.deb`, 'b')
  deps.files.set(`${OUT}/linux/my-app_1.2.3_amd64.deb.sig`, 'sig-d')
  deps.responses['git rev-parse HEAD'] = { stdout: (over.head ?? COMMIT) + '\n' }
  deps.responses['git rev-parse --abbrev-ref HEAD'] = { stdout: 'main\n' }
  deps.responses['git rev-parse -q --verify refs/tags/v1.2.3^{commit}'] = { code: 1 }
  deps.responses['gh release view'] = { code: 1, stderr: 'release not found' }
  return deps
}

async function planOf(deps: FakeDeps, notesFile?: string) {
  const r = await planPublish(config(), '1.2.3', deps, { notesFile })
  if (!r.plan) throw new Error(r.problems.join(', '))
  return r.plan
}

const publishCalls = (deps: FakeDeps) => deps.calls.filter(c => c.args[0] !== 'rev-parse' && c.args[1] !== 'view').map(c => [c.cmd, ...c.args])

describe('planPublish', () => {
  it('collects installers, signatures and latest.json but never build.json', async () => {
    const plan = await planOf(setup())
    expect(plan.tag).toBe('v1.2.3')
    expect(plan.title).toBe('My App v1.2.3')
    expect(plan.branch).toBe('main')
    expect(plan.releaseExists).toBe(false)
    expect(plan.tagExists).toBe(false)
    expect(plan.files).toEqual([
      `${OUT}/windows/My.App_1.2.3_x64-setup.exe`,
      `${OUT}/windows/My.App_1.2.3_x64-setup.exe.sig`,
      `${OUT}/linux/my-app_1.2.3_amd64.deb`,
      `${OUT}/linux/my-app_1.2.3_amd64.deb.sig`,
      `${OUT}/latest.json`,
    ])
  })

  it('stale latest.json stops: a signature differs from the .sig beside the installer', async () => {
    const deps = setup()
    deps.files.set(`${OUT}/latest.json`, latestJson({ windowsSig: 'sig-of-an-older-build' }))
    const r = await planPublish(config(), '1.2.3', deps, {})
    expect(r.plan).toBeUndefined()
    expect(r.problems.join('\n')).toMatch(/latest\.json is stale: run manifest/)
  })

  it('stale latest.json stops: another version, or an installer it does not list', async () => {
    const d1 = setup()
    d1.files.set(`${OUT}/latest.json`, latestJson({ version: '1.2.2' }))
    expect((await planPublish(config(), '1.2.3', d1, {})).problems.join('\n')).toMatch(/latest\.json is stale: run manifest/)
    const d2 = setup()
    const partial = JSON.parse(latestJson())
    delete partial.platforms['linux-x86_64-deb']
    d2.files.set(`${OUT}/latest.json`, JSON.stringify(partial))
    expect((await planPublish(config(), '1.2.3', d2, {})).problems.join('\n')).toMatch(/latest\.json is stale: run manifest/)
  })

  it('accepts merged entries whose installers were published earlier (not here)', async () => {
    const deps = setup()
    deps.files.set(`${OUT}/latest.json`, latestJson({ extra: { 'linux-x86_64-rpm': { signature: 'sig-r', url: `${URL}/my-app-1.2.3-1.x86_64.rpm` } } }))
    expect((await planPublish(config(), '1.2.3', deps, {})).problems).toEqual([])
  })

  it('stops on a branch other than requireBranch', async () => {
    const deps = setup()
    deps.responses['git rev-parse --abbrev-ref HEAD'] = { stdout: 'feature\n' }
    const r = await planPublish(config(), '1.2.3', deps, {})
    expect(r.plan).toBeUndefined()
    expect(r.problems.join('\n')).toMatch(/on branch feature; releases are made from main/)
  })

  it('stops on a detached HEAD', async () => {
    const deps = setup()
    deps.responses['git rev-parse --abbrev-ref HEAD'] = { stdout: 'HEAD\n' }
    const r = await planPublish(config(), '1.2.3', deps, {})
    expect(r.plan).toBeUndefined()
    expect(r.problems.join('\n')).toMatch(/detached/)
  })

  it('uploads only the platforms listed in build.json', async () => {
    const deps = setup()
    deps.files.set(`${OUT}/build.json`, JSON.stringify({ version: '1.2.3', commit: COMMIT, keyId: 'K', platforms: { windows: ['x'] } }))
    const plan = await planOf(deps)
    expect(plan.files.some(f => f.includes('/linux/'))).toBe(false)
    expect(plan.files).toContain(`${OUT}/windows/My.App_1.2.3_x64-setup.exe`)
  })

  it('tag on another commit stops', async () => {
    const deps = setup()
    deps.responses['git rev-parse -q --verify refs/tags/v1.2.3^{commit}'] = { stdout: OTHER + '\n' }
    const r = await planPublish(config(), '1.2.3', deps, {})
    expect(r.plan).toBeUndefined()
    expect(r.problems.join('\n')).toMatch(/tag v1\.2\.3 already exists/)
  })

  it('build.json from another commit stops', async () => {
    const r = await planPublish(config(), '1.2.3', setup({ buildCommit: OTHER }), {})
    expect(r.plan).toBeUndefined()
    expect(r.problems.join('\n')).toMatch(/build again/)
  })

  it('stops without build.json, latest.json or installers, and with a missing notes file', async () => {
    const deps = setup()
    deps.files.delete(`${OUT}/build.json`)
    expect((await planPublish(config(), '1.2.3', deps, {})).problems.join('\n')).toMatch(/build/)
    const d2 = setup()
    d2.files.delete(`${OUT}/latest.json`)
    expect((await planPublish(config(), '1.2.3', d2, {})).problems.join('\n')).toMatch(/manifest/)
    const d3 = setup()
    for (const k of [...d3.files.keys()]) if (/windows|linux/.test(k)) d3.files.delete(k)
    expect((await planPublish(config(), '1.2.3', d3, {})).problems.join('\n')).toMatch(/no installer/)
    const r = await planPublish(config(), '1.2.3', setup(), { notesFile: 'NOTES.md' })
    expect(r.problems.join('\n')).toMatch(/NOTES\.md/)
  })

  it('detects an existing release', async () => {
    const deps = setup()
    deps.responses['gh release view'] = { code: 0, stdout: '{"isDraft":false}\n' }
    const plan = await planOf(deps)
    expect(plan.releaseExists).toBe(true)
    expect(plan.releaseIsDraft).toBe(false)
    expect(deps.calls.find(c => c.cmd === 'gh')?.args).toEqual(['release', 'view', 'v1.2.3', '-R', 'o/r', '--json', 'isDraft'])
  })

  it('detects a draft left by an interrupted create', async () => {
    const deps = setup()
    deps.responses['gh release view'] = { code: 0, stdout: '{"isDraft":true}' }
    const plan = await planOf(deps)
    expect(plan.releaseExists).toBe(true)
    expect(plan.releaseIsDraft).toBe(true)
  })
})

describe('publish', () => {
  it('creates tag, pushes branch and tag atomically, creates release', async () => {
    const deps = setup()
    const plan = await planOf(deps)
    deps.calls.length = 0
    await publish(plan, deps, { yes: false })
    expect(publishCalls(deps)).toEqual([
      ['git', 'tag', '-a', 'v1.2.3', '-m', 'v1.2.3', COMMIT],
      ['git', 'push', '--atomic', 'origin', 'main', 'v1.2.3'],
      ['gh', 'release', 'create', 'v1.2.3', ...plan.files, '-R', 'o/r', '--target', 'main', '--title', 'My App v1.2.3', '--latest', '--generate-notes'],
    ])
  })

  it('uses --notes-file when given, --generate-notes otherwise', async () => {
    const deps = setup()
    deps.files.set('NOTES.md', 'hi')
    const plan = await planOf(deps, 'NOTES.md')
    deps.calls.length = 0
    await publish(plan, deps, { yes: true })
    const create = deps.calls.find(c => c.args[1] === 'create')!.args
    expect(create.slice(-2)).toEqual(['--notes-file', 'NOTES.md'])
    expect(create).not.toContain('--generate-notes')
  })

  it('never passes --prerelease', async () => {
    const deps = setup()
    const plan = await planOf(deps)
    await publish(plan, deps, { yes: true })
    expect(deps.calls.some(c => c.args.includes('--prerelease'))).toBe(false)
  })

  it('rerun with existing release uploads with --clobber', async () => {
    const deps = setup()
    deps.responses['git rev-parse -q --verify refs/tags/v1.2.3^{commit}'] = { stdout: COMMIT + '\n' }
    deps.responses['gh release view'] = { code: 0, stdout: '{"isDraft":false}' }
    const plan = await planOf(deps)
    expect(plan.tagExists).toBe(true)
    deps.calls.length = 0
    await publish(plan, deps, { yes: true })
    expect(publishCalls(deps)).toEqual([
      ['git', 'push', '--atomic', 'origin', 'main', 'v1.2.3'],
      ['gh', 'release', 'upload', 'v1.2.3', ...plan.files, '--clobber', '-R', 'o/r'],
    ])
    expect(deps.logs).toContain('already done: tag v1.2.3')
  })

  it('rerun on a draft release uploads, then publishes the draft as latest', async () => {
    const deps = setup()
    deps.responses['git rev-parse -q --verify refs/tags/v1.2.3^{commit}'] = { stdout: COMMIT + '\n' }
    deps.responses['gh release view'] = { code: 0, stdout: '{"isDraft":true}' }
    const plan = await planOf(deps)
    expect(describePlan(plan).join('\n')).toMatch(/draft/)
    deps.calls.length = 0
    await publish(plan, deps, { yes: true })
    expect(publishCalls(deps)).toEqual([
      ['git', 'push', '--atomic', 'origin', 'main', 'v1.2.3'],
      ['gh', 'release', 'upload', 'v1.2.3', ...plan.files, '--clobber', '-R', 'o/r'],
      ['gh', 'release', 'edit', 'v1.2.3', '-R', 'o/r', '--draft=false', '--latest'],
    ])
  })

  it('declined confirmation changes nothing', async () => {
    const deps = setup()
    deps.confirmAnswer = 'no'
    const plan = await planOf(deps)
    deps.calls.length = 0
    await publish(plan, deps, { yes: false })
    expect(deps.calls).toEqual([])
    expect(deps.logs).toContain('Nothing was published.')
    expect(deps.logs.some(l => l.includes('v1.2.3'))).toBe(true)
  })

  it('throws with the command name and stderr when a command fails', async () => {
    const deps = setup()
    const plan = await planOf(deps)
    deps.responses['git push'] = { code: 1, stderr: 'rejected\nsecond' }
    await expect(publish(plan, deps, { yes: true })).rejects.toThrow(/git push.*rejected/s)
  })
})

describe('describePlan', () => {
  it('lists tag, push, repo, action, files and notes', async () => {
    const plan = await planOf(setup())
    const text = describePlan(plan).join('\n')
    expect(text).toContain('v1.2.3')
    expect(text).toContain('aaaaaaa')
    expect(text).toContain('o/r')
    expect(text).toContain('My.App_1.2.3_x64-setup.exe')
    expect(text).not.toContain('release-out')
    expect(text).toMatch(/generated/)
  })
})

describe('planPublish title', () => {
  it('keeps $ in product names literally', async () => {
    const deps = setup()
    deps.files.set('src-tauri/tauri.conf.json', JSON.stringify({ productName: 'Cash $& App' }))
    expect((await planOf(deps)).title).toBe('Cash $& App v1.2.3')
  })

  it('does not need productName when the title does not use it', async () => {
    const deps = setup()
    deps.files.set('src-tauri/tauri.conf.json', JSON.stringify({}))
    const { config: c } = parseConfig({ publicRepo: 'o/r', signing: { key: '/k' }, releaseTitle: 'v{version}' }, '/home/test')
    const r = await planPublish(c!, '1.2.3', deps, {})
    expect(r.problems).toEqual([])
    expect(r.plan?.title).toBe('v1.2.3')
  })
})

describe('planPublish clean tree', () => {
  it('uncommitted changes stop publish: the build would not match the tagged commit', async () => {
    const deps = setup()
    deps.responses['git diff'] = { stdout: '1\t0\tsrc/main.ts\0' }
    const r = await planPublish(config(), '1.2.3', deps, {})
    expect(r.plan).toBeUndefined()
    expect(r.problems.join('\n')).toContain('uncommitted changes in tracked files (src/main.ts)')
  })
})

describe('releaseTitle', () => {
  it('fills version and productName', async () => {
    const deps = setup()
    expect(await releaseTitle(config(), '1.2.3', deps)).toBe('My App v1.2.3')
  })
})
