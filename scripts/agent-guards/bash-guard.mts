/**
 * Claude Code PreToolUse hook for the Bash tool. Two guards, both described in
 * CLAUDE.md ("Test cadence" and "Workflow"):
 *
 * 1. Branch names. A branch the agent creates, renames to or pushes must be
 *    <type>/<slug>, e.g. fix/scan-abort-on-empty-mount. Pushing a branch that
 *    is already on the remote is still allowed, so open PRs keep working.
 *
 * 2. Test cadence. Whole-suite runs (npm test, npm run check, a bare vitest,
 *    the verify:* scripts...) are held back while the agent is still making
 *    changes. It finishes the whole unit of work first, then runs them as a
 *    checkpoint with PB_CHECKPOINT=1 in front. Runs on named files are never
 *    blocked.
 *
 * CI runs the branch rule on every PR from this repository with
 * `--check-branch <name>` (.github/workflows/branch-name.yml), so the rule lives
 * in one place.
 *
 * Exit code 2 blocks the command and returns stderr to the agent. Anything this
 * script cannot parse is let through: it is a speed bump for agents, not a
 * security boundary, and must never wedge a session.
 *
 * Runs on every Bash call, so it is started with plain `node` (built-in type
 * stripping) rather than tsx: keep it to one file, no imports outside node:,
 * and only erasable TypeScript syntax (no enums, namespaces or parameter
 * properties).
 */
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { text } from 'node:stream/consumers'

const BRANCH_TYPES = ['feat', 'fix', 'chore', 'docs', 'refactor', 'test', 'ci', 'perf', 'build']
const BRANCH_RE = new RegExp(`^(${BRANCH_TYPES.join('|')})/[a-z0-9]+(?:[.-][a-z0-9]+)*$`)
const MAX_BRANCH_LEN = 60
const EXEMPT_BRANCHES = new Set(['main', 'HEAD'])

const CHECKPOINT_VAR = 'PB_CHECKPOINT'
// npm scripts that run a whole suite (or several) rather than chosen files.
const BROAD_NPM_SCRIPTS = new Set([
  'test',
  't',
  'check',
  'test:unit',
  'test:integration',
  'test:watch',
])
const BROAD_NPM_PREFIXES = ['verify:']

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const PATH_LIKE = /[/\\]|\.(test|spec)\.|\.[cm]?[jt]sx?$/

// --------------------------------------------------------------------------
// Shell parsing: just enough of POSIX quoting to find simple commands.
// --------------------------------------------------------------------------

/** Split a shell command into simple commands, as token lists. */
function segments(command: string): string[][] {
  const result: string[][] = []
  let current: string[] = []
  let token = ''
  let inToken = false
  const endToken = () => {
    if (inToken) current.push(token)
    token = ''
    inToken = false
  }
  const endSegment = () => {
    endToken()
    if (current.length > 0) result.push(current)
    current = []
  }

  for (let i = 0; i < command.length; i++) {
    const c = command.charAt(i)
    if (c === "'") {
      const end = command.indexOf("'", i + 1)
      if (end === -1) throw new Error('unbalanced quote')
      token += command.slice(i + 1, end)
      inToken = true
      i = end
    } else if (c === '"') {
      inToken = true
      let j = i + 1
      for (; j < command.length && command.charAt(j) !== '"'; j++) {
        if (command.charAt(j) === '\\' && j + 1 < command.length) j++
        token += command.charAt(j)
      }
      if (j >= command.length) throw new Error('unbalanced quote')
      i = j
    } else if (c === '\\' && i + 1 < command.length) {
      i++
      if (command.charAt(i) !== '\n') token += command.charAt(i)
      inToken = true
    } else if (';&|()\n'.includes(c)) {
      endSegment()
    } else if (c === ' ' || c === '\t') {
      endToken()
    } else {
      token += c
      inToken = true
    }
  }
  endSegment()
  return result
}

/** Leading VAR=value assignments, and the rest of the command. */
function splitEnv(tokens: string[]): { env: Map<string, string>; cmd: string[] } {
  const env = new Map<string, string>()
  let cmd = tokens
  const takeAssignments = () => {
    for (let next = cmd[0]; next !== undefined && ASSIGNMENT.test(next); next = cmd[0]) {
      const eq = next.indexOf('=')
      env.set(next.slice(0, eq), next.slice(eq + 1))
      cmd = cmd.slice(1)
    }
  }
  takeAssignments()
  // `env FOO=1 cmd`, `command cmd`, `time cmd`
  while (['env', 'command', 'exec', 'time'].includes(cmd[0] ?? '')) {
    cmd = cmd.slice(1)
    takeAssignments()
  }
  return { env, cmd }
}

