import { keyIdOf } from './minisign.js'

export interface Asset {
  platformKeys: string[]
  fileName: string
  path: string
  signature: string
}

export interface LatestJson {
  version: string
  notes: string
  pub_date: string
  platforms: Record<string, { signature: string; url: string }>
}

export const PUBKEY_PLACEHOLDER = 'REPLACE_WITH_UPDATER_PUBLIC_KEY'

const PLATFORMS: Array<[RegExp, string[]]> = [
  [/-setup\.exe$/, ['windows-x86_64', 'windows-x86_64-nsis']],
  [/\.msi$/, ['windows-x86_64-msi']],
  [/\.AppImage$/, ['linux-x86_64', 'linux-x86_64-appimage']],
  [/\.deb$/, ['linux-x86_64-deb']],
  [/\.rpm$/, ['linux-x86_64-rpm']],
]

/** Updater targets an installer serves; [] for anything else (.sig, notes...). */
export function platformKeysFor(fileName: string): string[] {
  return PLATFORMS.find(([pattern]) => pattern.test(fileName))?.[1] ?? []
}

/** GitHub stores an uploaded "ABR Transfer_1.0.0_x64-setup.exe" as "ABR.Transfer_1.0.0_x64-setup.exe". */
export function assetNameFor(fileName: string): string {
  return fileName.replaceAll(' ', '.')
}

/** Whether an installer file name belongs to `version` (bundle folders keep older builds). */
export function isBuildOf(fileName: string, version: string): boolean {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`[_-]${escaped}[_-]`).test(fileName)
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

/**
 * Installers of `version` among `paths`, each with its signature read from `<path>.sig`
 * (`readSig` returns null when the file does not exist). Installers of other versions are
 * left out. Problems (missing signature, two installers for a platform, none at all) are
 * returned as messages, never thrown.
 */
export function collectAssets(
  paths: string[],
  readSig: (sigPath: string) => string | null,
  version: string,
): { assets: Asset[]; problems: string[] } {
  const assets: Asset[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  for (const path of paths) {
    const fileName = baseName(path)
    const platformKeys = platformKeysFor(fileName)
    if (platformKeys.length === 0 || !isBuildOf(fileName, version)) continue
    const duplicated = platformKeys.find((key) => seen.has(key))
    if (duplicated) {
      problems.push(`two installers for ${duplicated}: keep only one, found ${fileName} as well`)
      continue
    }
    for (const key of platformKeys) seen.add(key)
    const signature = readSig(`${path}.sig`)
    if (signature === null) {
      problems.push(`missing signature: ${path}.sig (was the build run with TAURI_SIGNING_PRIVATE_KEY?)`)
      continue
    }
    assets.push({ platformKeys, fileName, path, signature: signature.trim() })
  }
  if (assets.length === 0 && problems.length === 0) problems.push(`no installers found for version ${version}`)
  return { assets, problems }
}

/**
 * File names of the assets whose signature was not made with the key `expectedKeyId`
 * (or cannot be read). The updater would refuse those installers.
 */
export function wrongKeyAssets(assets: Asset[], expectedKeyId: string): string[] {
  return assets
    .filter(({ signature }) => {
      try {
        return keyIdOf(signature) !== expectedKeyId
      } catch {
        return true
      }
    })
    .map(({ fileName }) => fileName)
}

/** `baseUrl` already includes `/v<version>`. */
export function buildLatestJson(o: {
  version: string
  notes: string
  pubDate: string
  baseUrl: string
  assets: Asset[]
}): LatestJson {
  const platforms: LatestJson['platforms'] = {}
  for (const asset of o.assets) {
    const url = `${o.baseUrl}/${assetNameFor(asset.fileName)}`
    for (const key of asset.platformKeys) platforms[key] = { signature: asset.signature, url }
  }
  return { version: o.version, notes: o.notes, pub_date: o.pubDate, platforms }
}

/**
 * Adds a new build to the latest.json already in the release (Windows and Linux may be
 * published separately). Platforms of another version are dropped, never offered as this one.
 */
export function mergeLatestJson(previous: LatestJson | null, next: LatestJson): LatestJson {
  if (!previous || previous.version !== next.version) return next
  // Without --notes-file the new manifest has no notes: keep the ones already published.
  return { ...next, notes: next.notes === '' ? previous.notes : next.notes, platforms: { ...previous.platforms, ...next.platforms } }
}

/**
 * Why a build with this updater public key must not be published, or null.
 * A build without the real key can never verify an update, so its users would be stuck on it.
 */
export function placeholderPubkeyProblem(pubkey: string | undefined): string | null {
  if (!pubkey) return 'plugins.updater.pubkey is missing from tauri.conf.json'
  if (pubkey === PUBKEY_PLACEHOLDER) {
    return 'plugins.updater.pubkey is still the placeholder; paste the content of your <key>.pub'
  }
  return null
}
