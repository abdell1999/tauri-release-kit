import { builtPlatformDirs, outDir, readBuildRecord, readProductName } from './build.js'
import { NOT_A_GIT_REPO, tagProblem } from './checks.js'
import type { ReleaseConfig } from './config.js'
import type { Deps, RunResult } from './deps.js'
import { assetNameFor, platformKeysFor } from './manifest.js'

export interface PublishPlan {
  tag: string
  commit: string
  branch: string
  publicRepo: string
  releaseTarget: string
  title: string
  files: string[]
  notesFile?: string
  releaseExists: boolean
  /** The release exists but is a draft (a create that was interrupted): publish un-drafts it. */
  releaseIsDraft: boolean
  tagExists: boolean
}

const baseName = (path: string): string => path.split(/[\\/]/).pop() ?? path
const short = (sha: string): string => sha.trim().slice(0, 7)

async function installerFiles(deps: Deps, dir: string): Promise<string[]> {
  try {
    return await deps.listFiles(dir)
  } catch {
    return []
  }
}

/**
 * Why latest.json does not describe the installers about to be uploaded, or null.
 * Entries whose installer is not here (merged from a release published earlier) are not checked.
 */
async function staleLatestReason(deps: Deps, path: string, version: string, files: string[]): Promise<string | null> {
  let latest: { version?: unknown; platforms?: unknown }
  try {
    latest = JSON.parse((await deps.readFile(path)).replace(/^\uFEFF/, '')) as typeof latest
  } catch {
    return 'it is not valid JSON'
  }
  if (latest.version !== version) return `it is for version ${String(latest.version)}`
  const platforms = (typeof latest.platforms === 'object' && latest.platforms !== null ? latest.platforms : {}) as Record<string, { signature?: unknown; url?: unknown }>

  const sigByAsset = new Map<string, string | null>()
  for (const f of files) {
    if (f.endsWith('.sig') || platformKeysFor(baseName(f)).length === 0) continue
    sigByAsset.set(assetNameFor(baseName(f)), await deps.exists(`${f}.sig`) ? (await deps.readFile(`${f}.sig`)).trim() : null)
  }
  const listed = new Set<string>()
  for (const [key, entry] of Object.entries(platforms)) {
    const asset = typeof entry?.url === 'string' ? entry.url.split('/').pop() ?? '' : ''
    if (!sigByAsset.has(asset)) continue
    listed.add(asset)
    if (entry.signature !== sigByAsset.get(asset)) return `the signature of ${key} is not the one in ${asset}.sig`
  }
  const missing = [...sigByAsset.keys()].filter(a => !listed.has(a))
  if (missing.length > 0) return `it does not list ${missing.join(', ')}`
  return null
}

/** releaseTitle with {version} and {productName} filled in; productName is read only when used. */
export async function releaseTitle(config: ReleaseConfig, version: string, deps: Deps): Promise<string> {
  const title = config.releaseTitle.replaceAll('{version}', version)
  if (!title.includes('{productName}')) return title
  const name = await readProductName(config, deps)
  return title.replaceAll('{productName}', () => name)
}

