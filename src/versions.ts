import { posix } from 'node:path'
import type { ReleaseConfig } from './config.js'
import type { Deps } from './deps.js'

export interface VersionFile { path: string; kind: 'package.json' | 'tauri.conf.json' | 'Cargo.toml'; version: string | null }

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/

export function isSemver(v: string): boolean {
  return SEMVER.test(v)
}

export function cargoTomlPath(config: ReleaseConfig): string {
  return posix.join(posix.dirname(config.tauriConf), 'Cargo.toml')
}

/** Span [start, end) of the string value of the top-level "version" key, without the quotes. */
function topLevelVersionSpan(text: string): [number, number] | null {
  let depth = 0
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      const key = text.slice(i + 1, j)
      let k = j + 1
      while (k < text.length && /\s/.test(text[k]!)) k++
      if (depth === 1 && key === 'version' && text[k] === ':') {
        k++
        while (k < text.length && /\s/.test(text[k]!)) k++
        if (text[k] !== '"') return null
        let e = k + 1
        while (e < text.length && text[e] !== '"') e += text[e] === '\\' ? 2 : 1
        return [k + 1, e]
      }
      i = j + 1
      continue
    }
    if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') depth--
    i++
  }
  return null
}

function jsonVersion(text: string): string | null {
  const span = topLevelVersionSpan(text)
  return span ? text.slice(span[0], span[1]) : null
}

function setJsonVersion(text: string, v: string, what: string): string {
  const span = topLevelVersionSpan(text)
  if (!span) throw new Error(`${what} has no top-level "version" field.`)
  return text.slice(0, span[0]) + v + text.slice(span[1])
}

export function setPackageJsonVersion(text: string, v: string): string {
  return setJsonVersion(text, v, 'package.json')
}

/** npm keeps the version twice in package-lock.json: at the top and in packages[""]. */
export function setPackageLockVersion(text: string, v: string): string {
  const top = setJsonVersion(text, v, 'package-lock.json')
  return top.replace(/("packages"\s*:\s*\{\s*""\s*:\s*\{[^{}]*?"version"\s*:\s*")[^"]*(")/, `$1${v}$2`)
}

export function setTauriConfVersion(text: string, v: string): string {
  return setJsonVersion(text, v, 'tauri.conf.json')
}

/** Start/end offsets of the [package] table body. */
function packageSection(text: string): [number, number] | null {
  const header = /^\[package\][ \t]*(?:#.*)?\r?$/m.exec(text)
  if (!header) return null
  const start = header.index + header[0].length
  const next = /^\[/m.exec(text.slice(start))
  return [start, next ? start + next.index : text.length]
}

function packageField(text: string, field: string): RegExpExecArray | null {
  const section = packageSection(text)
  if (!section) return null
  const body = text.slice(section[0], section[1])
  const m = new RegExp(`^([ \\t]*${field}[ \\t]*=[ \\t]*")([^"]*)(")`, 'm').exec(body)
  if (!m) return null
  m.index += section[0]
  return m
}

function cargoVersion(text: string): string | null {
  return packageField(text, 'version')?.[2] ?? null
}

export function setCargoTomlVersion(text: string, v: string): string {
  const m = packageField(text, 'version')
  if (!m) throw new Error('Cargo.toml has no version in its [package] table.')
  const valueStart = m.index + m[1]!.length
  return text.slice(0, valueStart) + v + text.slice(valueStart + m[2]!.length)
}

export function crateNameOf(cargoToml: string): string {
  const name = packageField(cargoToml, 'name')?.[2]
  if (!name) throw new Error('Cargo.toml has no name in its [package] table.')
  return name
}

function kindOf(config: ReleaseConfig, path: string): VersionFile['kind'] {
  if (path === cargoTomlPath(config) || posix.basename(path) === 'Cargo.toml') return 'Cargo.toml'
  if (path === config.tauriConf || posix.basename(path) === 'tauri.conf.json') return 'tauri.conf.json'
  return 'package.json'
}

function trackedFiles(config: ReleaseConfig): string[] {
  return [...new Set([...config.versionFiles, config.tauriConf, cargoTomlPath(config)])]
}

async function readText(path: string, deps: Deps): Promise<string | null> {
  try { return await deps.readFile(path) } catch { return null }
}

function versionIn(kind: VersionFile['kind'], text: string): string | null {
  return kind === 'Cargo.toml' ? cargoVersion(text) : jsonVersion(text)
}

export async function readVersions(config: ReleaseConfig, deps: Deps): Promise<VersionFile[]> {
  const out: VersionFile[] = []
  for (const path of trackedFiles(config)) {
    const kind = kindOf(config, path)
    const text = await readText(path, deps)
    out.push({ path, kind, version: text === null ? null : versionIn(kind, text) })
  }
  return out
}

export function versionMismatchProblems(files: VersionFile[], wanted: string): string[] {
  return files
    .filter(f => f.version !== wanted)
    .map(f => `${f.path} has version ${f.version ?? '(none)'}, expected ${wanted}.`)
}

export async function bump(
  config: ReleaseConfig,
  version: string,
  deps: Deps,
  o: { dryRun: boolean },
): Promise<{ changed: string[]; committed: boolean }> {
  if (!isSemver(version)) throw new Error(`"${version}" is not a valid semver version (expected MAJOR.MINOR.PATCH, no leading "v").`)

  const edits: { path: string; kind: VersionFile['kind']; next: string; previous?: string | null }[] = []
  for (const path of trackedFiles(config)) {
    const kind = kindOf(config, path)
    const text = await readText(path, deps)
    if (text === null) throw new Error(`Cannot read ${path}.`)
    const previous = versionIn(kind, text)
    if (previous === version) continue
    const next = kind === 'Cargo.toml' ? setCargoTomlVersion(text, version)
      : kind === 'tauri.conf.json' ? setTauriConfVersion(text, version)
      : setPackageJsonVersion(text, version)
    edits.push({ path, kind, next, previous })
  }

  // `npm install` would rewrite these; doing it here keeps the release commit complete.
  for (const e of [...edits]) {
    if (posix.basename(e.path) !== 'package.json') continue
    const lockPath = posix.join(posix.dirname(e.path), 'package-lock.json')
    const lock = await readText(lockPath, deps)
    // A lockfile that did not follow package.json (a stray or stale one) is left alone.
    if (lock === null || jsonVersion(lock) !== e.previous) continue
    edits.push({ path: lockPath, kind: 'package.json', next: setPackageLockVersion(lock, version) })
  }

  const changed = edits.map(e => e.path)
  if (changed.length === 0 || o.dryRun) return { changed, committed: false }

  for (const e of edits) await deps.writeFile(e.path, e.next)

  const cargo = edits.find(e => e.kind === 'Cargo.toml')
  const toAdd = [...changed]
  if (cargo) {
    const dir = posix.dirname(cargo.path)
    const res = await deps.run('cargo', ['update', '-p', crateNameOf(cargo.next), '--offline'], { cwd: dir })
    if (res.code !== 0) throw new Error(`cargo update failed: ${res.stderr.trim()}`)
    const lock = posix.join(dir, 'Cargo.lock')
    if (await deps.exists(lock)) toAdd.push(lock)
  }

  const add = await deps.run('git', ['add', '--', ...toAdd])
  if (add.code !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`)
  const commit = await deps.run('git', ['commit', '-m', `chore: release v${version}`])
  if (commit.code !== 0) throw new Error(`git commit failed: ${(commit.stderr || commit.stdout).trim()}`)
  return { changed, committed: true }
}
