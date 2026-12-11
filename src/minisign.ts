/**
 * Key id of a minisign public key or signature, as minisign prints it ("3728B8A2E0C94EFD").
 * `box` is the base64 text Tauri stores (pubkey in tauri.conf.json, content of a .sig);
 * its second line decodes to 2 algorithm bytes, then the 8-byte little-endian key id.
 */
export function keyIdOf(box: string): string {
  const line = Buffer.from(box.trim(), 'base64').toString('utf8').split('\n')[1]
  const bytes = line ? Buffer.from(line.trim(), 'base64') : Buffer.alloc(0)
  if (bytes.length < 10) throw new Error('not a minisign key or signature')
  return Buffer.from(bytes.subarray(2, 10)).reverse().toString('hex').toUpperCase()
}

/**
 * Why a signing key file cannot be a Tauri secret key, or null if it looks fine.
 * A Tauri secret key file is the base64 of text starting with "untrusted comment:".
 * The message never includes the file content.
 */
export function keyFileProblem(content: string, size: number): string | null {
  if (size === 0) return 'the signing key file is empty'
  const text = Buffer.from(content.trim(), 'base64').toString('utf8')
  if (!text.startsWith('untrusted comment:')) {
    return 'the signing key file is not a Tauri signing key: it may not be downloaded yet (OneDrive/Drive placeholder) or it is a different kind of file'
  }
  return null
}
