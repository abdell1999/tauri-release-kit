import { createRequire } from 'node:module'
import { posix } from 'node:path'
import type { Flags } from './args.js'
import { buildLinux, buildWindows, builtPlatformDirs, outDir, readBuildRecord, readTauriConfJson, shellCommand, writeBuildRecord, type BuildRecord } from './build.js'
import { changedFiles, NOT_A_GIT_REPO, NOT_IN_SYNC, repoChecks, tagProblem, uncommittedProblem, versionChecks } from './checks.js'
import { CONFIG_FILE, expandHome, parseConfig, type ReleaseConfig } from './config.js'
import type { Deps } from './deps.js'
import { initConfig } from './init.js'
import { parseJson } from './json.js'
import { checkKeyRule } from './keyRule.js'
import { keyIdOf } from './minisign.js'
import { buildLatestJson, collectAssets, mergeLatestJson, placeholderPubkeyProblem, wrongKeyAssets, type LatestJson } from './manifest.js'
import { describePlan, planPublish, publish, releaseTitle } from './publish.js'
import { loadSigningEnv, redact, type SigningEnv } from './signing.js'
import { bump, isSemver } from './versions.js'

export const USAGE = [
  'Usage: tauri-release-kit <command> [options]',
  '',
  'Commands:',
  '  init                         write a starter tauri-release.config.json',
  '  check [<version>]            run every check without changing anything',
  '  bump <version>               set the version in every version file and commit it',
  '  build [--windows] [--linux]  build and sign the installers into release-out/v<version>/',
  '  manifest                     write release-out/v<version>/latest.json',
  '  publish                      tag, push and create (or update) the GitHub release',
  '  release <version>            check, bump, preflight, build, manifest and publish',
  '',
  'Options:',
  '  --dry-run                    release/bump/publish: show the plan, change nothing',
  '  --skip-preflight             release: do not run the preflight commands',
  '  --skip-windows               release/check: do not build Windows installers',
  '  --skip-linux                 release/check: do not build Linux packages',
  '  --windows, --linux           build: only these platforms',
  '  --notes-file <md>            release notes, also the "notes" of latest.json',
  '  --key <path>                 signing key to use instead of signing.key',
  '  --previous-ref <ref>         commit of the published version, when its tag is not here',
  '  --merge <latest.json|auto>   manifest: add the platforms of an existing latest.json',
  '  --base-url <url>             manifest: download URL base instead of the GitHub release',
  '  --allow-test-build           manifest: accept the placeholder updater pubkey',
  '  --yes, -y                    publish without asking for confirmation',
  '  --help, -h                   show this help',
  '  --version, -v                show the version of tauri-release-kit',
].join('\n')

type Platforms = { windows: boolean; linux: boolean }

class UsageError extends Error {}

/** Prints steps and problems; once the signing key is loaded, everything printed is redacted. */
class Output {
  signing?: SigningEnv
  constructor(private deps: Deps) {}
  clean(text: string): string {
    return this.signing ? redact(text, this.signing) : text
  }
  step(text: string): void { this.deps.log(`→ ${this.clean(text)}`) }
  info(text: string): void { this.deps.log(this.clean(text)) }
  problems(list: string[]): void {
    for (const p of list) this.deps.log(`✗ ${this.clean(p)}`)
  }
}

interface Ctx {
  config: ReleaseConfig
  flags: Flags
  deps: Deps
  out: Output
  cwd: string
  keyPath: string
}

function packageVersion(): string {
  const pkg = createRequire(import.meta.url)('../package.json') as { version: string }
  return pkg.version
}

const PLAIN_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function versionArg(positional: string[], required: boolean): string | undefined {
  if (positional.length > 1) throw new UsageError(`unexpected argument "${positional[1]}"`)
  const version = positional[0]
  if (version === undefined) {
    if (required) throw new UsageError('this command needs a version, e.g. 1.2.3')
    return undefined
  }
  // Plain releases only: publish marks the release --latest, so a prerelease would reach every updater user.
  if (!isSemver(version) || !PLAIN_VERSION.test(version)) {
    throw new UsageError(`"${version}" is not a release version: use plain MAJOR.MINOR.PATCH (no leading "v", no leading zeros, no -prerelease or +build suffix)`)
  }
  return version
}

