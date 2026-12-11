import { describe, expect, it } from 'vitest'
import { parseArgs } from '../src/args.js'

describe('parseArgs', () => {
  it('parses flags and positional version', () => {
    const r = parseArgs(['release', '1.2.3', '--skip-linux', '--notes-file', 'NOTES.md', '--key=~/k.key', '--yes'])
    expect(r.problems).toEqual([])
    expect(r.command).toBe('release')
    expect(r.positional).toEqual(['1.2.3'])
    expect(r.flags).toMatchObject({ skipLinux: true, skipWindows: false, notesFile: 'NOTES.md', key: '~/k.key', yes: true, dryRun: false })
  })

  it('unknown flag is a problem', () => {
    const r = parseArgs(['release', '1.2.3', '--bogus'])
    expect(r.problems.join('\n')).toContain('--bogus')
  })

  it('a value flag without its value is a problem', () => {
    expect(parseArgs(['manifest', '--merge']).problems.join('\n')).toContain('--merge')
    expect(parseArgs(['manifest', '--merge', '--yes']).problems.join('\n')).toContain('--merge')
  })

  it('--dry-run sets dryRun', () => {
    expect(parseArgs(['publish', '--dry-run']).flags.dryRun).toBe(true)
  })

  it('--help and --version become commands', () => {
    expect(parseArgs(['--help']).command).toBe('help')
    expect(parseArgs([]).command).toBe('help')
    expect(parseArgs(['--version']).command).toBe('version')
  })
})
