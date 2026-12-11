import type { Deps, RunResult } from '../src/deps.js'

export interface RunCall { cmd: string; args: string[]; opts?: { cwd?: string; env?: Record<string, string>; inherit?: boolean; verbatim?: boolean } }

/**
 * In-memory Deps for tests.
 * - `files`: path -> content (listFiles returns every key under a dir; fileSize is the content length).
 * - `fetchText(url)` answers from `files` keyed by URL (null when absent).
 * - `calls`: every `run` call, in order.
 * - `responses`: answers for `run`, keyed by a "cmd arg0 arg1" prefix; the longest matching key wins.
 *   Unmatched commands answer { code: 0, stdout: '', stderr: '' }.
 * - `secret` / `confirmAnswer`: what promptSecret returns and what confirm accepts (typed line).
 * - `logs`: every `log` line.
 * - `tempDirs` / `removed`: directories handed out by makeTempDir (`/tmp/<prefix><n>`, n from 1) and removed by removeDir
 *   (removeFile only deletes the key and is not recorded).
 */
export interface FakeDeps extends Deps {
  files: Map<string, string>
  calls: RunCall[]
  responses: Record<string, Partial<RunResult>>
  logs: string[]
  tempDirs: string[]
  removed: string[]
  secret: string
  confirmAnswer: string
}

export function fakeDeps(overrides: Partial<FakeDeps> = {}): FakeDeps {
  const files = overrides.files ?? new Map<string, string>()
  const calls = overrides.calls ?? []
  const logs = overrides.logs ?? []
  const fake: FakeDeps = {
    files,
    calls,
    responses: {},
    logs,
    tempDirs: [],
    removed: [],
    secret: '',
    confirmAnswer: '',
    async run(cmd, args, opts) {
      calls.push({ cmd, args, opts })
      const line = [cmd, ...args].join(' ')
      const key = Object.keys(fake.responses)
        .filter(k => line === k || line.startsWith(k + ' '))
        .sort((a, b) => b.length - a.length)[0]
      return { code: 0, stdout: '', stderr: '', ...(key ? fake.responses[key] : {}) }
    },
    async readFile(path) {
      const data = files.get(path)
      if (data === undefined) throw new Error(`ENOENT: ${path}`)
      return data
    },
    async writeFile(path, data) { files.set(path, data) },
    async exists(path) { return files.has(path) },
    async fileSize(path) { return (await fake.readFile(path)).length },
    async listFiles(dir) {
      const prefix = dir.endsWith('/') ? dir : dir + '/'
      return [...files.keys()].filter(p => p.startsWith(prefix))
    },
    async copyFile(from, to) { files.set(to, await fake.readFile(from)) },
    async mkdirp() {},
    async makeTempDir(prefix) {
      const dir = `/tmp/${prefix}${fake.tempDirs.length + 1}`
      fake.tempDirs.push(dir)
      return dir
    },
    async removeFile(path) { files.delete(path) },
    async removeDir(path) {
      for (const key of [...files.keys()]) if (key.startsWith(path + '/')) files.delete(key)
      fake.removed.push(path)
    },
    async fetchText(url) { return files.get(url) ?? null },
    async promptSecret() { return fake.secret },
    async confirm(_question, expected) { return fake.confirmAnswer === expected },
    log(line) { logs.push(line) },
    platform: 'linux',
    homeDir: '/home/test',
    env: {},
    now: () => new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  }
  return fake
}
