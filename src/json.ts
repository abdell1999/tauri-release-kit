/** JSON.parse after dropping a UTF-8 BOM (Windows editors save tauri.conf.json with one). */
export function parseJson(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, ''))
}