function noArgs(positional: string[]): void {
  if (positional.length > 0) throw new UsageError(`unexpected argument "${positional[0]}"`)
}

async function loadConfig(deps: Deps, cwd: string): Promise<{ config?: ReleaseConfig; problems: string[] }> {
  const path = posix.join(cwd, CONFIG_FILE)
  if (!await deps.exists(path)) return { problems: [`no ${CONFIG_FILE} here: run \`tauri-release-kit init\``] }
  let raw: unknown
  try {
    raw = parseJson(await deps.readFile(path))
  } catch (e) {
    return { problems: [`${CONFIG_FILE} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`] }
  }
  return parseConfig(raw, deps.homeDir)
}

async function tauriVersion(c: Ctx): Promise<string> {
  const version = (await readTauriConfJson(c.config, c.deps)).version
  if (typeof version !== 'string' || version === '') throw new Error(`${c.config.tauriConf} has no "version".`)
  // Same rule as a version argument: publish marks the release --latest.
  if (!PLAIN_VERSION.test(version)) {
    throw new Error(`${c.config.tauriConf} has version "${version}", which is not a release version: only plain MAJOR.MINOR.PATCH is built and published (no -prerelease or +build suffix)`)
  }
  return version
}

async function currentPubkey(c: Ctx): Promise<string | undefined> {
  const pubkey = (await readTauriConfJson(c.config, c.deps)).plugins?.updater?.pubkey
  return typeof pubkey === 'string' ? pubkey : undefined
}

async function headCommit(deps: Deps): Promise<string> {
  const r = await deps.run('git', ['rev-parse', 'HEAD'])
  if (r.code !== 0) throw new Error(NOT_A_GIT_REPO)
  return r.stdout.trim()
}

/** Checks the signing key against the published release; prints the rotation notice. */
async function keyRule(c: Ctx, version: string | undefined): Promise<{ expectedKeyId?: string; problem?: string }> {
  let signingPubkey: string
  try {
    signingPubkey = await c.deps.readFile(`${c.keyPath}.pub`)
  } catch {
    return { problem: `public key file not found: ${c.keyPath}.pub` }
  }
  const r = await checkKeyRule({
    publicRepo: c.config.publicRepo,
    tauriConfPath: c.config.tauriConf,
    currentPubkey: (await currentPubkey(c)) ?? '',
    signingPubkey,
    ...(c.flags.previousRef !== undefined ? { previousRef: c.flags.previousRef } : {}),
    ...(version !== undefined ? { version } : {}),
  }, c.deps)
  if (!r.ok) return { problem: r.problem }
  if (r.notice) c.out.info(`! ${r.notice}`)
  return { expectedKeyId: r.expectedKeyId }
}

/** Loads the signing key (asks the password once), runs the builds and writes build.json. */
async function buildAll(c: Ctx, version: string, p: Platforms, expectedKeyId: string): Promise<void> {
  c.out.step('Loading the signing key')
  const signing = await loadSigningEnv(c.keyPath, c.deps)
  c.out.signing = signing
  const commit = await headCommit(c.deps)
  const platforms: BuildRecord['platforms'] = { windows: undefined, linux: undefined }
  if (p.windows) {
    c.out.step(`Building Windows installers: ${c.config.build.windows}`)
    platforms.windows = await buildWindows(c.config, version, signing, c.deps, expectedKeyId)
    for (const f of platforms.windows) c.out.info(`  ${f}`)
    // Publishing would refuse these: say so now, before the long Linux build.
    const changed = await changedFiles(c.deps)
    if (changed !== null) {
      throw new Error(`the Windows build changed tracked files (${changed}), so the installers would not match the released commit: commit and push them, then run it again`)
    }
  }
  if (p.linux) {
    c.out.step(`Building Linux packages in Docker: ${c.config.build.linux!.command}`)
    platforms.linux = await buildLinux(c.config, version, commit, signing, c.deps, expectedKeyId)
    for (const f of platforms.linux) c.out.info(`  ${f}`)
  }
  await writeBuildRecord({ version, commit, keyId: expectedKeyId, platforms }, c.deps)
}

