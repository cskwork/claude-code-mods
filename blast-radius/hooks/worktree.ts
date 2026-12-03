// Worktree removals nobody needs to confirm. Without --force, git refuses to
// remove a worktree that has modified or untracked files, so a plain
// `git worktree remove` of a registered linked worktree can lose only ignored
// files. The command proceeds without the question only when every risk it
// carries is such a removal. Unattended workers keep their allowlist. The text is read with the strict reader in
// unattended.ts and never run: --force, the main worktree, a path git does not
// list, or anything the reader cannot follow keeps the Proceed/Cancel question.
import type { EngineInterface } from 'claude-code'

import type { Risk } from './analyze'
import { absolute, expand, segments } from './unattended'

const REMOVE = 'git worktree remove deletes a working tree'

type Removal = { repository: string; target: string }

export async function worktreeReason($: EngineInterface, command: string, risks: Risk[]): Promise<string | undefined> {
  if (!risks.length || risks.some(risk => risk.reason !== REMOVE)) return undefined
  try {
    const [home, cwd] = await Promise.all([$.env.get('HOME'), $.session.cwd()])
    if (!home?.startsWith('/') || !cwd.startsWith('/')) return undefined
    const removals = plan(command, cwd, home)
    if (removals.length !== risks.length) return undefined
    const removed: string[] = []
    for (const { repository, target } of removals) {
      const path = await canonical($, target)
      const listed = await worktrees($, repository)
      const [main, ...linked] = await Promise.all(listed.map(p => canonical($, p).catch(() => p)))
      if (path === main || !linked.includes(path)) return undefined
      removed.push(path)
    }
    return `blast-radius: auto-proceed without asking because every git worktree remove (without --force) names a registered linked worktree, which git refuses to remove while it has modified or untracked files: ${removed.join(', ')}`
  } catch {
    return undefined
  }
}

// Allows only variable assignments, a leading `cd` chain and `git worktree
// remove` without options. Returns each removal's repository directory and absolute target.
function plan(command: string, cwd: string, home: string): Removal[] {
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
      cwd = absolute(args[0]!, cwd)
      continue
    }
    // Another command could empty the worktree first (`git checkout -f`), so
    // nothing but removals may share the chain.
    if (cmd !== 'git') throw new Error('only git worktree remove is followed')
    let at = cwd
    while (args[0]?.startsWith('-')) {
      if (args.shift() !== '-C' || !args[0]) throw new Error('unsupported git option')
      at = absolute(args.shift()!, at)
    }
    const [sub, action, ...rest] = args
    if (sub !== 'worktree' || action !== 'remove') throw new Error('other worktree command')
    const targets = rest.filter(a => a !== '--')
    if (targets.length !== 1 || targets[0]!.startsWith('-') || rest.length - targets.length > 1) throw new Error('force or unsupported worktree option')
    removals.push({ repository: at, target: absolute(targets[0]!, at) })
  }
  return removals
}

async function worktrees($: EngineInterface, repository: string): Promise<string[]> {
  const ran = await $.process.run(['git', 'worktree', 'list', '--porcelain'], { cwd: repository, timeoutMs: 5_000 })
  if (ran.exitCode !== 0 || ran.isStdoutTruncated) throw new Error(`cannot list worktrees of ${repository}`)
  const listed = ran.stdout.split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length))
  if (!listed.length || listed.some(p => !p.startsWith('/'))) throw new Error('unexpected worktree list')
  return listed
}

async function canonical($: EngineInterface, path: string): Promise<string> {
  const ran = await $.process.run(['realpath', '--', path], { timeoutMs: 5_000 })
  const resolved = ran.stdout.replace(/\n$/, '')
  if (ran.exitCode !== 0 || ran.isStdoutTruncated || !resolved.startsWith('/') || /[\n\r\0]/.test(resolved)) throw new Error(`cannot resolve ${path}`)
  return resolved.replace(/\/+$/, '') || '/'
}
