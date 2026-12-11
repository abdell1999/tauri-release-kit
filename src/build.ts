import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ReleaseConfig } from './config.js'
import type { Deps, RunResult } from './deps.js'
import { containerScript, dockerRunArgs, imageTag, LINUX_PACKAGES } from './docker.js'
import { parseJson } from './json.js'
import { collectAssets, wrongKeyAssets, type Asset } from './manifest.js'
import { redact, type SigningEnv } from './signing.js'

export interface BuildRecord {
  version: string
  commit: string
  keyId: string
  platforms: Record<'windows' | 'linux', string[] | undefined>
}

type Platform = 'windows' | 'linux'

const DOCKERFILE = fileURLToPath(new URL('../templates/linux.Dockerfile', import.meta.url))

export function outDir(version: string): string {
  return `release-out/v${version}`
}

/**
 * Runs a full command line through the platform shell (`pnpm` and `npm` are .cmd shims on Windows).
 * On Windows the line is wrapped in one pair of quotes and must be passed verbatim: `cmd /s /c`
 * strips exactly that pair, and Node's own quoting would escape the quotes inside the command.
 */
export function shellCommand(platform: NodeJS.Platform, command: string): { cmd: string; args: string[]; verbatim?: boolean } {
  return platform === 'win32'
    ? { cmd: 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`], verbatim: true }
    : { cmd: 'sh', args: ['-c', command] }
}

function slash(path: string): string {
  return path.replaceAll('\\', '/')
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

function appSlug(productName: string): string {
  return productName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'app'
}

export type TauriConf = { productName?: unknown; version?: unknown; bundle?: { targets?: unknown }; plugins?: { updater?: { pubkey?: unknown } } }

/** tauriConf parsed as JSON; throws a readable error when it cannot be read. */
export async function readTauriConfJson(config: ReleaseConfig, deps: Deps): Promise<TauriConf> {
  try {
    return parseJson(await deps.readFile(config.tauriConf)) as TauriConf
  } catch {
    throw new Error(`${config.tauriConf} cannot be read as JSON.`)
  }
}

function productNameOf(conf: TauriConf, config: ReleaseConfig): string {
  const name = conf.productName
  if (typeof name !== 'string' || name.trim() === '') throw new Error(`${config.tauriConf} has no productName.`)
  return name
}

/** productName from tauriConf; throws when the file cannot be read or has none. */
export async function readProductName(config: ReleaseConfig, deps: Deps): Promise<string> {
  return productNameOf(await readTauriConfJson(config, deps), config)
}

async function readTauriConf(config: ReleaseConfig, deps: Deps): Promise<{ productName: string; packages: string[] }> {
  const conf = await readTauriConfJson(config, deps)
  const name = productNameOf(conf, config)
  const targets = conf.bundle?.targets
  if (!Array.isArray(targets)) return { productName: name, packages: LINUX_PACKAGES }
  const byTarget: Record<string, string> = { appimage: '.AppImage', deb: '.deb', rpm: '.rpm' }
  const packages = LINUX_PACKAGES.filter(ext => targets.some(t => typeof t === 'string' && byTarget[t.toLowerCase()] === ext))
  if (packages.length === 0) throw new Error(`bundle.targets builds no Linux package (${config.tauriConf} lists ${targets.join(', ')}).`)
  return { productName: name, packages }
}

function failure(what: string, r: RunResult): Error {
  const detail = (r.stderr || r.stdout).trim()
  return new Error(`${what} failed (exit code ${r.code})${detail ? `:\n${detail}` : ''}`)
}

/** Runs `fn`; whatever it throws is rethrown with the signing key and password masked. */
async function redacted<T>(signing: SigningEnv, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    throw new Error(redact(e instanceof Error ? e.message : String(e), signing))
  }
}

export async function resolveBundleDir(config: ReleaseConfig, deps: Deps): Promise<string> {
  if (config.bundleDir) return slash(config.bundleDir).replace(/\/+$/, '')
  const r = await deps.run('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: dirname(slash(config.tauriConf)) })
  if (r.code !== 0) throw failure('cargo metadata', r)
  let target: unknown
  try {
    target = (JSON.parse(r.stdout) as { target_directory?: unknown }).target_directory
  } catch {
    target = undefined
  }
  if (typeof target !== 'string' || target === '') throw new Error('cargo metadata did not report a target_directory; set "bundleDir" in the config.')
  return `${slash(target).replace(/\/+$/, '')}/release/bundle`
}

async function listOrEmpty(dir: string, deps: Deps): Promise<string[]> {
  try {
    return await deps.listFiles(dir)
  } catch {
    return []
  }
}

/** Checks the installers among `paths`, copies them with their .sig to release-out and returns the copies. */
async function collect(
  paths: string[], platform: Platform, version: string, expectedKeyId: string, required: string[], deps: Deps,
): Promise<string[]> {
  const sigs = new Map<string, string>()
  for (const p of paths) {
    if (p.endsWith('.sig') || !(await deps.exists(`${p}.sig`))) continue
    sigs.set(`${p}.sig`, await deps.readFile(`${p}.sig`))
  }
  const { assets, problems } = collectAssets(paths, sig => sigs.get(sig) ?? null, version)
  for (const ext of required) {
    if (!assets.some((a: Asset) => a.fileName.endsWith(ext)) && !problems.some(p => p.includes(ext))) {
      problems.push(`no ${ext} package found for version ${version}`)
    }
  }
  if (problems.length > 0) throw new Error(`The ${platform} build is not usable:\n- ${problems.join('\n- ')}`)
  const wrong = wrongKeyAssets(assets, expectedKeyId)
  if (wrong.length > 0) {
    throw new Error(`Signed with another key than the one configured (the updater would reject them): ${wrong.join(', ')}`)
  }
  const dest = `${outDir(version)}/${platform}`
  // Stale files of an earlier build must not linger next to this one, and the manifest
  // of the earlier build no longer matches these signatures.
  await deps.removeFile(`${outDir(version)}/latest.json`)
  await deps.removeDir(dest)
  await deps.mkdirp(dest)
  const copied: string[] = []
  for (const asset of assets) {
    const target = `${dest}/${asset.fileName}`
    await deps.copyFile(asset.path, target)
    await deps.copyFile(`${asset.path}.sig`, `${target}.sig`)
    copied.push(target)
  }
  return copied
}

export async function buildWindows(
  config: ReleaseConfig, version: string, signing: SigningEnv, deps: Deps, expectedKeyId: string,
): Promise<string[]> {
  return redacted(signing, async () => {
    if (deps.platform !== 'win32') throw new Error('Windows installers can only be built on a Windows host.')
    const command = config.build.windows
    if (!command) throw new Error('"build.windows" is not set in the config.')
    const { cmd, args, verbatim } = shellCommand(deps.platform, command)
    const r = await deps.run(cmd, args, { env: { ...config.env, ...signing }, inherit: true, ...(verbatim ? { verbatim } : {}) })
    if (r.code !== 0) throw failure('The Windows build', r)
    const bundle = await resolveBundleDir(config, deps)
    const paths = [...await listOrEmpty(`${bundle}/nsis`, deps), ...await listOrEmpty(`${bundle}/msi`, deps)]
    return collect(paths, 'windows', version, expectedKeyId, [], deps)
  })
}

async function ensureImage(config: ReleaseConfig, image: string, deps: Deps): Promise<void> {
  const l = config.build.linux!
  if ((await deps.run('docker', ['image', 'inspect', image])).code === 0) return
  deps.log(`Building the Linux image ${image} (first time for this recipe)...`)
  const r = await deps.run('docker', [
    'build', '-t', image,
    '--build-arg', `NODE=${l.node}`,
    '--build-arg', `RUST=${l.rust}`,
    '--build-arg', `PACKAGE_MANAGER=${l.packageManager}`,
    '--build-arg', `APT_EXTRA=${l.aptPackages.join(' ')}`,
    '-f', DOCKERFILE, dirname(DOCKERFILE),
  ], { inherit: true })
  if (r.code !== 0) throw failure('docker build', r)
}

export async function buildLinux(
  config: ReleaseConfig, version: string, commit: string, signing: SigningEnv, deps: Deps, expectedKeyId: string,
): Promise<string[]> {
  return redacted(signing, async () => {
    const linux = config.build.linux
    if (!linux) throw new Error('"build.linux" is not set in the config.')
    const extra: Record<string, string> = {}
    for (const name of linux.env) {
      const value = deps.env[name]
      if (value === undefined) throw new Error(`The environment variable ${name} (build.linux.env) is not set.`)
      extra[name] = value
    }
    const { productName, packages } = await readTauriConf(config, deps)
    const slug = appSlug(productName)
    const script = containerScript(linux, version, packages)
    const image = imageTag(linux)
    await ensureImage(config, image, deps)

    // Whole repo even when run from a subfolder.
    const top = await deps.run('git', ['rev-parse', '--show-toplevel'])
    if (top.code !== 0) throw failure('git rev-parse', top)
    const root = top.stdout.trim() || undefined

    const work = await deps.makeTempDir(`trk-${slug}-linux-`)
    try {
      const git = await deps.run('git', ['-c', 'core.autocrlf=false', 'archive', '--format=tar', '-o', `${work}/src.tar`, commit], { cwd: root })
      if (git.code !== 0) throw failure('git archive', git)
      await deps.writeFile(`${work}/build.sh`, script)
      const names = [...Object.keys(config.env), ...linux.env]
      const run = await deps.run('docker', dockerRunArgs({ work, image, appSlug: slug, version, envNames: names }), {
        env: { ...config.env, ...signing, ...extra },
        inherit: true,
      })
      if (run.code !== 0) throw failure('docker run', run)
      return await collect(await deps.listFiles(`${work}/out`), 'linux', version, expectedKeyId, packages, deps)
    } finally {
      try {
        await deps.removeDir(work)
      } catch (e) {
        deps.log(`Warning: could not remove ${work}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  })
}