async function listOrEmpty(deps: Deps, dir: string): Promise<string[]> {
  try {
    return await deps.listFiles(dir)
  } catch {
    return []
  }
}

function parseLatest(text: string, source: string): LatestJson {
  let parsed: unknown
  try {
    parsed = parseJson(text)
  } catch {
    parsed = undefined
  }
  const o = parsed as Partial<LatestJson> | undefined
  if (!o || typeof o !== 'object' || typeof o.version !== 'string' || typeof o.platforms !== 'object' || o.platforms === null) {
    throw new Error(`${source} is not a valid latest.json`)
  }
  return o as LatestJson
}

async function previousLatest(c: Ctx, version: string): Promise<LatestJson | null> {
  const merge = c.flags.merge
  if (merge === undefined) return null
  if (merge === 'auto') {
    const url = `https://github.com/${c.config.publicRepo}/releases/download/v${version}/latest.json`
    const body = await c.deps.fetchText(url)
    if (body === null) {
      c.out.info(`  no published latest.json for v${version}: nothing to merge`)
      return null
    }
    return parseLatest(body, url)
  }
  let text: string
  try {
    text = await c.deps.readFile(merge)
  } catch {
    throw new Error(`cannot read ${merge} (--merge)`)
  }
  return parseLatest(text, merge)
}

/** Writes release-out/v<version>/latest.json from the installers there. Returns problems instead of writing. */
async function writeManifest(c: Ctx, version: string): Promise<string[]> {
  if (!c.flags.allowTestBuild) {
    const p = placeholderPubkeyProblem(await currentPubkey(c))
    if (p) return [`${p} (--allow-test-build accepts it for a local test)`]
  }
  const record = await readBuildRecord(version, c.deps)
  if (!record) return [`no build found for v${version} (${outDir(version)}/build.json is missing): run build first`]

  const head = await headCommit(c.deps)
  if (head !== record.commit.trim()) {
    return [`the build was made from ${record.commit.trim().slice(0, 7)} but HEAD is ${head.slice(0, 7)}: build again`]
  }

  const dir = outDir(version)
  // Only the platforms of this build: a folder of an older commit is never offered as this one.
  const paths: string[] = []
  for (const d of builtPlatformDirs(record)) paths.push(...await listOrEmpty(c.deps, d))
  const sigs = new Map<string, string>()
  for (const p of paths) if (p.endsWith('.sig')) sigs.set(p, await c.deps.readFile(p))
  const { assets, problems } = collectAssets(paths, s => sigs.get(s) ?? null, version)
  const wrong = wrongKeyAssets(assets, record.keyId)
  if (wrong.length > 0) problems.push(`not signed with the key of the build (${record.keyId}), the updater would reject them: ${wrong.join(', ')}`)

  let notes = ''
  if (c.flags.notesFile !== undefined) {
    if (await c.deps.exists(c.flags.notesFile)) notes = await c.deps.readFile(c.flags.notesFile)
    else problems.push(`notes file not found: ${c.flags.notesFile}`)
  }
  if (problems.length > 0) return problems

  const baseUrl = (c.flags.baseUrl ?? `https://github.com/${c.config.publicRepo}/releases/download/v${version}`).replace(/\/+$/, '')
  const next = buildLatestJson({ version, notes, pubDate: c.deps.now().toISOString(), baseUrl, assets })
  const previous = await previousLatest(c, version)
  const latest = mergeLatestJson(previous, next)
  // Entries taken from --merge must be verifiable with the same key as this build.
  const merged = Object.entries(latest.platforms).filter(([key]) => !(key in next.platforms))
  const wrongMerged = merged.filter(([, entry]) => {
    try {
      return keyIdOf(entry.signature) !== record.keyId
    } catch {
      return true
    }
  }).map(([key]) => key)
  if (wrongMerged.length > 0) {
    return [`--merge: ${wrongMerged.join(', ')} not signed with the key of the build (${record.keyId}), the updater would reject them`]
  }
  await c.deps.writeFile(`${dir}/latest.json`, JSON.stringify(latest, null, 2) + '\n')
  c.out.step(`Wrote ${dir}/latest.json (${Object.keys(latest.platforms).join(', ')})`)
  return []
}

