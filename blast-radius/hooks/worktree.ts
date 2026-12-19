// Worktree removals nobody needs to confirm, in attended sessions and for
// unattended workers alike. A removal, with or without --force, runs unasked
// only when the registered linked worktree holds nothing the removal would
// lose: `git status` shows no modified, staged or untracked file (whatever the
// repository's status settings), it has no submodules, it is not locked, and a
// detached HEAD is still on a branch or tag. Only ignored files can go. The
// command proceeds without the question only when every risk it carries is
// such a removal; branch deletion is a risk of its own and keeps the question.
// The text is read with the strict reader in unattended.ts and never run: the
// main worktree, a path git does not list, or anything the reader cannot
// follow keeps the question.
import type { EngineInterface } from 'claude-code'

import type { Risk } from './analyze'
import { absolute, expand, segments } from './unattended'

const REMOVE = 'git worktree remove deletes a working tree'

type Removal = { repository: string; target: string; word: string }
type Listed = { path: string; locked: boolean; detached: boolean }

export async function worktreeReason($: EngineInterface, command: string, risks: Risk[]): Promise<string | undefined> {
  if (!risks.length || risks.some(risk => risk.reason !== REMOVE)) return undefined
  try {
    const [home, cwd, cdpath] = await Promise.all([$.env.get('HOME'), $.session.cwd(), $.env.get('CDPATH')])
    if (!home?.startsWith('/') || !cwd.startsWith('/')) return undefined
    const removals = plan(withoutOutputFilters(command), cwd, home, !!cdpath)
    if (removals.length !== risks.length) return undefined
    const removed: string[] = []
    for (const { repository, target, word } of removals) {
      const path = await canonical($, target)
      const listed = await worktrees($, repository)
      const resolved = await Promise.all(listed.map(async w => ({ ...w, path: await canonical($, w.path).catch(() => w.path) })))
      const [main, ...linked] = resolved
      const entry = linked.find(w => w.path === path)
      if (path === main!.path || !entry || entry.locked) return undefined
      // Git removes what it finds first: a worktree whose path ends in the word as typed (find_worktree_by_suffix),
      // then the path. Another worktree inside the target goes with it.
      if (resolved.some((w, i) => w.path !== path && (endsWith(listed[i]!.path, word) || endsWith(w.path, word) || w.path.startsWith(`${path}/`)))) return undefined
      if (await holdsWork($, path) || (entry.detached && await orphansCommits($, path))) return undefined
      removed.push(path)
    }
    return `blast-radius: auto-proceed without asking because every git worktree remove names a registered linked worktree that holds nothing it would lose (no modified, staged or untracked files, no submodules, not locked, commits on a branch): ${removed.join(', ')}`
  } catch {
    return undefined
  }
}

// Agents often end a command with `2>&1 | tail -3`. Before the strict reader
// sees the command, drop only these output filters outside quotes: a word
// that sends stderr to stdout or output to /dev/null, and pipes into cat, or
// into head or tail with at most a line count, that end the whole command. A
// pipe anywhere else would run the part before it in a subshell (a `cd` there
// changes nothing), so it stays and the strict reader refuses it, as it does
// any other |, &, < or >.
const REDIRECT = /^(?:2>&1|[12]?>[ \t]*\/dev\/null|&>[ \t]*\/dev\/null)(?=[ \t]|;|&&|\n|$)/
const PIPE_FILTER = /^[ \t]*(?:cat|(?:head|tail)(?:[ \t]+(?:-n[ \t]*\d+|-\d+))?)[ \t]*$/

export function withoutOutputFilters(command: string): string {
  let out = ''
  let quote = ''
  let wordStart = true
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (quote) {
      out += c
      if (c === '\\' && quote === '"') out += command[++i] ?? ''
      else if (c === quote) quote = ''
      continue
    }
    if (c === '\\') { out += c + (command[++i] ?? ''); wordStart = false; continue }
    if (c === '"' || c === "'") { quote = c; out += c; wordStart = false; continue }
    if (wordStart) {
      const redirect = command.slice(i).match(REDIRECT)
      if (redirect) { i += redirect[0].length - 1; continue }
    }
    if (c === '|' && command[i + 1] !== '|' && command[i - 1] !== '|' && command.slice(i + 1).split('|').every(part => PIPE_FILTER.test(part))) return out
    out += c
    wordStart = /\s|;/.test(c) || (c === '&' && command[i - 1] === '&')
  }
  return out
}

