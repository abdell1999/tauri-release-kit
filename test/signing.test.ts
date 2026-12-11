import { describe, expect, it } from 'vitest'
import { loadSigningEnv, redact } from '../src/signing.js'
import { fakeDeps } from './fakeDeps.js'

const KEY_PATH = '/keys/app.key'
const KEY = Buffer.from('untrusted comment: rsign encrypted secret key\nRWRTY0IySECRETPAYLOADLINE\n').toString('base64')
const PASSWORD = 'hunter2-s3cret'

function setup(opts: { env?: Record<string, string | undefined>; secret?: string; key?: string } = {}) {
  const files = new Map<string, string>([[KEY_PATH, opts.key ?? KEY + '\n']])
  const deps = fakeDeps({ files, env: opts.env ?? {} })
  deps.secret = opts.secret ?? ''
  let prompts = 0
  const original = deps.promptSecret
  deps.promptSecret = async q => { prompts++; return original(q) }
  return { deps, prompts: () => prompts }
}

describe('loadSigningEnv', () => {
  it('uses the env password without prompting', async () => {
    const { deps, prompts } = setup({ env: { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: PASSWORD } })
    const env = await loadSigningEnv(KEY_PATH, deps)
    expect(env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD).toBe(PASSWORD)
    expect(env.TAURI_SIGNING_PRIVATE_KEY).toBe(KEY)
    expect(prompts()).toBe(0)
  })

  it('prompts once when unset', async () => {
    const { deps, prompts } = setup({ secret: PASSWORD })
    const env = await loadSigningEnv(KEY_PATH, deps)
    expect(env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD).toBe(PASSWORD)
    expect(prompts()).toBe(1)
  })

  it('treats an env password set to an empty string as set', async () => {
    const { deps, prompts } = setup({ env: { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' }, secret: PASSWORD })
    const env = await loadSigningEnv(KEY_PATH, deps)
    expect(env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD).toBe('')
    expect(prompts()).toBe(0)
  })

  it('accepts an empty prompted password', async () => {
    const { deps } = setup({ secret: '' })
    const env = await loadSigningEnv(KEY_PATH, deps)
    expect(env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD).toBe('')
  })

  it('password is not in thrown errors', async () => {
    const { deps, prompts } = setup({ env: { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: PASSWORD }, key: '' })
    const err = await loadSigningEnv(KEY_PATH, deps).then(() => null, (e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err!.message).toContain(KEY_PATH)
    expect(err!.message).not.toContain(PASSWORD)
    expect(prompts()).toBe(0)
  })

  it('rejects an unusable key before asking for the password', async () => {
    const { deps, prompts } = setup({ secret: PASSWORD, key: 'this is not a key' })
    await expect(loadSigningEnv(KEY_PATH, deps)).rejects.toThrow(KEY_PATH)
    expect(prompts()).toBe(0)
  })

  it('a read error names the path only', async () => {
    const { deps } = setup({ env: { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: PASSWORD } })
    const err = await loadSigningEnv('/missing.key', deps).then(() => null, (e: Error) => e)
    expect(err!.message).toContain('/missing.key')
    expect(err!.message).not.toContain(PASSWORD)
  })
})

describe('redact', () => {
  const env = { TAURI_SIGNING_PRIVATE_KEY: KEY, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: PASSWORD }

  it('hides both values', () => {
    const out = redact(`key=${KEY} pass=${PASSWORD} again ${PASSWORD}`, env)
    expect(out).toBe('key=*** pass=*** again ***')
  })

  it('hides each line of the decoded-looking key on its own', () => {
    const multi = { TAURI_SIGNING_PRIVATE_KEY: 'LINEONE-abc\nLINETWO-def', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: PASSWORD }
    expect(redact('saw LINETWO-def here', multi)).toBe('saw *** here')
  })

  it('does not touch the text when a value is empty', () => {
    const empty = { TAURI_SIGNING_PRIVATE_KEY: KEY, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '' }
    expect(redact('plain text', empty)).toBe('plain text')
  })

  it('replaces the longer value first', () => {
    const e = { TAURI_SIGNING_PRIVATE_KEY: 'abcdef', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'abc' }
    expect(redact('abcdef abc', e)).toBe('*** ***')
  })
})
