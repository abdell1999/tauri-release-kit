import { parseArgs } from './args.js'
import { runCommand, USAGE } from './commands.js'
import { realDeps } from './deps.js'

const { command, positional, flags, problems } = parseArgs(process.argv.slice(2))
if (problems.length > 0) {
  for (const p of problems) console.log(`✗ ${p}`)
  console.log(USAGE)
  process.exitCode = 2
} else {
  process.exitCode = await runCommand(command, positional, flags, realDeps(), process.cwd())
}
