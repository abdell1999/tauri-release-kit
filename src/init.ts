import { posix, relative } from 'node:path'
import { CONFIG_FILE } from './config.js'
import type { Deps } from './deps.js'
import { parseJson } from './json.js'

// posix join: forward slashes work on Windows too and keep paths comparable.
const join = posix.join
const slash = (p: string): string => p.replaceAll('\\', '/')
const APP_CONF = /^apps\/[^/]+\/src-tauri\/tauri\.conf\.json$/

async function readJson(deps: Deps, path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = parseJson(await deps.readFile(path))
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** `src-tauri/tauri.conf.json`, else the first `apps/<name>/src-tauri/tauri.conf.json` (relative, forward slashes). */
async function findTauriConf(deps: Deps, cwd: string): Promise<string> {
  if (await deps.exists(join(cwd, 'src-tauri/tauri.conf.json'))) return 'src-tauri/tauri.conf.json'
  // Tracked files first: walking apps/ would go through node_modules and target folders.
  const tracked = await deps.run('git', ['ls-files', '--', 'apps/*/src-tauri/tauri.conf.json'], { cwd })
  let found = tracked.code === 0 ? tracked.stdout.split(/\r?\n/).map(slash).filter(p => APP_CONF.test(p)) : []
  if (found.length === 0) {
    try {
      found = (await deps.listFiles(join(cwd, 'apps'))).map(p => slash(relative(cwd, p))).filter(p => APP_CONF.test(p))
    } catch {
      found = []
    }
  }
  found.sort()
  if (found.length === 0) throw new Error('no src-tauri/tauri.conf.json or apps/*/src-tauri/tauri.conf.json found here: run init at the root of the app repo')
  return found[0]!
}

async function detectPackageManager(deps: Deps, cwd: string, rootPkg: Record<string, unknown> | null): Promise<{ name: string; spec: string }> {
  const locks: Array<[string, string]> = [
    ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm'],
  ]
  let name = 'npm'
  for (const [file, pm] of locks) {
    if (await deps.exists(join(cwd, file))) { name = pm; break }
  }
  // "pnpm@9.12.2" pins the version corepack installs in the Linux image.
  const declared = rootPkg?.packageManager
  const spec = typeof declared === 'string' && declared.startsWith(`${name}@`) ? declared : name
  return { name, spec }
}

/** Name of a script that runs `tauri build`, preferring `tauri:build`. */
function buildScript(pkg: Record<string, unknown> | null): string | null {
  const scripts = pkg?.scripts
  if (typeof scripts !== 'object' || scripts === null) return null
  const entries = Object.entries(scripts as Record<string, unknown>)
  if (entries.some(([name]) => name === 'tauri:build')) return 'tauri:build'
  return entries.find(([, cmd]) => typeof cmd === 'string' && /\btauri build\b/.test(cmd))?.[0] ?? null
}

function buildCommand(pm: string, appDir: string, rootPkg: Record<string, unknown> | null, appPkg: Record<string, unknown> | null): string {
  const rootScript = buildScript(rootPkg)
  if (rootScript) return `${pm} run ${rootScript}`
  const appScript = appDir === '.' ? null : buildScript(appPkg)
  if (appScript) {
    const dirFlag = pm === 'npm' ? '--prefix' : pm === 'pnpm' ? '--dir' : '--cwd'
    return `${pm} ${dirFlag} ${appDir} run ${appScript}`
  }
  return `${pm === 'npm' ? 'npx' : pm} tauri build`
}

/** Writes a starter tauri-release.config.json; never overwrites one. Returns the path written. */
export async function initConfig(deps: Deps, cwd: string): Promise<string> {
  const path = join(cwd, CONFIG_FILE)
  if (await deps.exists(path)) throw new Error(`${CONFIG_FILE} already exists: edit it instead (init never overwrites it)`)

  const tauriConf = await findTauriConf(deps, cwd)
  const appDir = tauriConf.split('/').slice(0, -2).join('/') || '.'
  const rootPkg = await readJson(deps, join(cwd, 'package.json'))
  const appPkgPath = appDir === '.' ? null : `${appDir}/package.json`
  const appPkg = appPkgPath ? await readJson(deps, join(cwd, appPkgPath)) : null
  const pm = await detectPackageManager(deps, cwd, rootPkg)
  const command = buildCommand(pm.name, appDir, rootPkg, appPkg)

  // Only files that carry a version: bump refuses a package.json without one.
  const linuxReady = pm.name === 'pnpm' || pm.name === 'npm'
  const versionFiles: string[] = []
  if (typeof rootPkg?.version === 'string') versionFiles.push('package.json')
  if (appPkgPath && appPkg && typeof appPkg.version === 'string') versionFiles.push(appPkgPath)

  const config = {
    tauriConf,
    publicRepo: 'TODO: owner/name of the public repo that hosts the releases',
    releaseTarget: 'main',
    releaseTitle: '{productName} v{version}',
    requireBranch: 'main',
    requireInSyncWithRemote: true,
    versionFiles,
    preflight: [],
    build: {
      windows: command,
      // The container installs with pnpm or npm ci only.
      ...(linuxReady ? { linux: { command, packageManager: pm.spec, node: '22', rust: 'stable', aptPackages: [], env: [] } } : {}),
    },
    env: {},
    signing: { key: 'TODO: path to your Tauri signing key, e.g. ~/.tauri/app.key' },
  }
  await deps.writeFile(path, JSON.stringify(config, null, 2) + '\n')
  if (!linuxReady) deps.log(`Note: no build.linux written: the Linux build needs pnpm or npm, and this repo uses ${pm.name}.`)
  return path
}
