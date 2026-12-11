import { describe, expect, it } from 'vitest'
import { checkKeyRule } from '../src/keyRule.js'
import { fakeDeps } from './fakeDeps.js'

// Synthetic minisign pubkeys with three different key ids (same layout as minisign.test.ts).
function box(idHex: string): string {
  const payload = Buffer.concat([Buffer.from('Ed'), Buffer.from(idHex, 'hex'), Buffer.alloc(32)]).toString('base64')
  return Buffer.from(`untrusted comment: x\n${payload}\n`).toString('base64')
}
const OLD = box('0102030405060708') // id 0807060504030201
const NEW = box('1112131415161718') // id 1817161514131211
const OTHER = box('2122232425262728') // id 2827262524232221
const ID_OLD = '0807060504030201'
const ID_NEW = '1817161514131211'

const REPO = 'me/app-public'
const LATEST = `https://github.com/${REPO}/releases/latest/download/latest.json`
const CONF = 'src-tauri/tauri.conf.json'

function conf(pubkey: string): string {
  return JSON.stringify({ plugins: { updater: { pubkey } } })
}

function setup(opts: { latest?: string; show?: { code: number; stdout?: string; stderr?: string }; fetchTags?: { code: number; stderr?: string } }) {
  const files = new Map<string, string>()
  if (opts.latest !== undefined) files.set(LATEST, opts.latest)
  const deps = fakeDeps({ files })
  if (opts.show) deps.responses['git show'] = opts.show
  if (opts.fetchTags) deps.responses['git fetch --tags'] = opts.fetchTags
  return deps
}

const base = { publicRepo: REPO, tauriConfPath: CONF }

