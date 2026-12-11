import type { Deps } from './deps.js'
import { keyFileProblem } from './minisign.js'

export interface SigningEnv {
  TAURI_SIGNING_PRIVATE_KEY: string
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: string
}

const PASSWORD_VAR = 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD'

/**
 * Reads the signing key and its password for the build.
 * The key file is checked before the password is asked for. Errors name the file only,
 * never the key or the password.
 */
export async function loadSigningEnv(keyPath: string, deps: Deps): Promise<SigningEnv> {
  let content: string
  let size: number
  try {
    size = await deps.fileSize(keyPath)
    content = await deps.readFile(keyPath)
  } catch {
    throw new Error(`${keyPath}: the signing key file cannot be read`)
  }
  const problem = keyFileProblem(content, size)
  if (problem) throw new Error(`${keyPath}: ${problem}`)

  const fromEnv = deps.env[PASSWORD_VAR]
  const password = fromEnv !== undefined ? fromEnv : await deps.promptSecret('Signing key password: ')
  return { TAURI_SIGNING_PRIVATE_KEY: content.trim(), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password }
}

/** Replaces the key, each of its lines and the password with `***`. Empty values are skipped. */
export function redact(text: string, env: SigningEnv): string {
  const secrets = new Set<string>()
  const key = env.TAURI_SIGNING_PRIVATE_KEY
  secrets.add(key)
  for (const line of key.split(/\r?\n/)) secrets.add(line.trim())
  secrets.add(env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD)
  return [...secrets]
    .filter(s => s !== '')
    .sort((a, b) => b.length - a.length)
    .reduce((out, s) => out.split(s).join('***'), text)
}