// --------------------------------------------------------------------------
// Branch names
// --------------------------------------------------------------------------

function branchProblem(name: string): string | null {
  if (EXEMPT_BRANCHES.has(name)) return null
  if (!BRANCH_RE.test(name)) return `'${name}' does not match <type>/<slug>`
  if (name.length > MAX_BRANCH_LEN) {
    return `'${name}' is longer than ${MAX_BRANCH_LEN} characters`
  }
  return null
}

/** For a `git ...` command: the directory from -C, and the subcommand's args. */
function gitArgs(tokens: string[]): { dir: string | null; args: string[] } | null {
  const [bin, ...args] = tokens
  if (bin === undefined || path.basename(bin) !== 'git') return null
  let dir: string | null = null
  // Global options before the subcommand; -C and friends take a value.
  for (let opt = args[0]; opt?.startsWith('-'); opt = args[0]) {
    args.shift()
    if (opt === '-C') dir = args.shift() ?? null
    else if (['-c', '--git-dir', '--work-tree'].includes(opt)) args.shift()
  }
  return { dir, args }
}

function optionValue(args: string[], flags: string[]): string | null {
  for (const [i, arg] of args.entries()) {
    const next = args[i + 1]
    if (flags.includes(arg) && next !== undefined) return next
    for (const flag of flags) {
      if (flag.startsWith('--') && arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1)
    }
  }
  return null
}

const positionals = (args: string[]) => args.filter((a) => !a.startsWith('-'))

function runGit(dir: string, ...args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim()
  } catch {
    return null
  }
}

/** Branch names this git command would create, rename to or push. */
function newBranchNames(tokens: string[], cwd: string): string[] {
  const git = gitArgs(tokens)
  if (!git || git.args.length === 0) return []
  const dir = git.dir ? path.resolve(cwd, git.dir) : cwd
  const [sub, ...rest] = git.args
  const one = (name: string | null) => (name ? [name] : [])

  switch (sub) {
    case 'checkout':
      return one(optionValue(rest, ['-b', '-B']))
    case 'switch':
      return one(optionValue(rest, ['-c', '-C', '--create', '--force-create']))
    case 'worktree':
      return rest[0] === 'add' ? one(optionValue(rest, ['-b', '-B'])) : []
    case 'branch': {
      if (rest.some((a) => ['-m', '-M', '--move'].includes(a))) {
        return positionals(rest).slice(-1)
      }
      // Listing, deleting, inspecting or configuring: nothing is created.
      if (rest.some((a) => a.startsWith('-'))) return []
      return positionals(rest).slice(0, 1)
    }
    case 'push':
      return pushTargets(rest, dir)
    default:
      return []
  }
}