describe('checkKeyRule', () => {
  it('first release compares with the current config', async () => {
    const deps = setup({})
    const ok = await checkKeyRule({ ...base, currentPubkey: NEW, signingPubkey: NEW }, deps)
    expect(ok).toEqual({ ok: true, rotation: false, previousVersion: null, expectedKeyId: ID_NEW })
    expect(deps.calls).toHaveLength(0)
    const bad = await checkKeyRule({ ...base, currentPubkey: NEW, signingPubkey: OLD }, deps)
    expect(bad.ok).toBe(false)
  })

  it('same key as previous release is ok, no rotation', async () => {
    const deps = setup({ latest: JSON.stringify({ version: '1.2.0' }), show: { code: 0, stdout: conf(OLD) } })
    const r = await checkKeyRule({ ...base, currentPubkey: OLD, signingPubkey: OLD }, deps)
    expect(r).toEqual({ ok: true, rotation: false, previousVersion: '1.2.0', expectedKeyId: ID_OLD })
    expect(deps.calls.map(c => [c.cmd, ...c.args].join(' '))).toEqual(['git fetch --tags', `git show v1.2.0:${CONF}`])
  })

  it('signing with a key other than the previous release\'s is refused', async () => {
    const deps = setup({ latest: JSON.stringify({ version: '1.2.0' }), show: { code: 0, stdout: conf(OLD) } })
    const r = await checkKeyRule({ ...base, currentPubkey: OLD, signingPubkey: OTHER }, deps)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.problem).toContain('2827262524232221')
    expect(r.problem).toContain(ID_OLD)
    expect(r.problem).toContain('v1.2.0')
    expect(r.problem).toContain('--key')
    expect(r.problem).not.toContain(OLD)
  })

  it('transitional release: old key, new pubkey in config → ok with rotation notice', async () => {
    const deps = setup({ latest: JSON.stringify({ version: '1.2.0' }), show: { code: 0, stdout: conf(OLD) } })
    const r = await checkKeyRule({ ...base, currentPubkey: NEW, signingPubkey: OLD }, deps)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.rotation).toBe(true)
    expect(r.expectedKeyId).toBe(ID_OLD)
    expect(r.previousVersion).toBe('1.2.0')
    expect(r.notice).toMatch(/old key/)
    expect(r.notice).toContain('--key')
  })

  it('stops when previous tag is missing', async () => {
    const deps = setup({ latest: JSON.stringify({ version: '1.2.0' }), show: { code: 128, stderr: 'fatal: invalid object name v1.2.0' } })
    const r = await checkKeyRule({ ...base, currentPubkey: NEW, signingPubkey: NEW }, deps)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.problem).toContain('--previous-ref')
    expect(r.problem).toContain('v1.2.0')
  })

  it('adding a platform to a published rotation release asks for --previous-ref', async () => {
    // v1.2.0 is already the published latest and carries the new key; it is signed with the old one.
    const deps = setup({ latest: JSON.stringify({ version: '1.2.0' }), show: { code: 0, stdout: conf(NEW) } })
    const r = await checkKeyRule({ ...base, currentPubkey: NEW, signingPubkey: OLD, version: '1.2.0' }, deps)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.problem).toContain('v1.2.0 is already published')
    expect(r.problem).toContain('--previous-ref')
    deps.responses[`git show v1.1.0:${CONF}`] = { stdout: conf(OLD) }
    const fixed = await checkKeyRule({ ...base, currentPubkey: NEW, signingPubkey: OLD, version: '1.2.0', previousRef: 'v1.1.0' }, deps)
    expect(fixed).toMatchObject({ ok: true, rotation: true, expectedKeyId: ID_OLD })
  })

  it('reads a tauri.conf.json with a UTF-8 BOM at the previous tag', async () => {
    const deps = setup({ latest: JSON.stringify({ version: '1.2.0' }), show: { code: 0, stdout: '\uFEFF' + conf(OLD) } })
    expect(await checkKeyRule({ ...base, currentPubkey: OLD, signingPubkey: OLD }, deps)).toMatchObject({ ok: true })
  })

  it('--previous-ref is used instead of v<version>', async () => {
    const deps = setup({ latest: JSON.stringify({ version: '1.2.0' }), show: { code: 0, stdout: conf(OLD) } })
    const r = await checkKeyRule({ ...base, currentPubkey: OLD, signingPubkey: OLD, previousRef: 'abc1234' }, deps)
    expect(r.ok).toBe(true)
    const cmds = deps.calls.map(c => [c.cmd, ...c.args].join(' '))
    expect(cmds).toContain(`git show abc1234:${CONF}`)
    expect(cmds.join('\n')).not.toContain('v1.2.0:')
  })

  it('fails clearly when latest.json cannot be read or parsed', async () => {
    const notJson = await checkKeyRule({ ...base, currentPubkey: OLD, signingPubkey: OLD }, setup({ latest: 'nope' }))
    expect(notJson.ok).toBe(false)
    if (!notJson.ok) expect(notJson.problem).toContain(LATEST)
    const noVersion = await checkKeyRule({ ...base, currentPubkey: OLD, signingPubkey: OLD }, setup({ latest: '{"version":3}' }))
    expect(noVersion.ok).toBe(false)
    if (!noVersion.ok) expect(noVersion.problem).toContain(LATEST)
    const deps = setup({})
    deps.fetchText = async () => { throw new Error('boom') }
    const thrown = await checkKeyRule({ ...base, currentPubkey: OLD, signingPubkey: OLD }, deps)
    expect(thrown).toEqual({ ok: false, problem: 'could not read the published latest.json: boom' })
  })

  it('fails when git fetch --tags fails', async () => {
    const deps = setup({ latest: JSON.stringify({ version: '1.2.0' }), fetchTags: { code: 1, stderr: 'no network' } })
    const r = await checkKeyRule({ ...base, currentPubkey: OLD, signingPubkey: OLD }, deps)
    expect(r.ok).toBe(false)
  })

  it('names the unreadable key without printing key material', async () => {
    const garbage = Buffer.from('secret-garbage-text').toString('base64')
    const cur = await checkKeyRule({ ...base, currentPubkey: garbage, signingPubkey: OLD }, setup({}))
    expect(cur.ok).toBe(false)
    if (!cur.ok) { expect(cur.problem).toMatch(/pubkey in .*tauri\.conf\.json|config/i); expect(cur.problem).not.toContain(garbage) }
    const sign = await checkKeyRule({ ...base, currentPubkey: OLD, signingPubkey: garbage }, setup({}))
    expect(sign.ok).toBe(false)
    if (!sign.ok) { expect(sign.problem).toMatch(/signing/i); expect(sign.problem).not.toContain(garbage) }
    const oldConf = (stdout: string) => setup({ latest: JSON.stringify({ version: '1.2.0' }), show: { code: 0, stdout } })
    for (const stdout of [conf(garbage), JSON.stringify({ plugins: {} }), conf(''), 'not json']) {
      const r = await checkKeyRule({ ...base, currentPubkey: OLD, signingPubkey: OLD }, oldConf(stdout))
      expect(r.ok).toBe(false)
      if (!r.ok) { expect(r.problem).toContain('v1.2.0'); expect(r.problem).not.toContain(garbage) }
    }
  })
})
