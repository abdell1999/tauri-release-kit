import { describe, expect, it } from 'vitest'
import { shellCommand } from '../src/build.js'
import { realDeps } from '../src/deps.js'

describe.runIf(process.platform === 'win32')('realDeps.run through cmd.exe', () => {
  it('passes a command line with inner quotes to cmd.exe untouched', async () => {
    const { cmd, args, verbatim } = shellCommand('win32', 'node -e "console.log(\'a b\')"')
    const r = await realDeps().run(cmd, args, { verbatim })
    expect({ code: r.code, stdout: r.stdout.trim(), stderr: r.stderr.trim() }).toEqual({ code: 0, stdout: 'a b', stderr: '' })
  })

  it('runs node -p "1+1"', async () => {
    const { cmd, args, verbatim } = shellCommand('win32', 'node -p "1+1"')
    const r = await realDeps().run(cmd, args, { verbatim })
    expect({ code: r.code, stdout: r.stdout.trim() }).toEqual({ code: 0, stdout: '2' })
  })
})
