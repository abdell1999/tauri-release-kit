import { describe, expect, it } from 'vitest'
import { keyFileProblem, keyIdOf } from '../src/minisign.js'
import { fakeDeps } from './fakeDeps.js'

// Synthetic box: base64("untrusted comment: x\n" + base64("Ed" + 8-byte id + 64 bytes) + "\n").
// Key id bytes are little-endian in the box, minisign prints them reversed.
const ID_BYTES = Buffer.from('FD4EC9E0A2B82837', 'hex')
function box(id: Buffer, tail = 64): string {
  const payload = Buffer.concat([Buffer.from('Ed'), id, Buffer.alloc(tail)]).toString('base64')
  return Buffer.from(`untrusted comment: x\n${payload}\n`).toString('base64')
}
const PUBKEY = box(ID_BYTES, 32)
const SIG = box(ID_BYTES, 64)

describe('keyIdOf', () => {
  it('reads the id of a pubkey and of a .sig', () => {
    expect(keyIdOf(PUBKEY)).toBe('3728B8A2E0C94EFD')
    expect(keyIdOf(SIG)).toBe('3728B8A2E0C94EFD')
    expect(keyIdOf(PUBKEY)).toMatch(/^[0-9A-F]{16}$/)
  })

  it('throws on garbage', () => {
    expect(() => keyIdOf('bm90IGEga2V5')).toThrow(/not a minisign/)
    expect(() => keyIdOf(Buffer.from('untrusted comment: x\nRUQ=\n').toString('base64'))).toThrow(/not a minisign/)
  })
})

describe('keyFileProblem', () => {
  const secret = Buffer.from('untrusted comment: rsign encrypted secret key\nRWRTY0Iy...\n').toString('base64')

  it('flags an empty file', () => {
    expect(keyFileProblem('', 0)).toMatch(/empty/)
  })

  it('flags a file that is not an encrypted minisign secret key', () => {
    const problem = keyFileProblem('SECRET-CONTENT-123', 18)
    expect(problem).toMatch(/not downloaded|not a Tauri signing key/)
    expect(problem).not.toContain('SECRET-CONTENT-123')
  })

  it('accepts a Tauri secret key file', () => {
    expect(keyFileProblem(secret, secret.length)).toBeNull()
  })
})

describe('fakeDeps', () => {
  it('answers run with the longest matching prefix', async () => {
    const deps = fakeDeps({ responses: { git: { stdout: 'short' }, 'git rev-parse': { stdout: 'long' }, 'git rev-parse HEAD': { stdout: 'longest' } } })
    expect((await deps.run('git', ['rev-parse', 'HEAD'])).stdout).toBe('longest')
    expect((await deps.run('git', ['rev-parse', 'main'])).stdout).toBe('long')
    expect((await deps.run('git', ['status'])).stdout).toBe('short')
    expect(await deps.run('gh', ['x'])).toEqual({ code: 0, stdout: '', stderr: '' })
    expect(deps.calls).toHaveLength(4)
  })
})

describe('fakeDeps overrides', () => {
  it('uses a files override for readFile, exists and fetchText', async () => {
    const deps = fakeDeps({ files: new Map([['/a.txt', 'hi'], ['https://x/y', 'body']]) })
    expect(await deps.readFile('/a.txt')).toBe('hi')
    expect(await deps.exists('/a.txt')).toBe(true)
    expect(await deps.fetchText('https://x/y')).toBe('body')
  })
})
