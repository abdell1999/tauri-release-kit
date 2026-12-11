import { describe, expect, it } from 'vitest'
import { parseConfig } from '../src/config'

const base = { publicRepo: 'a/b-public', signing: { key: '~/.tauri/k.key' } }

describe('parseConfig', () => {
  it('applies defaults', () => {
    const r = parseConfig(base, '/home/u')
    expect(r.problems).toEqual([])
    expect(r.config?.releaseTarget).toBe('main')
    expect(r.config?.signing.key).toBe('/home/u/.tauri/k.key')
    expect(r.config?.tauriConf).toBe('src-tauri/tauri.conf.json')
    expect(r.config?.releaseTitle).toBe('{productName} v{version}')
    expect(r.config?.requireBranch).toBe('main')
    expect(r.config?.requireInSyncWithRemote).toBe(true)
    expect(r.config?.versionFiles).toEqual(['package.json'])
    expect(r.config?.preflight).toEqual([])
    expect(r.config?.env).toEqual({})
  })

  it('applies linux defaults', () => {
    const r = parseConfig({ ...base, build: { linux: { command: 'npm run tauri build' } } }, '/h')
    expect(r.problems).toEqual([])
    expect(r.config?.build.linux).toEqual({
      command: 'npm run tauri build', packageManager: 'npm', node: '22', rust: 'stable', aptPackages: [], env: [],
    })
  })

  it('requires publicRepo and signing.key', () => {
    const { problems } = parseConfig({}, '/h')
    expect(problems.some((p) => p.includes('publicRepo'))).toBe(true)
    expect(problems.some((p) => p.includes('signing.key'))).toBe(true)
  })

  it('rejects publicRepo without owner/name', () => {
    const { problems } = parseConfig({ ...base, publicRepo: 'abr' }, '/h')
    expect(problems.some((p) => p.includes('owner/name'))).toBe(true)
  })

  it('rejects unknown keys', () => {
    const { problems } = parseConfig({ ...base, publicrepo: 'x' }, '/h')
    expect(problems.some((p) => p.includes('publicrepo'))).toBe(true)
  })

  it('linux.env holds names only', () => {
    const r = parseConfig({ ...base, build: { linux: { command: 'x', env: ['A=1'] } } }, '/h')
    expect(r.problems.some((p) => p.includes('names only'))).toBe(true)
  })

  it('rejects non-object input', () => {
    expect(parseConfig(null, '/h').problems.length).toBeGreaterThan(0)
  })
})

describe('parseConfig TODO placeholders', () => {
  it('rejects the TODO values written by init', () => {
    const { problems } = parseConfig({ publicRepo: 'TODO: owner/name', signing: { key: 'TODO: path to the key' } }, '/h')
    expect(problems.some((p) => p.includes('publicRepo'))).toBe(true)
    expect(problems.some((p) => p.includes('signing.key'))).toBe(true)
  })
})

describe('parseConfig build.linux.packageManager', () => {
  it('accepts pnpm and npm, with or without a version', () => {
    for (const pm of ['pnpm', 'pnpm@9.12.2', 'npm', 'npm@10.8.0']) {
      expect(parseConfig({ ...base, build: { linux: { command: 'x', packageManager: pm } } }, '/h').problems).toEqual([])
    }
  })
  it('rejects what the container script cannot install', () => {
    for (const pm of ['yarn', 'yarn@4.1.0', 'bun', 'pnpmx']) {
      const { problems } = parseConfig({ ...base, build: { linux: { command: 'x', packageManager: pm } } }, '/h')
      expect(problems.join('\n')).toContain('build.linux.packageManager')
    }
  })
})
