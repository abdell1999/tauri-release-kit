export interface LinuxBuild {
  command: string
  packageManager: string
  node: string
  rust: string
  aptPackages: string[]
  env: string[]
}

export interface ReleaseConfig {
  tauriConf: string
  publicRepo: string
  releaseTarget: string
  releaseTitle: string
  requireBranch: string
  requireInSyncWithRemote: boolean
  versionFiles: string[]
  preflight: string[]
  build: { windows?: string; linux?: LinuxBuild }
  env: Record<string, string>
  bundleDir?: string
  signing: { key: string }
}

export const CONFIG_FILE = 'tauri-release.config.json'

const TOP_KEYS = [
  'tauriConf', 'publicRepo', 'releaseTarget', 'releaseTitle', 'requireBranch',
  'requireInSyncWithRemote', 'versionFiles', 'preflight', 'build', 'env', 'bundleDir', 'signing',
]
const LINUX_KEYS = ['command', 'packageManager', 'node', 'rust', 'aptPackages', 'env']

type Obj = Record<string, unknown>

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Values `init` leaves for the user to fill in. */
function isTodo(v: string): boolean {
  return v.trim().startsWith('TODO')
}

function checkUnknown(obj: Obj, allowed: string[], prefix: string, problems: string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) problems.push(`Unknown key "${prefix}${key}".`)
  }
}

function str(obj: Obj, key: string, fallback: string, path: string, problems: string[]): string {
  const v = obj[key]
  if (v === undefined) return fallback
  if (typeof v !== 'string' || v.trim() === '') {
    problems.push(`"${path}${key}" must be a non-empty string.`)
    return fallback
  }
  return v
}

function strList(obj: Obj, key: string, path: string, problems: string[]): string[] {
  const v = obj[key]
  if (v === undefined) return []
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    problems.push(`"${path}${key}" must be an array of strings.`)
    return []
  }
  return v as string[]
}

/** Expands a leading `~` to the home directory. */
export function expandHome(p: string, homeDir: string): string {
  if (p === '~') return homeDir
  if (p.startsWith('~/') || p.startsWith('~\\')) return homeDir.replace(/[\\/]+$/, '') + '/' + p.slice(2)
  return p
}

export function parseConfig(raw: unknown, homeDir: string): { config?: ReleaseConfig; problems: string[] } {
  const problems: string[] = []
  if (!isObj(raw)) return { problems: [`${CONFIG_FILE} must contain a JSON object.`] }
  checkUnknown(raw, TOP_KEYS, '', problems)

  let publicRepo = ''
  if (raw.publicRepo === undefined) problems.push('"publicRepo" is required (owner/name).')
  else if (typeof raw.publicRepo === 'string' && isTodo(raw.publicRepo)) problems.push('"publicRepo" is still TODO: set it to owner/name of the public repo.')
  else if (typeof raw.publicRepo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(raw.publicRepo)) {
    problems.push('"publicRepo" must be in the form owner/name.')
  } else publicRepo = raw.publicRepo

  let signingKey = ''
  if (raw.signing === undefined) problems.push('"signing.key" is required.')
  else if (!isObj(raw.signing)) problems.push('"signing" must be an object with a "key".')
  else {
    checkUnknown(raw.signing, ['key'], 'signing.', problems)
    const k = raw.signing.key
    if (k === undefined) problems.push('"signing.key" is required.')
    else if (typeof k !== 'string' || k.trim() === '') problems.push('"signing.key" must be a non-empty string.')
    else if (isTodo(k)) problems.push('"signing.key" is still TODO: set it to the path of your Tauri signing key.')
    else signingKey = expandHome(k, homeDir)
  }

  const build: ReleaseConfig['build'] = {}
  if (raw.build !== undefined) {
    if (!isObj(raw.build)) problems.push('"build" must be an object.')
    else {
      checkUnknown(raw.build, ['windows', 'linux'], 'build.', problems)
      if (raw.build.windows !== undefined) {
        if (typeof raw.build.windows !== 'string' || raw.build.windows.trim() === '') {
          problems.push('"build.windows" must be a non-empty string.')
        } else build.windows = raw.build.windows
      }
      const l = raw.build.linux
      if (l !== undefined) {
        if (!isObj(l)) problems.push('"build.linux" must be an object.')
        else {
          checkUnknown(l, LINUX_KEYS, 'build.linux.', problems)
          const p = 'build.linux.'
          const command = l.command
          if (typeof command !== 'string' || command.trim() === '') problems.push('"build.linux.command" is required.')
          const env = strList(l, 'env', p, problems)
          if (env.some((e) => e.includes('='))) {
            problems.push('"build.linux.env" holds variable names only (no NAME=value); values are read from the environment.')
          }
          const pm = l.packageManager
          if (pm !== undefined && typeof pm === 'string' && pm.trim() !== '' && !/^(pnpm|npm)(@\S+)?$/.test(pm)) {
            problems.push('"build.linux.packageManager" must be pnpm or npm (optionally with a version, e.g. pnpm@9.12.2): the Linux build installs with pnpm install or npm ci only.')
          }
          build.linux = {
            command: typeof command === 'string' ? command : '',
            packageManager: str(l, 'packageManager', 'npm', p, problems),
            node: str(l, 'node', '22', p, problems),
            rust: str(l, 'rust', 'stable', p, problems),
            aptPackages: strList(l, 'aptPackages', p, problems),
            env,
          }
        }
      }
    }
  }

  let env: Record<string, string> = {}
  if (raw.env !== undefined) {
    if (!isObj(raw.env) || Object.values(raw.env).some((v) => typeof v !== 'string')) {
      problems.push('"env" must be an object of string values.')
    } else env = raw.env as Record<string, string>
  }

  let requireInSyncWithRemote = true
  if (raw.requireInSyncWithRemote !== undefined) {
    if (typeof raw.requireInSyncWithRemote !== 'boolean') problems.push('"requireInSyncWithRemote" must be true or false.')
    else requireInSyncWithRemote = raw.requireInSyncWithRemote
  }

  let bundleDir: string | undefined
  if (raw.bundleDir !== undefined) {
    if (typeof raw.bundleDir !== 'string' || raw.bundleDir.trim() === '') problems.push('"bundleDir" must be a non-empty string.')
    else bundleDir = raw.bundleDir
  }

  const versionFiles = raw.versionFiles === undefined ? ['package.json'] : strList(raw, 'versionFiles', '', problems)

  if (problems.length > 0) return { problems }

  const config: ReleaseConfig = {
    tauriConf: str(raw, 'tauriConf', 'src-tauri/tauri.conf.json', '', problems),
    publicRepo,
    releaseTarget: str(raw, 'releaseTarget', 'main', '', problems),
    releaseTitle: str(raw, 'releaseTitle', '{productName} v{version}', '', problems),
    requireBranch: str(raw, 'requireBranch', 'main', '', problems),
    requireInSyncWithRemote,
    versionFiles,
    preflight: strList(raw, 'preflight', '', problems),
    build,
    env,
    signing: { key: signingKey },
  }
  if (bundleDir !== undefined) config.bundleDir = bundleDir
  return problems.length > 0 ? { problems } : { config, problems }
}