function pushTargets(args: string[], dir: string): string[] {
  if (args.some((a) => ['-d', '--delete', '--tags', '--mirror', '--all'].includes(a))) return []
  const valueFlags = ['-o', '--push-option', '--repo', '--receive-pack', '--exec']
  const pos: string[] = []
  let skipValue = false
  for (const arg of args) {
    if (skipValue) skipValue = false
    else if (valueFlags.includes(arg)) skipValue = true
    else if (!arg.startsWith('-')) pos.push(arg)
  }
  const remote = pos[0] ?? 'origin'
  const current = runGit(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  const targets: string[] = []
  if (pos.length <= 1 && current) targets.push(current)
  for (const raw of pos.slice(1)) {
    const spec = raw.replace(/^\+/, '')
    let dst = spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : spec
    if (dst === 'HEAD' && current) dst = current
    if (dst.startsWith('refs/tags/')) continue
    dst = dst.replace(/^refs\/heads\//, '')
    if (dst) targets.push(dst)
  }
  // Already published: pushing more commits to it is fine.
  return targets.filter(
    (t) => runGit(dir, 'rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${t}`) === null,
  )
}

// --------------------------------------------------------------------------
// Test cadence
// --------------------------------------------------------------------------

const isBroadScript = (script: string) =>
  BROAD_NPM_SCRIPTS.has(script) || BROAD_NPM_PREFIXES.some((p) => script.startsWith(p))

/** Named files or directories make a run targeted; flags alone do not. */
const namesNoFiles = (args: string[]) => !args.some((a) => !a.startsWith('-') && PATH_LIKE.test(a))

function isBroadTestRun(tokens: string[]): boolean {
  const [first, ...rest] = tokens
  if (first === undefined) return false
  let head = path.basename(first)
  let args = rest

  if (['npm', 'pnpm', 'yarn'].includes(head)) {
    if (args[0] === 'test' || args[0] === 't') return true
    const script = args[1]
    if ((args[0] === 'run' || args[0] === 'run-script') && script !== undefined) {
      return isBroadScript(script)
    }
    return head === 'yarn' && args[0] !== undefined && isBroadScript(args[0])
  }

  if (head === 'npx' || head === 'pnpx') {
    args = args.filter((a) => !['--yes', '-y', '--no-install'].includes(a))
    const [bin, ...binArgs] = args
    if (bin === undefined) return false
    head = path.basename(bin)
    args = binArgs
  }

  if (head === 'vitest') {
    const sub = args[0] && !args[0].startsWith('-') ? args[0] : null
    if (sub && ['list', 'init', 'bench'].includes(sub)) return false
    if (sub && ['run', 'watch', 'dev', 'related'].includes(sub)) args = args.slice(1)
    return namesNoFiles(args)
  }

  if (head === 'playwright' && args[0] === 'test') return namesNoFiles(args.slice(1))

  return false
}

// --------------------------------------------------------------------------

const TEST_MESSAGE = `\
Held back: this runs a whole test suite, and the agent guide asks for whole-suite
runs only at checkpoints (CLAUDE.md, "Test cadence").

- Still implementing? Keep going. Finish every planned change for this unit of
  work (a screen, a feature slice, one planned step) before running anything.
- Unit finished? Run the tests for what you changed, e.g.
    npx vitest run --mode unit path/to/changed.test.ts
    npx vitest related --run --mode unit path/to/changed-file.ts
  Fix every failure from that run, then re-run only the failing files.
- At a checkpoint (unit done, or before reporting/committing): rerun with
  ${CHECKPOINT_VAR}=1 in front, e.g.  ${CHECKPOINT_VAR}=1 npm test
`

const branchMessage = (problems: string[]) => `\
Branch name refused: ${problems.join('; ')}.

Branches are <type>/<slug>: type is one of ${BRANCH_TYPES.join(', ')}; slug is lowercase
words joined by hyphens (dots allowed for versions), ${MAX_BRANCH_LEN} characters at most in all.
Examples: fix/scan-abort-on-empty-mount, feat/print-queue, chore/bump-drizzle.

Pick the type from what the change is (a bug fix is fix/, upkeep is chore/).
If this session started on a branch with another name (claude/..., codex/...),
rename it first:  git branch -m <type>/<slug>
`

type HookInput = { tool_name?: string; tool_input?: { command?: string }; cwd?: string }

function check(input: HookInput): string | null {
  if (input.tool_name !== 'Bash') return null
  const command = input.tool_input?.command ?? ''
  const cwd = input.cwd ?? process.cwd()

  let parsed: string[][]
  try {
    parsed = segments(command)
  } catch {
    return null // unbalanced quotes etc.: let the shell report it
  }

  const problems: string[] = []
  let blockedTests = false
  // Also allow `export PB_CHECKPOINT=1 && npm test`.
  const exported = new RegExp(`\\bexport\\s+${CHECKPOINT_VAR}=1\\b`).test(command)
  for (const tokens of parsed) {
    const { env, cmd } = splitEnv(tokens)
    for (const name of newBranchNames(cmd, cwd)) {
      const problem = branchProblem(name)
      if (problem) problems.push(problem)
    }
    if (isBroadTestRun(cmd) && env.get(CHECKPOINT_VAR) !== '1' && !exported) blockedTests = true
  }

  if (problems.length > 0) return branchMessage(problems)
  if (blockedTests) return TEST_MESSAGE
  return null
}

const ciBranchMessage = (problem: string) => `\
Branch name refused: ${problem}.

Branches are <type>/<slug>: type is one of ${BRANCH_TYPES.join(', ')}; slug is lowercase
words joined by hyphens (dots allowed for versions), ${MAX_BRANCH_LEN} characters at most in all.
See "Workflow" in CLAUDE.md.

GitHub cannot change a pull request's branch. Push the work under a new name and open
a new pull request from it:
  git branch -m <type>/<slug> && git push -u origin <type>/<slug>
`

if (process.argv[2] === '--check-branch') {
  // CI mode (.github/workflows/branch-name.yml): the same rule, applied to a PR's
  // branch, so it also covers people and agents that do not run this hook.
  const name = process.argv[3] ?? ''
  const problem = branchProblem(name)
  if (problem) {
    process.stderr.write(ciBranchMessage(problem))
    process.exitCode = 1
  } else {
    console.log(`Branch name follows <type>/<slug>: ${name}`)
  }
} else {
  try {
    const message = check(JSON.parse(await text(process.stdin)) as HookInput)
    if (message) {
      process.stderr.write(message)
      // Exit code 2 is what blocks the command and returns stderr to the agent.
      process.exit(2)
    }
  } catch {
    // Never block on a bug in the guard itself.
  }
}