// Allows only variable assignments, a leading `cd` chain, `git worktree prune`
// and `git worktree list` (they change nothing a person made), and
// `git worktree remove [-f|--force] [--] <path>`. Returns each removal's
// repository directory and absolute target; --force changes nothing, because
// the same checks hold for every removal.
function plan(command: string, cwd: string, home: string, cdpath: boolean): Removal[] {
  const parsed = segments(command)
  const variables = new Map<string, string>()
  const removals: Removal[] = []
  for (let i = 0; i < parsed.length; i++) {
    const { words } = parsed[i]!
    if (!words.length) continue
    if (words.every(w => /^[A-Za-z_]\w*=/.test(w))) {
      if (parsed[i - 1]?.after === '&&') throw new Error('conditional variable assignment')
      for (const word of words) {
        const at = word.indexOf('=')
        const name = word.slice(0, at)
        if (/^(HOME|PATH|CDPATH|IFS|ENV|BASH_ENV|GLOBIGNORE|SHELLOPTS|BASHOPTS)$|^(GIT_|LD_|DYLD_)/.test(name)) throw new Error('assignment changes shell or git execution context')
        variables.set(name, expand(word.slice(at + 1), variables, home))
      }
      continue
    }
    const [cmd, ...args] = words.map(w => expand(w, variables, home))
    if (cmd === 'cd') {
      if (args.length !== 1 || parsed.slice(i, -1).some(s => s.after !== '&&')) throw new Error('ambiguous directory change')
      // With CDPATH set, the shell may change to a different folder of the same name.
      if (cdpath && !args[0]!.startsWith('/')) throw new Error('CDPATH decides a relative cd')
      cwd = absolute(args[0]!, cwd)
      continue
    }
    // Another command could empty the worktree first (`git checkout -f`), so
    // nothing but removals and worktree bookkeeping may share the chain.
    if (cmd !== 'git') throw new Error('only git worktree commands are followed')
    let at = cwd
    while (args[0]?.startsWith('-')) {
      if (args.shift() !== '-C' || !args[0]) throw new Error('unsupported git option')
      at = absolute(args.shift()!, at)
    }
    const [sub, action, ...rest] = args
    if (sub !== 'worktree') throw new Error('other git command')
    if (action === 'prune' || action === 'list') {
      if (rest.some(a => !['-v', '--verbose', '-n', '--dry-run', '--porcelain'].includes(a))) throw new Error('unsupported worktree bookkeeping option')
      continue
    }
    if (action !== 'remove') throw new Error('other worktree command')
    let ended = false
    const targets: string[] = []
    for (const word of rest) {
      if (!ended && word === '--') { ended = true; continue }
      if (!ended && (word === '-f' || word === '--force')) continue
      if (!ended && word.startsWith('-')) throw new Error('unsupported worktree option')
      targets.push(word)
    }
    if (targets.length !== 1) throw new Error('one worktree per remove')
    removals.push({ repository: at, target: absolute(targets[0]!, at), word: targets[0]! })
  }
  return removals
}

// Git's suffix match, without case so it also covers case-insensitive file systems.
function endsWith(path: string, word: string): boolean {
  const suffix = word.replace(/\/+$/, '').toLowerCase()
  const lower = path.toLowerCase()
  return suffix !== '' && lower.endsWith(suffix) && (lower.length === suffix.length || lower[lower.length - suffix.length - 1] === '/')
}

async function worktrees($: EngineInterface, repository: string): Promise<Listed[]> {
  const ran = await $.process.run(['git', 'worktree', 'list', '--porcelain'], { cwd: repository, timeoutMs: 5_000 })
  if (ran.exitCode !== 0 || ran.isStdoutTruncated) throw new Error(`cannot list worktrees of ${repository}`)
  const listed: Listed[] = []
  for (const line of ran.stdout.split('\n')) {
    if (line.startsWith('worktree ')) listed.push({ path: line.slice('worktree '.length), locked: false, detached: false })
    else if ((line === 'locked' || line.startsWith('locked ')) && listed.length) listed[listed.length - 1]!.locked = true
    else if (line === 'detached' && listed.length) listed[listed.length - 1]!.detached = true
  }
  if (!listed.length || listed.some(w => !w.path.startsWith('/'))) throw new Error('unexpected worktree list')
  return listed
}

// Modified, staged or untracked (not ignored) files, whatever status.showUntrackedFiles or a submodule's
// ignore setting says, and any submodule: its commits may live only in this worktree's git directory.
async function holdsWork($: EngineInterface, path: string): Promise<boolean> {
  return (await gitOut($, path, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])) !== ''
    || (await gitOut($, path, ['submodule', 'status'])) !== ''
}

// A detached HEAD that no branch, remote branch or tag contains: removing the worktree would orphan its commits.
async function orphansCommits($: EngineInterface, path: string): Promise<boolean> {
  return (await gitOut($, path, ['for-each-ref', '--count=1', '--contains', 'HEAD', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'])) === ''
}

async function gitOut($: EngineInterface, path: string, args: string[]): Promise<string> {
  const ran = await $.process.run(['git', ...args], { cwd: path, timeoutMs: 10_000 })
  if (ran.exitCode !== 0 || ran.isStdoutTruncated) throw new Error(`cannot run git ${args[0]} in ${path}`)
  return ran.stdout.trim()
}

async function canonical($: EngineInterface, path: string): Promise<string> {
  const ran = await $.process.run(['realpath', '--', path], { timeoutMs: 5_000 })
  const resolved = ran.stdout.replace(/\n$/, '')
  if (ran.exitCode !== 0 || ran.isStdoutTruncated || !resolved.startsWith('/') || /[\n\r\0]/.test(resolved)) throw new Error(`cannot resolve ${path}`)
  return resolved.replace(/\/+$/, '') || '/'
}