async function publishStep(c: Ctx, version: string): Promise<number> {
  const { plan, problems } = await planPublish(c.config, version, c.deps, c.flags.notesFile !== undefined ? { notesFile: c.flags.notesFile } : {})
  if (!plan || problems.length > 0) {
    c.out.problems(problems)
    return 1
  }
  if (c.flags.dryRun) {
    c.out.step('Dry run: nothing is tagged, pushed or published')
    for (const line of describePlan(plan)) c.out.info(line)
    return 0
  }
  c.out.step(`Publishing ${plan.tag} to ${plan.publicRepo}`)
  await publish(plan, c.deps, { yes: c.flags.yes })
  return 0
}

function releasePlatforms(c: Ctx): Platforms {
  return {
    windows: !c.flags.skipWindows && c.config.build.windows !== undefined,
    linux: !c.flags.skipLinux && c.config.build.linux !== undefined,
  }
}

function platformProblems(c: Ctx, p: Platforms): string[] {
  const problems: string[] = []
  if (p.windows && c.deps.platform !== 'win32') {
    problems.push('Windows installers can only be built on Windows: run this on Windows or pass --skip-windows')
  }
  if (!p.windows && !p.linux) problems.push('nothing to build: configure build.windows or build.linux, or drop the --skip flags')
  return problems
}

async function printReleasePlan(c: Ctx, version: string, p: Platforms): Promise<void> {
  const { config, out } = c
  out.step('Dry run: nothing is built, written, committed or pushed, and no password is asked')
  const { changed } = await bump(config, version, c.deps, { dryRun: true })
  out.info(changed.length > 0
    ? `Version ${version}: would change ${changed.join(', ')} and commit "chore: release v${version}"`
    : `Version ${version}: every version file already has it, no commit`)
  if (c.flags.skipPreflight) out.info('Preflight: skipped (--skip-preflight)')
  else if (config.preflight.length === 0) out.info('Preflight: none configured')
  else for (const cmd of config.preflight) out.info(`Preflight: ${cmd}`)
  out.info(p.windows ? `Build Windows: ${config.build.windows}` : 'Build Windows: skipped')
  out.info(p.linux ? `Build Linux in Docker: ${config.build.linux!.command}` : 'Build Linux: skipped')
  out.info(`Manifest: ${outDir(version)}/latest.json, downloads from https://github.com/${config.publicRepo}/releases/download/v${version}`)
  out.info(`Tag v${version}, then push ${config.requireBranch} and v${version} to origin`)
  out.info(`Release "${await releaseTitle(config, version, c.deps)}" in ${config.publicRepo} (target ${config.releaseTarget}, latest)`)
  out.info(c.flags.notesFile ? `Notes from ${c.flags.notesFile}` : 'Notes generated by GitHub')
}

async function cmdCheck(c: Ctx, version: string | undefined): Promise<number> {
  const { config, deps } = c
  // Same platform rule as release; "nothing to build" is not a check problem.
  const problems = platformProblems(c, releasePlatforms(c)).filter(p => !p.startsWith('nothing'))
  problems.push(...await repoChecks(config, deps, {
    ...(version !== undefined ? { version } : {}),
    linux: config.build.linux !== undefined && !c.flags.skipLinux,
    publish: true,
    keyPath: c.keyPath,
  }))
  if (version !== undefined && !problems.includes(NOT_A_GIT_REPO)) {
    const tag = await tagProblem(deps, version, await headCommit(deps))
    if (tag) problems.push(tag)
  }
  // Missing .pub and placeholder pubkey are already reported by repoChecks.
  if (await deps.exists(`${c.keyPath}.pub`) && !placeholderPubkeyProblem(await currentPubkey(c))) {
    const rule = await keyRule(c, version)
    if (rule.problem) problems.push(rule.problem)
  }
  if (problems.length > 0) {
    c.out.problems(problems)
    return 1
  }
  c.out.info('All checks passed.')
  return 0
}

/**
 * A rerun after a failed push: HEAD is this version's bump commit, right on top of the upstream.
 * Publishing pushes exactly that commit, so being one commit ahead is expected.
 */
