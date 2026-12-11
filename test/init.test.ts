import { describe, expect, it } from 'vitest'
import { parseConfig } from '../src/config.js'
import { initConfig } from '../src/init.js'
import { fakeDeps } from './fakeDeps.js'

describe('initConfig', () => {
  it('init detects apps/desktop/src-tauri and pnpm', async () => {
    const deps = fakeDeps()
    deps.files.set('apps/desktop/src-tauri/tauri.conf.json', JSON.stringify({ productName: 'App', version: '1.0.0' }))
    deps.files.set('apps/desktop/package.json', JSON.stringify({ name: 'desktop', version: '1.0.0', scripts: { 'tauri:build': 'tauri build' } }))
    deps.files.set('package.json', JSON.stringify({ name: 'root', packageManager: 'pnpm@9.12.2' }))
    deps.files.set('pnpm-lock.yaml', '')
    const path = await initConfig(deps, '.')
    expect(path).toBe('tauri-release.config.json')
    const raw = JSON.parse(deps.files.get(path)!)
    expect(raw.tauriConf).toBe('apps/desktop/src-tauri/tauri.conf.json')
    expect(raw.versionFiles).toEqual(['apps/desktop/package.json'])
    expect(raw.build.windows).toBe('pnpm --dir apps/desktop run tauri:build')
    expect(raw.build.linux.packageManager).toBe('pnpm@9.12.2')
    expect(raw.build.linux.command).toBe('pnpm --dir apps/desktop run tauri:build')
    const { problems } = parseConfig(raw, '/home/test')
    expect(problems.join('\n')).toMatch(/publicRepo/)
    expect(problems.join('\n')).toMatch(/signing\.key/)
  })

  it('uses a root tauri build script with npm', async () => {
    const deps = fakeDeps()
    deps.files.set('src-tauri/tauri.conf.json', '{}')
    deps.files.set('package.json', JSON.stringify({ version: '0.1.0', scripts: { build: 'vite build', release: 'tauri build --verbose' } }))
    deps.files.set('package-lock.json', '{}')
    const raw = JSON.parse(deps.files.get(await initConfig(deps, '.'))!)
    expect(raw.tauriConf).toBe('src-tauri/tauri.conf.json')
    expect(raw.build.windows).toBe('npm run release')
    expect(raw.build.linux.packageManager).toBe('npm')
    expect(raw.versionFiles).toEqual(['package.json'])
  })

  it('yarn: --cwd for a subfolder app, no build.linux and a note', async () => {
    const deps = fakeDeps()
    deps.files.set('apps/desktop/src-tauri/tauri.conf.json', '{}')
    deps.files.set('apps/desktop/package.json', JSON.stringify({ scripts: { 'tauri:build': 'tauri build' } }))
    deps.files.set('yarn.lock', '')
    const raw = JSON.parse(deps.files.get(await initConfig(deps, '.'))!)
    expect(raw.build.windows).toBe('yarn --cwd apps/desktop run tauri:build')
    expect(raw.build.linux).toBeUndefined()
    expect(deps.logs.join('\n')).toMatch(/Linux build needs pnpm or npm/)
  })

  it('init refuses to overwrite', async () => {
    const deps = fakeDeps()
    deps.files.set('src-tauri/tauri.conf.json', '{}')
    deps.files.set('tauri-release.config.json', 'mine')
    await expect(initConfig(deps, '.')).rejects.toThrow(/already exists/)
    expect(deps.files.get('tauri-release.config.json')).toBe('mine')
  })

  it('fails when no tauri.conf.json is found', async () => {
    await expect(initConfig(fakeDeps(), '.')).rejects.toThrow(/tauri\.conf\.json/)
  })
})