const recordPath = (version: string): string => `${outDir(version)}/build.json`

export async function readBuildRecord(version: string, deps: Deps): Promise<BuildRecord | null> {
  const path = recordPath(version)
  if (!(await deps.exists(path))) return null
  let raw: Partial<BuildRecord>
  try {
    raw = parseJson(await deps.readFile(path)) as Partial<BuildRecord>
  } catch {
    throw new Error(`${path} is not valid JSON; delete it and build again.`)
  }
  return {
    version: String(raw.version),
    commit: String(raw.commit),
    keyId: String(raw.keyId),
    platforms: { windows: raw.platforms?.windows, linux: raw.platforms?.linux },
  }
}

const PLATFORMS: Platform[] = ['windows', 'linux']

/** Folders under release-out/v<version>/ of the platforms `record` lists, in a fixed order. */
export function builtPlatformDirs(record: BuildRecord): string[] {
  return PLATFORMS.filter(p => record.platforms[p] !== undefined).map(p => `${outDir(record.version)}/${p}`)
}

/**
 * Writes build.json; a record of the same version and commit keeps the platforms the new one lacks.
 * A record of another commit replaces it, and the folders of the platforms it does not list are
 * deleted, so installers of the older commit can never be published as this one.
 */
export async function writeBuildRecord(r: BuildRecord, deps: Deps): Promise<void> {
  const existing = await readBuildRecord(r.version, deps)
  const keep = existing && existing.commit === r.commit
  if (existing && !keep) {
    for (const p of PLATFORMS) if (r.platforms[p] === undefined) await deps.removeDir(`${outDir(r.version)}/${p}`)
  }
  const merged: BuildRecord = {
    ...r,
    platforms: {
      windows: r.platforms.windows ?? (keep ? existing.platforms.windows : undefined),
      linux: r.platforms.linux ?? (keep ? existing.platforms.linux : undefined),
    },
  }
  await deps.mkdirp(outDir(r.version))
  await deps.writeFile(recordPath(r.version), JSON.stringify(merged, null, 2) + '\n')
}