async function onlyBumpAhead(deps: Deps, version: string): Promise<boolean> {
  const subject = await deps.run('git', ['log', '-1', '--format=%s'])
  if (subject.code !== 0 || subject.stdout.trim() !== `chore: release v${version}`) return false
  const parent = await deps.run('git', ['rev-parse', 'HEAD~1'])
  const upstream = await deps.run('git', ['rev-parse', '@{u}'])
  return parent.code === 0 && upstream.code === 0 && parent.stdout.trim() === upstream.stdout.trim()
}

/** Files named by flags that must exist before anything changes. */
async function inputFileProblems(c: Ctx): Promise<string[]> {
  const problems: string[] = []
  if (c.flags.notesFile !== undefined && !await c.deps.exists(c.flags.notesFile)) {
    problems.push(`notes file not found: ${c.flags.notesFile}`)
  }
  if (c.flags.merge !== undefined && c.flags.merge !== 'auto' && !await c.deps.exists(c.flags.merge)) {
    problems.push(`latest.json to merge not found: ${c.flags.merge} (--merge)`)
  }
  return problems
}

async function cmdRelease(c: Ctx, version: string): Promise<number> {
  const { config, deps, out } = c
  const platforms = releasePlatforms(c)

  out.step('Checking the repository')
  const problems = platformProblems(c, platforms)
  problems.push(...await repoChecks(config, deps, { version, linux: platforms.linux, publish: true, keyPath: c.keyPath }))
  if (problems.includes(NOT_IN_SYNC) && await onlyBumpAhead(deps, version)) {
    problems.splice(problems.indexOf(NOT_IN_SYNC), 1)
    out.info(`  already done: commit "chore: release v${version}" (not pushed yet, publish pushes it)`)
  }
  problems.push(...await inputFileProblems(c))
  if (!problems.includes(NOT_A_GIT_REPO)) {
    const tag = await tagProblem(deps, version, await headCommit(deps))
    if (tag) problems.push(tag)
  }
  if (problems.length > 0) {
    out.problems(problems)
    return 1
  }

  out.step('Checking the signing key against the published release')
  const rule = await keyRule(c, version)
  if (rule.problem || !rule.expectedKeyId) {
    out.problems([rule.problem ?? 'the signing key could not be checked'])
    return 1
  }

  if (c.flags.dryRun) {
    await printReleasePlan(c, version, platforms)
    return 0
  }

  // Before the version commit: a failing test leaves nothing to undo.
  if (c.flags.skipPreflight) out.step('Preflight skipped (--skip-preflight)')
  else {
    for (const command of config.preflight) {
      out.step(`Preflight: ${command}`)
      const { cmd, args, verbatim } = shellCommand(deps.platform, command)
      const r = await deps.run(cmd, args, { cwd: c.cwd, inherit: true, ...(verbatim ? { verbatim } : {}) })
      if (r.code !== 0) {
        out.problems([`preflight command failed (exit code ${r.code}): ${command}`])
        return 1
      }
    }
    const changed = await changedFiles(deps)
    if (changed !== null) {
      out.problems([`the preflight commands changed tracked files (${changed}): commit and push them, or restore them, then run release again`])
      return 1
    }
  }

  out.step(`Setting version ${version}`)
  const bumped = await bump(config, version, deps, { dryRun: false })
  out.info(bumped.committed
    ? `  changed ${bumped.changed.join(', ')} and committed "chore: release v${version}"`
    : `  already done: every version file has ${version}`)
  const mismatches = await versionChecks(config, deps, version)
  if (mismatches.length > 0) {
    out.problems(mismatches)
    return 1
  }

  await buildAll(c, version, platforms, rule.expectedKeyId)

  const manifestProblems = await writeManifest(c, version)
  if (manifestProblems.length > 0) {
    out.problems(manifestProblems)
    return 1
  }
  return publishStep(c, version)
}

