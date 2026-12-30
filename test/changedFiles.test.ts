import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { uncommittedProblem } from '../src/checks.js'
import { realDeps, type Deps } from '../src/deps.js'
import { fakeDeps } from './fakeDeps.js'

/** Against a real git: what counts as a change is git's call, not ours. */
describe('uncommittedProblem with a real repo', () => {
  let dir: string
  let deps: Deps
  const git = async (...args: string[]) => {
    const r = await deps.run('git', args)
    if (r.code !== 0) throw new Error(r.stderr)
    return r.stdout
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'trk-git-'))
    const real = realDeps()
    deps = { ...real, run: (cmd, args, opts) => real.run(cmd, args, { ...opts, cwd: dir }) }
    await git('init', '-q')
    for (const [key, value] of [['user.name', 't'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'true']] as const) await git('config', key, value)
    await writeFile(join(dir, 'schema.json'), '{\n  "a": 1\n}\n')
    await writeFile(join(dir, 'año.txt'), 'x\n')
    await git('add', '.')
    await git('commit', '-qm', 'first')
    // A fresh checkout on Windows: CRLF in the working tree.
    await rm(join(dir, 'schema.json'))
    await git('checkout', '--', 'schema.json')
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('a file rewritten with other line endings is not a change, even though git status lists it', async () => {
    await writeFile(join(dir, 'schema.json'), '{\n  "a": 1\n}\n')
    expect(await git('status', '--porcelain')).toContain('schema.json')
    expect(await uncommittedProblem(deps)).toBeNull()
  })

  it('names files with new content, staged, deleted or with accents', async () => {
    await writeFile(join(dir, 'schema.json'), '{\n  "a": 2\n}\n')
    expect(await uncommittedProblem(deps)).toContain('(schema.json)')
    await git('add', 'schema.json')
    await rm(join(dir, 'año.txt'))
    const problem = await uncommittedProblem(deps)
    expect(problem).toContain('schema.json')
    expect(problem).toContain('año.txt')
  })

  it('untracked files do not count', async () => {
    await writeFile(join(dir, 'notes.md'), 'x')
    expect(await uncommittedProblem(deps)).toBeNull()
  })
})

describe('uncommittedProblem', () => {
  it('lists five files and counts the rest', async () => {
    const deps = fakeDeps()
    deps.responses['git diff'] = { stdout: [1, 2, 3, 4, 5, 6, 7].map(n => `1\t0\tf${n}\0`).join('') }
    expect(await uncommittedProblem(deps)).toContain('(f1, f2, f3, f4, f5 and 2 more)')
  })

  it('a git failure is never taken for a clean tree', async () => {
    const deps = fakeDeps()
    deps.responses['git diff'] = { code: 128, stderr: 'fatal: bad index\n' }
    await expect(uncommittedProblem(deps)).rejects.toThrow('git diff failed: fatal: bad index')
  })
})
