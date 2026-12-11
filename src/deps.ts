import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export interface RunResult { code: number; stdout: string; stderr: string }

/** Everything the tool needs from the outside world; tests swap it for an in-memory fake. */
export interface Deps {
  /**
   * Runs a command without a shell. With `inherit`, stdio is inherited and stdout/stderr come back ''.
   * With `verbatim` (Windows), args are passed as written, without Node's quoting (needed by `cmd.exe /s /c`).
   */
  run(cmd: string, args: string[], opts?: { cwd?: string; env?: Record<string, string>; inherit?: boolean; verbatim?: boolean }): Promise<RunResult>
  readFile(path: string): Promise<string>
  writeFile(path: string, data: string): Promise<void>
  exists(path: string): Promise<boolean>
  fileSize(path: string): Promise<number>
  /** Recursive, absolute paths of files only. */
  listFiles(dir: string): Promise<string[]>
  copyFile(from: string, to: string): Promise<void>
  mkdirp(path: string): Promise<void>
  /** Creates a fresh empty directory in the OS temp dir, named after `prefix`. */
  makeTempDir(prefix: string): Promise<string>
  /** Removes one file; no error if it does not exist. */
  removeFile(path: string): Promise<void>
  /** Removes a directory and everything in it; no error if it does not exist. */
  removeDir(path: string): Promise<void>
  /** Body of the URL, or null on 404. Throws on any other non-OK status. */
  fetchText(url: string): Promise<string | null>
  /** Asks for a secret without echoing it. */
  promptSecret(question: string): Promise<string>
  /** True only if the typed line equals `expected` exactly. */
  confirm(question: string, expected: string): Promise<boolean>
  log(line: string): void
  platform: NodeJS.Platform
  homeDir: string
  env: Record<string, string | undefined>
  now(): Date
}

function readLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close()
      resolve(answer)
    })
  })
}

function readSecret(question: string): Promise<string> {
  const stdin = process.stdin
  // Not a TTY (piped input): there is no raw mode to turn echo off, so read one
  // line as it comes. Nothing is echoed by us, the pipe's owner already has the text.
  if (!stdin.isTTY) {
    return new Promise(resolve => {
      process.stdout.write(question)
      const rl = createInterface({ input: stdin })
      rl.once('line', line => {
        rl.close()
        resolve(line)
      })
      rl.once('close', () => resolve(''))
    })
  }
  return new Promise((resolve, reject) => {
    process.stdout.write(question)
    let value = ''
    const finish = (err?: Error) => {
      stdin.removeListener('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
      process.stdout.write('\n')
      if (err) reject(err)
      else resolve(value)
    }
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return finish()
        if (ch === '\u0003') return finish(new Error('Cancelled'))
        if (ch === '\u0008' || ch === '\u007f') value = value.slice(0, -1)
        else value += ch
      }
    }
    stdin.setRawMode(true)
    stdin.resume()
    stdin.on('data', onData)
  })
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await walk(full))
    else out.push(full)
  }
  return out
}

export function realDeps(): Deps {
  return {
    run: (cmd, args, opts = {}) => new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env },
        stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
        windowsVerbatimArguments: opts.verbatim === true,
      })
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      let stdout = ''
      let stderr = ''
      child.stdout?.on('data', d => { stdout += d })
      child.stderr?.on('data', d => { stderr += d })
      child.on('error', reject)
      child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }))
    }),
    readFile: path => fs.readFile(path, 'utf8'),
    writeFile: (path, data) => fs.writeFile(path, data, 'utf8'),
    exists: path => fs.access(path).then(() => true, () => false),
    fileSize: async path => (await fs.stat(path)).size,
    listFiles: walk,
    copyFile: (from, to) => fs.copyFile(from, to),
    mkdirp: async path => { await fs.mkdir(path, { recursive: true }) },
    makeTempDir: prefix => fs.mkdtemp(join(tmpdir(), prefix)),
    removeFile: path => fs.rm(path, { force: true }),
    removeDir: path => fs.rm(path, { recursive: true, force: true }),
    fetchText: async url => {
      const res = await fetch(url)
      if (res.status === 404) return null
      if (!res.ok) throw new Error(`GET ${url} failed with status ${res.status}`)
      return res.text()
    },
    promptSecret: readSecret,
    confirm: async (question, expected) => (await readLine(question)) === expected,
    log: line => { console.log(line) },
    platform: process.platform,
    homeDir: homedir(),
    env: process.env,
    now: () => new Date(),
  }
}