async function cmdBuild(c: Ctx): Promise<number> {
  const { config, deps, flags, out } = c
  const version = await tauriVersion(c)
  const explicit = flags.windows || flags.linux
  const platforms: Platforms = explicit
    ? { windows: flags.windows, linux: flags.linux }
    : { windows: config.build.windows !== undefined && deps.platform === 'win32', linux: config.build.linux !== undefined }
  const problems: string[] = []
  if (platforms.windows && config.build.windows === undefined) problems.push('"build.windows" is not set in the config')
  if (platforms.linux && config.build.linux === undefined) problems.push('"build.linux" is not set in the config')
  problems.push(...platformProblems(c, platforms).filter(p => !explicit || !p.startsWith('nothing')))
  // Linux builds from the commit, Windows from the working tree: both must be the same code.
  const dirty = await uncommittedProblem(deps)
  if (dirty) problems.push(dirty)
  if (platforms.linux && (await deps.run('docker', ['info'])).code !== 0) problems.push('Docker is not running')
  if (problems.length > 0) {
    out.problems(problems)
    return 1
  }
  out.step(`Checking the signing key for v${version}`)
  const rule = await keyRule(c, version)
  if (rule.problem || !rule.expectedKeyId) {
    out.problems([rule.problem ?? 'the signing key could not be checked'])
    return 1
  }
  await buildAll(c, version, platforms, rule.expectedKeyId)
  out.step(`Build of v${version} done: ${outDir(version)}`)
  return 0
}

async function cmdBump(c: Ctx, version: string): Promise<number> {
  const r = await bump(c.config, version, c.deps, { dryRun: c.flags.dryRun })
  if (r.changed.length === 0) c.out.info(`Every version file already has ${version}.`)
  else if (c.flags.dryRun) c.out.info(`Would change ${r.changed.join(', ')} and commit "chore: release v${version}".`)
  else c.out.info(`Changed ${r.changed.join(', ')} and committed "chore: release v${version}".`)
  return 0
}

function usage(deps: Deps, problem: string): number {
  deps.log(`✗ ${problem}`)
  deps.log(USAGE)
  return 2
}

const COMMANDS = ['init', 'check', 'bump', 'build', 'manifest', 'publish', 'release']

/** Runs one command; returns the exit code (0 ok, 1 failure, 2 usage error). Never throws. */
export async function runCommand(command: string, positional: string[], flags: Flags, deps: Deps, cwd: string): Promise<number> {
  const out = new Output(deps)
  try {
    if (command === 'help') { deps.log(USAGE); return 0 }
    if (command === 'version') { deps.log(packageVersion()); return 0 }
    if (!COMMANDS.includes(command)) return usage(deps, `unknown command "${command}"`)

    if (flags.dryRun && (command === 'build' || command === 'manifest')) {
      throw new UsageError(`--dry-run does not apply to ${command}: build itself is the rehearsal (it builds into release-out/ and publishes nothing); use release --dry-run or publish --dry-run to see a plan`)
    }
    if (command === 'init') {
      if (flags.dryRun) throw new UsageError('--dry-run does not apply to init: init only writes tauri-release.config.json, and never over an existing one')
      noArgs(positional)
      const path = await initConfig(deps, cwd)
      out.step(`Wrote ${path}: fill in publicRepo and signing.key, then run tauri-release-kit check`)
      return 0
    }

    const version = versionArg(positional, command === 'release' || command === 'bump')
    if (version !== undefined && command !== 'release' && command !== 'bump' && command !== 'check') {
      throw new UsageError(`unexpected argument "${version}": ${command} reads the version from tauriConf`)
    }

    const loaded = await loadConfig(deps, cwd)
    if (!loaded.config) {
      out.problems(loaded.problems)
      return 1
    }
    const config = loaded.config
    const keyPath = flags.key !== undefined ? expandHome(flags.key, deps.homeDir) : config.signing.key
    const c: Ctx = { config, flags, deps, out, cwd, keyPath }

    switch (command) {
      case 'check': return await cmdCheck(c, version)
      case 'bump': return await cmdBump(c, version!)
      case 'build': return await cmdBuild(c)
      case 'manifest': {
        const problems = await writeManifest(c, await tauriVersion(c))
        if (problems.length > 0) {
          out.problems(problems)
          return 1
        }
        return 0
      }
      case 'publish': return await publishStep(c, await tauriVersion(c))
      default: return await cmdRelease(c, version!)
    }
  } catch (e) {
    if (e instanceof UsageError) return usage(deps, e.message)
    out.problems([e instanceof Error ? e.message : String(e)])
    if (deps.env.TAURI_RELEASE_KIT_DEBUG === '1' && e instanceof Error && e.stack) out.info(e.stack)
    return 1
  }
}
