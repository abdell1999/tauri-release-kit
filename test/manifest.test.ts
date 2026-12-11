import { describe, expect, it } from 'vitest'
import {
  assetNameFor,
  buildLatestJson,
  collectAssets,
  isBuildOf,
  mergeLatestJson,
  placeholderPubkeyProblem,
  platformKeysFor,
  wrongKeyAssets,
  type LatestJson,
} from '../src/manifest.js'
import { keyIdOf } from '../src/minisign.js'

const BASE = 'https://github.com/o/r/releases/download/v1.0.0'

function box(id: Buffer, tail = 64): string {
  const payload = Buffer.concat([Buffer.from('Ed'), id, Buffer.alloc(tail)]).toString('base64')
  return Buffer.from(`untrusted comment: x\n${payload}\n`).toString('base64')
}
const SIG_A = box(Buffer.from('FD4EC9E0A2B82837', 'hex'))
const SIG_B = box(Buffer.alloc(8, 1))
const KEY_A = keyIdOf(SIG_A)

describe('platformKeysFor', () => {
  it.each([
    ['App_1.0.0_x64-setup.exe', ['windows-x86_64', 'windows-x86_64-nsis']],
    ['App_1.0.0_x64_en-US.msi', ['windows-x86_64-msi']],
    ['App_1.0.0_amd64.AppImage', ['linux-x86_64', 'linux-x86_64-appimage']],
    ['App_1.0.0_amd64.deb', ['linux-x86_64-deb']],
    ['App-1.0.0-1.x86_64.rpm', ['linux-x86_64-rpm']],
    ['App_1.0.0_x64-setup.exe.sig', []],
    ['notes.md', []],
  ])('maps %s', (fileName, keys) => {
    expect(platformKeysFor(fileName)).toEqual(keys)
  })
})

describe('assetNameFor', () => {
  it('turns spaces into dots like GitHub', () => {
    expect(assetNameFor('ABR Viewer_1.0.11_x64-setup.exe')).toBe('ABR.Viewer_1.0.11_x64-setup.exe')
  })
})

describe('isBuildOf', () => {
  it('matches the names Tauri produces', () => {
    for (const name of [
      'Name_1.2.0_x64-setup.exe',
      'Name_1.2.0_x64_en-US.msi',
      'Name_1.2.0_amd64.AppImage',
      'App_1.2.0_amd64.deb',
      'App-1.2.0-1.x86_64.rpm',
    ]) {
      expect(isBuildOf(name, '1.2.0')).toBe(true)
    }
  })
  it('rejects other versions, including longer ones that start the same', () => {
    expect(isBuildOf('App_1.2.10_x64.msi', '1.2.1')).toBe(false)
    expect(isBuildOf('App_1.2.90_x64-setup.exe', '1.2.9')).toBe(false)
    expect(isBuildOf('App_1.2.8_x64-setup.exe', '1.2.9')).toBe(false)
    expect(isBuildOf('App_1x2x0_x64-setup.exe', '1.2.0')).toBe(false)
  })
})

describe('buildLatestJson', () => {
  it('lists every key of every installer with its signature and url', () => {
    const json = buildLatestJson({
      version: '1.0.0',
      notes: 'First',
      pubDate: '2026-12-01T10:00:00.000Z',
      baseUrl: BASE,
      assets: [
        { platformKeys: ['windows-x86_64', 'windows-x86_64-nsis'], fileName: 'App_1.0.0_x64-setup.exe', path: '/b/a', signature: 'SIG-EXE' },
        { platformKeys: ['linux-x86_64-deb'], fileName: 'App_1.0.0_amd64.deb', path: '/b/b', signature: 'SIG-DEB' },
      ],
    })
    expect(json).toEqual({
      version: '1.0.0',
      notes: 'First',
      pub_date: '2026-12-01T10:00:00.000Z',
      platforms: {
        'windows-x86_64': { signature: 'SIG-EXE', url: `${BASE}/App_1.0.0_x64-setup.exe` },
        'windows-x86_64-nsis': { signature: 'SIG-EXE', url: `${BASE}/App_1.0.0_x64-setup.exe` },
        'linux-x86_64-deb': { signature: 'SIG-DEB', url: `${BASE}/App_1.0.0_amd64.deb` },
      },
    })
  })

  it('asset URL replaces spaces with dots', () => {
    const json = buildLatestJson({
      version: '1.0.11',
      notes: '',
      pubDate: 'd',
      baseUrl: 'https://github.com/o/r/releases/download/v1.0.11',
      assets: [{ platformKeys: ['windows-x86_64'], fileName: 'ABR Viewer_1.0.11_x64-setup.exe', path: 'p', signature: 'S' }],
    })
    expect(json.platforms['windows-x86_64']?.url.endsWith('/ABR.Viewer_1.0.11_x64-setup.exe')).toBe(true)
  })
})