export async function planPublish(
  config: ReleaseConfig,
  version: string,
  deps: Deps,
  o: { notesFile?: string },
): Promise<{ plan?: PublishPlan; problems: string[] }> {
  const record = await readBuildRecord(version, deps)
  if (!record) return { problems: [`no build found for v${version} (${outDir(version)}/build.json is missing): run build first`] }

  const head = await deps.run('git', ['rev-parse', 'HEAD'])
  if (head.code !== 0) return { problems: [NOT_A_GIT_REPO] }
  const commit = record.commit.trim()
  if (head.stdout.trim() !== commit) {
    return { problems: [`the build was made from ${short(commit)} but HEAD is ${short(head.stdout)}: build again`] }
  }

  const problems: string[] = []
  const branch = (await deps.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()
  if (branch === 'HEAD' || branch === '') {
    problems.push(`HEAD is detached: check out ${config.requireBranch || 'your release branch'} first (publish pushes the branch)`)
  } else if (config.requireBranch && branch !== config.requireBranch) {
    problems.push(`you are on branch ${branch}; releases are made from ${config.requireBranch}`)
  }

  const status = await deps.run('git', ['status', '--porcelain', '--untracked-files=no'])
  if (status.stdout.trim() !== '') {
    problems.push('uncommitted changes in tracked files: the build would not match the tagged commit. Commit or stash them, then build again')
  }

  const tagBad = await tagProblem(deps, version, commit)
  if (tagBad) problems.push(tagBad)

  const dir = outDir(version)
  // Only the platforms of this build: a folder of an older commit is never published.
  const dirs = builtPlatformDirs(record)
  const files: string[] = []
  for (const d of dirs) files.push(...await installerFiles(deps, d))
  if (files.length === 0) problems.push(`no installer files found in ${dirs.join(' or ') || `${dir}/windows or ${dir}/linux`}: run build first`)
  if (await deps.exists(`${dir}/latest.json`)) {
    const stale = await staleLatestReason(deps, `${dir}/latest.json`, version, files)
    if (stale) problems.push(`${dir}/latest.json is stale: run manifest (${stale})`)
    files.push(`${dir}/latest.json`)
  } else problems.push(`${dir}/latest.json is missing: run manifest first`)

  if (o.notesFile !== undefined && !await deps.exists(o.notesFile)) {
    problems.push(`notes file not found: ${o.notesFile}`)
  }

  let title = ''
  try {
    title = await releaseTitle(config, version, deps)
  } catch (e) {
    problems.push(e instanceof Error ? e.message : String(e))
  }

  if (problems.length > 0) return { problems }

  const tag = `v${version}`
  const view = await deps.run('gh', ['release', 'view', tag, '-R', config.publicRepo, '--json', 'isDraft'])
  const releaseExists = view.code === 0
  let releaseIsDraft = false
  if (releaseExists) {
    try {
      releaseIsDraft = (JSON.parse(view.stdout) as { isDraft?: unknown }).isDraft === true
    } catch {
      return { problems: [`could not read the state of release ${tag} in ${config.publicRepo} (gh release view --json isDraft)`] }
    }
  }
  const tagExists = (await deps.run('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`])).code === 0

  const plan: PublishPlan = {
    tag,
    commit,
    branch,
    publicRepo: config.publicRepo,
    releaseTarget: config.releaseTarget,
    title,
    files,
    releaseExists,
    releaseIsDraft,
    tagExists,
  }
  if (o.notesFile !== undefined) plan.notesFile = o.notesFile
  return { plan, problems }
}

export function describePlan(p: PublishPlan): string[] {
  return [
    `Tag ${p.tag} on commit ${short(p.commit)}${p.tagExists ? ' (already exists)' : ''}`,
    `Push ${p.branch} and ${p.tag} to origin, atomically`,
    `GitHub repo: ${p.publicRepo}`,
    !p.releaseExists
      ? `Create release "${p.title}" (latest, target ${p.releaseTarget})`
      : p.releaseIsDraft
        ? `Update the existing draft release ${p.tag}: upload files with --clobber, then publish the draft (latest)`
        : `Update the existing release ${p.tag}: upload files with --clobber`,
    ...p.files.map(f => `  file: ${baseName(f)}`),
    p.notesFile ? `Notes from ${p.notesFile}` : 'Notes generated by GitHub',
  ]
}

function failure(cmd: string, args: string[], r: RunResult): Error {
  const detail = (r.stderr || r.stdout).trim().split('\n').slice(0, 3).join('\n')
  return new Error(`${cmd} ${args.slice(0, 2).join(' ')} failed (exit code ${r.code})${detail ? `:\n${detail}` : ''}`)
}

async function must(deps: Deps, cmd: string, args: string[]): Promise<void> {
  const r = await deps.run(cmd, args)
  if (r.code !== 0) throw failure(cmd, args, r)
}

export async function publish(p: PublishPlan, deps: Deps, o: { yes: boolean }): Promise<void> {
  if (!o.yes) {
    for (const line of describePlan(p)) deps.log(line)
    if (!await deps.confirm('Type "publish" to continue: ', 'publish')) {
      deps.log('Nothing was published.')
      return
    }
  }

  if (p.tagExists) deps.log(`already done: tag ${p.tag}`)
  else await must(deps, 'git', ['tag', '-a', p.tag, '-m', p.tag, p.commit])

  await must(deps, 'git', ['push', '--atomic', 'origin', p.branch, p.tag])

  if (p.releaseExists) {
    await must(deps, 'gh', ['release', 'upload', p.tag, ...p.files, '--clobber', '-R', p.publicRepo])
    // An interrupted `gh release create` can leave a draft: nobody sees it until it is published.
    if (p.releaseIsDraft) await must(deps, 'gh', ['release', 'edit', p.tag, '-R', p.publicRepo, '--draft=false', '--latest'])
    return
  }
  await must(deps, 'gh', [
    'release', 'create', p.tag, ...p.files,
    '-R', p.publicRepo, '--target', p.releaseTarget, '--title', p.title, '--latest',
    ...(p.notesFile ? ['--notes-file', p.notesFile] : ['--generate-notes']),
  ])
}
