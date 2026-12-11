import type { Deps } from './deps.js'
import { parseJson as parseStrict } from './json.js'
import { keyIdOf } from './minisign.js'

export interface KeyRuleInput {
  publicRepo: string
  tauriConfPath: string
  currentPubkey: string
  signingPubkey: string
  previousRef?: string
  /** Version being built or released, when known. */
  version?: string
}
export type KeyRuleResult =
  | { ok: true; rotation: boolean; previousVersion: string | null; expectedKeyId: string; notice?: string }
  | { ok: false; problem: string }

/** Key id of `box`, or null when it is not a readable minisign key. */
function idOrNull(box: unknown): string | null {
  if (typeof box !== 'string' || box.trim() === '') return null
  try { return keyIdOf(box) } catch { return null }
}

function parseJson(text: string): unknown {
  try { return parseStrict(text) } catch { return undefined }
}

/**
 * Decides whether the signing key may sign this release: it must be the key of the
 * version users already have installed, or they could not verify the update.
 */
export async function checkKeyRule(i: KeyRuleInput, deps: Deps): Promise<KeyRuleResult> {
  const latestUrl = `https://github.com/${i.publicRepo}/releases/latest/download/latest.json`
  let body: string | null
  try {
    body = await deps.fetchText(latestUrl)
  } catch (e) {
    return { ok: false, problem: `could not read the published latest.json: ${e instanceof Error ? e.message : String(e)}` }
  }

  const currentId = idOrNull(i.currentPubkey)
  if (!currentId) return { ok: false, problem: `the pubkey in ${i.tauriConfPath} is not a readable minisign public key` }
  const signingId = idOrNull(i.signingPubkey)
  if (!signingId) return { ok: false, problem: 'the public key next to the signing key (.pub) is not a readable minisign public key' }

  let previousVersion: string | null = null
  let referenceId = currentId
  if (body !== null) {
    const parsed = parseJson(body) as { version?: unknown } | undefined
    if (!parsed || typeof parsed !== 'object' || typeof parsed.version !== 'string') {
      return { ok: false, problem: `${latestUrl} is not a valid latest.json (no string "version")` }
    }
    previousVersion = parsed.version
    const ref = i.previousRef ?? `v${previousVersion}`

    const fetched = await deps.run('git', ['fetch', '--tags'])
    if (fetched.code !== 0) {
      return { ok: false, problem: 'git fetch --tags failed: the tag of the published version may not be local. Fix the connection or pass --previous-ref <ref> pointing at the commit of the published version' }
    }
    const shown = await deps.run('git', ['show', `${ref}:${i.tauriConfPath}`])
    if (shown.code !== 0) {
      return { ok: false, problem: `could not read ${i.tauriConfPath} at ${ref} (the published version is v${previousVersion}). Pass --previous-ref <ref> pointing at the commit of the published version` }
    }
    const conf = parseJson(shown.stdout) as { plugins?: { updater?: { pubkey?: unknown } } } | undefined
    const referenceId0 = idOrNull(conf?.plugins?.updater?.pubkey)
    if (!referenceId0) {
      return { ok: false, problem: `the updater pubkey in ${i.tauriConfPath} at ${ref} (v${previousVersion}) is missing or unreadable. Pass --previous-ref <ref> pointing at the commit of the published version` }
    }
    referenceId = referenceId0
  }

  if (signingId !== referenceId && previousVersion !== null && previousVersion === i.version && i.previousRef === undefined) {
    // Adding a platform to a release that is already the latest: its own tag carries the key of
    // the next releases (after a rotation), not the key its users can verify.
    return {
      ok: false,
      problem: `signing key ${signingId} does not match the pubkey in ${i.tauriConfPath} at v${previousVersion} (${referenceId}), and v${previousVersion} is already published: its own tag is not the key users have installed. Pass --previous-ref <tag of the version published before v${previousVersion}>`,
    }
  }

  if (signingId !== referenceId) {
    const problem = previousVersion === null
      ? `signing key ${signingId} does not match the pubkey in ${i.tauriConfPath} (${referenceId}): the app would ship a key that cannot verify its own updates. Use the matching key (--key)`
      : `signing key ${signingId} does not match the key of the published v${previousVersion} (${referenceId}): users on v${previousVersion} could not verify this update. Sign with that version's key (--key)`
    return { ok: false, problem }
  }

  const rotation = currentId !== referenceId
  const result: KeyRuleResult = { ok: true, rotation, previousVersion, expectedKeyId: signingId }
  if (rotation) {
    result.notice = `key rotation: this transitional release is signed with the old key (${referenceId}) and carries the new one (${currentId}); the next release must be signed with the new key (--key)`
  }
  return result
}
