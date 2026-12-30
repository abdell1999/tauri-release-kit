import type { ReleaseConfig } from './config.js'
import type { Deps } from './deps.js'
import { parseJson } from './json.js'
import { keyFileProblem } from './minisign.js'
import { placeholderPubkeyProblem } from './manifest.js'
import { readVersions, versionMismatchProblems } from './versions.js'

export interface CheckOptions { version?: string; linux: boolean; publish: boolean; keyPath: string }

export const NOT_A_GIT_REPO = 'this folder is not a git repository'
export const NOT_IN_SYNC = 'your branch is not in sync with its remote: pull or push first'

const firstLine = (text: string): string => text.trim().split('\n')[0] ?? ''
const short = (sha: string): string => sha.trim().slice(0, 7)

async function git(deps: Deps, args: string[]) {
  return deps.run('git', args)
}

async function remoteProblems(deps: Deps): Promise<string[]> {
  const fetch = await git(deps, ['fetch'])
  if (fetch.code !== 0) return [`could not fetch from the remote: ${firstLine(fetch.stderr)}`]
  const upstream = await git(deps, ['rev-parse', '@{u}'])
  if (upstream.code !== 0) return ['the branch has no upstream: run git push -u origin <branch>']
  const head = await git(deps, ['rev-parse', 'HEAD'])
  if (head.stdout.trim() !== upstream.stdout.trim()) {
    return [NOT_IN_SYNC]
  }
  return []
}

async function keyProblems(deps: Deps, keyPath: string): Promise<string[]> {
  if (!await deps.exists(keyPath)) return [`signing key file not found: ${keyPath}`]
  const problems: string[] = []
  try {
    const problem = keyFileProblem(await deps.readFile(keyPath), await deps.fileSize(keyPath))
    if (problem) problems.push(problem)
  } catch {
    problems.push(`could not read the signing key file: ${keyPath}`)
  }
  if (!await deps.exists(`${keyPath}.pub`)) problems.push(`public key file not found: ${keyPath}.pub`)
  return problems
}

/**
 * Tracked files whose content differs from HEAD, as "a, b and 3 more", or null.
 * Not `git status`: it also lists files that only changed line endings, and `tauri build` rewrites
 * gen/schemas with LF over a CRLF checkout. Committing those would change nothing.
 */
export async function changedFiles(deps: Deps): Promise<string | null> {
  const diff = await git(deps, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', 'HEAD'])
  if (diff.code !== 0) throw new Error(`git diff failed: ${firstLine(diff.stderr)}`)
  // Each entry is "<added>\t<deleted>\t<path>".
  const paths = diff.stdout.split('\0').filter(e => e !== '').map(e => e.split('\t').slice(2).join('\t'))
  if (paths.length === 0) return null
  const rest = paths.length - 5
  return paths.slice(0, 5).join(', ') + (rest > 0 ? ` and ${rest} more` : '')
}

/** Uncommitted changes in tracked files, or null. Checked before a build and before publishing. */
export async function uncommittedProblem(deps: Deps): Promise<string | null> {
  const files = await changedFiles(deps)
  if (files === null) return null
  return `uncommitted changes in tracked files (${files}): the build would not match the tagged commit. Commit or stash them, then build again`
}

async function pubkeyProblems(config: ReleaseConfig, deps: Deps): Promise<string[]> {
  try {
    const conf = parseJson(await deps.readFile(config.tauriConf)) as { plugins?: { updater?: { pubkey?: unknown } } }
    const pubkey = conf.plugins?.updater?.pubkey
    const problem = placeholderPubkeyProblem(typeof pubkey === 'string' ? pubkey : undefined)
    return problem ? [problem] : []
  } catch {
    return [`could not read ${config.tauriConf}`]
  }
}

/** Everything that must hold before a release starts. Collects all problems, each naming its fix. */
export async function repoChecks(config: ReleaseConfig, deps: Deps, o: CheckOptions): Promise<string[]> {
  const branch = await git(deps, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch.code !== 0) return [NOT_A_GIT_REPO]

  const problems: string[] = []
  const current = branch.stdout.trim()
  if (current !== config.requireBranch) {
    problems.push(`you are on branch ${current}; releases are made from ${config.requireBranch}`)
  }

  const changed = await changedFiles(deps)
  if (changed !== null) problems.push(`uncommitted changes in tracked files (${changed}): commit or stash them first`)

  if (config.requireInSyncWithRemote) problems.push(...await remoteProblems(deps))

  if (o.linux && (await deps.run('docker', ['info'])).code !== 0) {
    problems.push('Docker is not running (or pass --skip-linux)')
  }
  if (o.publish && (await deps.run('gh', ['auth', 'status'])).code !== 0) {
    problems.push('GitHub CLI is not signed in: run gh auth login')
  }

  problems.push(...await keyProblems(deps, o.keyPath))
  problems.push(...await pubkeyProblems(config, deps))
  return problems
}

export async function versionChecks(config: ReleaseConfig, deps: Deps, version: string): Promise<string[]> {
  return versionMismatchProblems(await readVersions(config, deps), version)
}

/** A problem if tag v<version> already exists on a commit other than `commit`. */
export async function tagProblem(deps: Deps, version: string, commit: string): Promise<string | null> {
  const res = await git(deps, ['rev-parse', '-q', '--verify', `refs/tags/v${version}^{commit}`])
  if (res.code !== 0) return null
  const tagged = res.stdout.trim()
  if (tagged === commit.trim()) return null
  return `tag v${version} already exists on ${short(tagged)}, not on ${short(commit)}: delete it or pick another version`
}
