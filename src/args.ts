export interface Flags {
  dryRun: boolean
  skipPreflight: boolean
  skipWindows: boolean
  skipLinux: boolean
  notesFile?: string
  key?: string
  yes: boolean
  merge?: string
  baseUrl?: string
  allowTestBuild: boolean
  previousRef?: string
  windows: boolean
  linux: boolean
}

type BoolFlag = 'dryRun' | 'skipPreflight' | 'skipWindows' | 'skipLinux' | 'yes' | 'allowTestBuild' | 'windows' | 'linux'
type ValueFlag = 'notesFile' | 'key' | 'merge' | 'baseUrl' | 'previousRef'

const BOOL_FLAGS: Record<string, BoolFlag> = {
  '--dry-run': 'dryRun',
  '--skip-preflight': 'skipPreflight',
  '--skip-windows': 'skipWindows',
  '--skip-linux': 'skipLinux',
  '--yes': 'yes',
  '-y': 'yes',
  '--allow-test-build': 'allowTestBuild',
  '--windows': 'windows',
  '--linux': 'linux',
}

const VALUE_FLAGS: Record<string, ValueFlag> = {
  '--notes-file': 'notesFile',
  '--key': 'key',
  '--merge': 'merge',
  '--base-url': 'baseUrl',
  '--previous-ref': 'previousRef',
}

export function emptyFlags(): Flags {
  return {
    dryRun: false, skipPreflight: false, skipWindows: false, skipLinux: false, yes: false,
    allowTestBuild: false, windows: false, linux: false,
  }
}

/**
 * Splits the command line into a command, its positional arguments and flags.
 * `--help` and `--version` anywhere (or no arguments at all) become the commands `help` and `version`.
 * Unknown flags and value flags without a value are returned as problems.
 */
export function parseArgs(argv: string[]): { command: string; positional: string[]; flags: Flags; problems: string[] } {
  const flags = emptyFlags()
  const problems: string[] = []
  const words: string[] = []
  let help = false
  let version = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') { help = true; continue }
    if (arg === '--version' || arg === '-v') { version = true; continue }
    if (!arg.startsWith('-') || arg === '-') { words.push(arg); continue }

    const eq = arg.indexOf('=')
    const name = eq > 0 ? arg.slice(0, eq) : arg
    const bool = BOOL_FLAGS[name]
    if (bool) {
      if (eq > 0) problems.push(`${name} takes no value`)
      else flags[bool] = true
      continue
    }
    const key = VALUE_FLAGS[name]
    if (!key) { problems.push(`unknown option ${name}`); continue }
    let value: string | undefined
    if (eq > 0) value = arg.slice(eq + 1)
    else if (i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) value = argv[++i]
    if (value === undefined || value === '') problems.push(`${name} needs a value`)
    else flags[key] = value
  }

  const command = help ? 'help' : version ? 'version' : words[0] ?? 'help'
  const positional = help || version ? [] : words.slice(1)
  return { command, positional, flags, problems }
}