describe('collectAssets', () => {
  const sigs: Record<string, string> = {
    '/b/nsis/App_1.0.0_x64-setup.exe.sig': 'SIG-EXE\n',
    '/b/msi/App_1.0.0_x64_en-US.msi.sig': 'SIG-MSI',
  }
  const readSig = (p: string) => sigs[p] ?? null

  it('pairs each installer with its trimmed signature, keeps its path and skips other files', () => {
    const { assets, problems } = collectAssets(
      ['/b/nsis/App_1.0.0_x64-setup.exe', '/b/nsis/App_1.0.0_x64-setup.exe.sig', '/b/msi/App_1.0.0_x64_en-US.msi', '/b/notes.md'],
      readSig,
      '1.0.0',
    )
    expect(problems).toEqual([])
    expect(assets).toEqual([
      { platformKeys: ['windows-x86_64', 'windows-x86_64-nsis'], fileName: 'App_1.0.0_x64-setup.exe', path: '/b/nsis/App_1.0.0_x64-setup.exe', signature: 'SIG-EXE' },
      { platformKeys: ['windows-x86_64-msi'], fileName: 'App_1.0.0_x64_en-US.msi', path: '/b/msi/App_1.0.0_x64_en-US.msi', signature: 'SIG-MSI' },
    ])
  })

  it('handles Windows paths', () => {
    const { assets } = collectAssets(['C:\\b\\App_1.0.0_x64-setup.exe'], () => 'S', '1.0.0')
    expect(assets[0]?.fileName).toBe('App_1.0.0_x64-setup.exe')
  })

  it('missing .sig is a problem naming the file', () => {
    const { assets, problems } = collectAssets(['/b/App_1.0.0_amd64.AppImage'], readSig, '1.0.0')
    expect(assets).toEqual([])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/missing signature/)
    expect(problems[0]).toContain('App_1.0.0_amd64.AppImage.sig')
  })

  it('no installers is a problem', () => {
    const { problems } = collectAssets(['/b/notes.md'], readSig, '1.0.0')
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/no installers/)
  })

  it('ignores installers of other versions', () => {
    const { assets, problems } = collectAssets(
      ['/b/App_1.0.10_x64-setup.exe', '/b/App_1.0.11_x64-setup.exe', '/b/App-1.0.10-1.x86_64.rpm', '/b/App-1.0.11-1.x86_64.rpm'],
      () => 'S',
      '1.0.11',
    )
    expect(problems).toEqual([])
    expect(assets.map((a) => a.fileName)).toEqual(['App_1.0.11_x64-setup.exe', 'App-1.0.11-1.x86_64.rpm'])
  })

  it('duplicate platform is a problem', () => {
    const { assets, problems } = collectAssets(['/a/App_1.0.0_x64-setup.exe', '/b/App_1.0.0_x64-setup.exe'], () => 'S', '1.0.0')
    expect(assets).toHaveLength(1)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatch(/two installers for windows-x86_64/)
  })
})

describe('wrongKeyAssets', () => {
  const asset = (fileName: string, signature: string) => ({ platformKeys: [], fileName, path: fileName, signature })

  it('accepts signatures made with the expected key', () => {
    expect(wrongKeyAssets([asset('a.msi', SIG_A)], KEY_A)).toEqual([])
  })

  it('lists signatures made with another key or that cannot be read', () => {
    expect(wrongKeyAssets([asset('a.msi', SIG_B), asset('b.exe', 'garbage'), asset('c.deb', SIG_A)], KEY_A)).toEqual(['a.msi', 'b.exe'])
  })
})

describe('mergeLatestJson', () => {
  const make = (version: string, platforms: LatestJson['platforms']): LatestJson => ({ version, notes: 'n', pub_date: 'd', platforms })
  const entry = (s: string) => ({ signature: s, url: `u-${s}` })

  it('keeps previous platforms of the same version and drops another version\'s', () => {
    const same = mergeLatestJson(make('1.0.0', { a: entry('old'), b: entry('b') }), make('1.0.0', { a: entry('new'), c: entry('c') }))
    expect(same.platforms).toEqual({ a: entry('new'), b: entry('b'), c: entry('c') })
    const other = mergeLatestJson(make('0.9.0', { b: entry('b') }), make('1.0.0', { a: entry('a') }))
    expect(other.platforms).toEqual({ a: entry('a') })
  })

  it('keeps the previous notes when the new manifest has none', () => {
    const empty = { ...make('1.0.0', { a: entry('a') }), notes: '' }
    expect(mergeLatestJson(make('1.0.0', {}), empty).notes).toBe('n')
    expect(mergeLatestJson(make('1.0.0', {}), { ...empty, notes: 'new' }).notes).toBe('new')
  })

  it('returns the new manifest when there is no previous one', () => {
    const next = make('1.0.0', { a: entry('a') })
    expect(mergeLatestJson(null, next)).toEqual(next)
  })
})

describe('placeholderPubkeyProblem', () => {
  it('placeholder and missing pubkey are problems', () => {
    expect(placeholderPubkeyProblem(undefined)).toMatch(/missing/)
    expect(placeholderPubkeyProblem('')).toMatch(/missing/)
    expect(placeholderPubkeyProblem('REPLACE_WITH_UPDATER_PUBLIC_KEY')).toMatch(/placeholder/)
  })

  it('does not name a specific key file', () => {
    expect(placeholderPubkeyProblem('REPLACE_WITH_UPDATER_PUBLIC_KEY')).not.toMatch(/abrgit/i)
  })

  it('accepts a real key', () => {
    expect(placeholderPubkeyProblem(SIG_A)).toBeNull()
  })
})
