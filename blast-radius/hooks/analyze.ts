// Pure: turns a shell command into the risks it carries and the read-only
// commands that show how far each one reaches. No `$`, so tests import it as is.

export type Check = { label: string; argv: string[]; cwd?: string; countOnly?: true }
export type Risk = { reason: string; checks: Check[] }

const SQL_WIPE = /\b(drop\s+(table|database|schema)|truncate\s+table|delete\s+from\s+\w+\s*(;|$|"|'))/i
const MIGRATION = /\b(flyway\s+(migrate|clean)|liquibase\s+update|prisma\s+migrate|alembic\s+upgrade|rails\s+db:|knex\s+migrate|sequelize\s+db:migrate)/i
const WIDE = ['/', '/*', '~', '~/', '.', '..', '*']
// Git's global options that take the next word as their value: `git -c a=b branch -D x` is still branch.
const GIT_VALUE_OPTIONS = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source', '--shallow-file'])
// Push options whose value is the next word, so it is not read as the remote or a branch.
const PUSH_VALUE_OPTIONS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec'])
// Branch options that take the next word as their value: `--sort -committerdate` is no -d. Options whose value
// needs `=` (--abbrev) are not here, so the word after them is still read.
const BRANCH_VALUE_OPTIONS = new Set(['--sort', '--format', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--set-upstream-to', '-u'])
// An alias set in the same command runs a command this reader never sees.
const ALIAS_IN_ENV = /^GIT_CONFIG_(?:KEY_\d+=alias\.|PARAMETERS=.*alias\.)/i

// A backslash-newline (or one before CRLF, or a final backslash) is read
// differently by the shell depending on quotes, heredocs, comments and the shell
// itself. Instead of mirroring that, read the command several ways and report
// every risk any reading finds: lines joined, lines kept apart, and the
// continuation as a space (the reading before 0.7.0). A final backslash is
// dropped in each, as bash and zsh do. Other commands read exactly as before.
const CONTINUATION = /\\\r?\n/g
// One command may need one continuation read as a line break and another as a
// join (`ls #c \<nl>git re\<nl>set --hard`), which no single reading gives. If
// the joined text names anything a rule keys on, or a continuation sits inside
// a word, ask anyway.
const UNREADABLE: Risk = { reason: 'Line continuation blast-radius cannot read (it names a command a rule checks); rewrite it without backslash-newline', checks: [] }

// The first word each rule reads, and the words read anywhere in a command.
const COMMAND_RULES: Record<string, (args: string[]) => Risk | undefined> = { rm, git, kubectl }
const WORD_RULES = ['git', 'gh']
const WORD_RULE = new RegExp(`^(?:.*\\/)?(${WORD_RULES.join('|')})$`)
const KEYWORDS = new Set([...Object.keys(COMMAND_RULES), ...WORD_RULES])

function namesRule(text: string): boolean {
  if (SQL_WIPE.test(text) || MIGRATION.test(text)) return true
  return text.replace(/['"]/g, '').split(/[\s\\;&|(){}`<>]+/).some(word =>
    ALIAS_IN_ENV.test(word) || KEYWORDS.has(word.slice(word.lastIndexOf('/') + 1)))
}

export function analyze(command: string): Risk[] {
  if (!/\\\r?\n|\\$/.test(command)) return analyzeText(command)
  const text = command.replace(/\\$/, '')
  const risks: Risk[] = []
  const seen = new Set<string>()
  for (const reading of ['', '\n', ' ']) {
    for (const risk of analyzeText(text.replace(CONTINUATION, reading))) {
      const key = JSON.stringify(risk)
      if (!seen.has(key)) { seen.add(key); risks.push(risk) }
    }
  }
  // A continuation glued to text on both sides (`ls #c\<nl>r\<nl>m`, `x\<CR><nl>rm`)
  // may join or split words depending on what came before, so no word list is safe.
  if (namesRule(text.replace(CONTINUATION, '')) || /\S\\\r?\n\S/.test(text)) risks.push(UNREADABLE)
  return risks
}

function analyzeText(command: string): Risk[] {
  const risks: Risk[] = []
  if (SQL_WIPE.test(command)) risks.push({ reason: 'SQL that drops or wipes data (no dry run possible)', checks: [] })
  if (MIGRATION.test(command)) risks.push({ reason: 'Database migration (no dry run possible)', checks: [] })

  // Follows `cd dir && ...` so each check runs where the command would. Each line
  // and each `&` starts a new command too, so a later line is not read as rm targets.
  let cwd: string | undefined
  for (const segment of command.split(/&&|\|\||;|\||\n|(?<![<>])&(?!>)/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean)
    while (words[0] && (words[0] === 'sudo' || /^\w+=/.test(words[0]))) words.shift()
    const [cmd, ...args] = words
    if (!cmd) continue
    if (cmd === 'cd' && args[0]) {
      cwd = args[0].startsWith('/') || !cwd ? args[0] : `${cwd}/${args[0]}`
      continue
    }
    const risk = Object.hasOwn(COMMAND_RULES, cmd) ? COMMAND_RULES[cmd]!(args) : undefined
    if (risk) risks.push({ ...risk, checks: risk.checks.map(c => (c.cwd || !cwd ? c : { ...c, cwd })) })
  }

  // Branch deletion is never automatic, so a git or gh word anywhere counts, not only a command's first word: after
  // xargs, `do` or `then`, a wrapper and its options, `\git`, inside quotes (`bash -c '…'`), a substitution or a
  // subshell. Text that only mentions such a command (a commit message) asks too.
  // `{}` (xargs) and `{owner}` (gh) stand for part of a word, so they stay in it: `gh api repos/{owner}/{repo}/git/refs/…`.
  const flat = command.replace(/['"\\]/g, '').replace(/\{[\w-]*\}/g, 'ARG').replace(/[(){}`]/g, ';')
  for (const segment of flat.split(/&&|\|\||;|\||\n|(?<![<>])&(?!>)/)) {
    const words = segment.trim().split(/\s+/)
    words.forEach((word, k) => {
      const name = WORD_RULE.exec(word)?.[1]
      const risk = ALIAS_IN_ENV.test(word) ? ALIAS
        : name === 'git' ? branchDeletion(gitWords(words.slice(k + 1)))
        : name === 'gh' ? ghBranchDeletion(words.slice(k + 1))
        : undefined
      if (risk && !risks.some(r => r.reason === risk.reason)) risks.push(risk)
    })
  }
  return risks
}

function rm(args: string[]): Risk | undefined {
  const isRecursive = args.some(a => a === '--recursive' || /^-[a-zA-Z]*[rR]/.test(a))
  const paths = args.filter(a => !a.startsWith('-'))
  if (!isRecursive || paths.length === 0) return undefined
  const isWide = paths.some(p => WIDE.includes(p))
  return {
    reason: `Recursive delete of ${paths.join(' ')}${isWide ? ' (VERY WIDE TARGET)' : ''}`,
    checks: [
      { label: 'size', argv: ['du', '-sh', '--', ...paths] },
      { label: 'files', argv: ['find', ...paths, '-type', 'f'], countOnly: true },
    ],
  }
}

function flags(opts: string[]) {
  return {
    has: (...names: string[]) => opts.some(o => names.includes(o)),
    short: (letter: string) => opts.some(o => new RegExp(`^-[a-zA-Z]*${letter}`).test(o)),
    // Git takes any unambiguous prefix of a long option (`--del` is --delete); an ambiguous one fails, so asking costs nothing.
    long: (name: string) => opts.some(o => o.length > 2 && name.startsWith(o.split('=')[0]!)),
  }
}

type GitWords = { cwd?: string; alias: boolean; sub?: string; opts: string[] }

function gitWords(args: string[]): GitWords {
  let cwd: string | undefined
  let alias = false
  // Quotes only group words here: `git push origin ':x'` deletes x.
  const rest = args.map(a => a.replace(/['"]/g, ''))
  while (rest[0]?.startsWith('-')) {
    const option = rest.shift()!
    if (option === '-C') cwd = rest.shift()
    else if (GIT_VALUE_OPTIONS.has(option)) {
      const value = rest.shift() ?? ''
      if ((option === '-c' || option === '--config-env') && /^alias\./i.test(value)) alias = true
    } else if (/^--config-env=alias\./i.test(option)) alias = true
  }
  const [sub, ...opts] = rest
  return { cwd, alias, sub, opts }
}

function git(args: string[]): Risk | undefined {
  const words = gitWords(args)
  const { cwd, sub, opts } = words
  const { has, short } = flags(opts)
  const at = (risk: Risk): Risk => (cwd ? { ...risk, checks: risk.checks.map(c => ({ ...c, cwd })) } : risk)

  const deletion = branchDeletion(words)
  if (deletion) return at(deletion)
  if (sub === 'reset' && has('--hard'))
    return at({
      reason: 'git reset --hard discards every uncommitted change',
      checks: [
        { label: 'uncommitted', argv: ['git', 'status', '--short'] },
        { label: 'diff', argv: ['git', 'diff', '--stat', 'HEAD'] },
      ],
    })
  if (sub === 'clean' && (short('f') || has('--force')))
    return at({
      reason: 'git clean deletes untracked files',
      checks: [{ label: 'would remove', argv: ['git', 'clean', '-n', ...(short('d') ? ['-d'] : []), ...(short('x') ? ['-x'] : [])] }],
    })
  if (sub === 'push' && opts.some(o => o === '-f' || o.startsWith('--force') || o.startsWith('+')))
    return at({
      reason: 'Force push rewrites the remote branch',
      checks: [{ label: 'remote commits lost', argv: ['git', 'log', '--oneline', 'HEAD..@{u}'] }],
    })
  if (sub === 'worktree' && opts[0] === 'remove')
    return at({ reason: 'git worktree remove deletes a working tree', checks: [{ label: 'worktrees', argv: ['git', 'worktree', 'list', '--porcelain'] }] })
  if ((sub === 'checkout' && has('--', '.')) || (sub === 'restore' && !has('--staged')))
    return at({ reason: `git ${sub} overwrites working-tree changes`, checks: [{ label: 'diff', argv: ['git', 'diff', '--stat'] }] })
  if (sub === 'stash' && (opts[0] === 'drop' || opts[0] === 'clear'))
    return at({ reason: `git stash ${opts[0]} loses stashed work`, checks: [{ label: 'stashes', argv: ['git', 'stash', 'list'] }] })
  return undefined
}

// The words a shell passes on as arguments: not redirects or their targets, and not a command substitution's words.
function argumentWords(opts: string[]): string[] {
  const out: string[] = []
  let depth = 0
  let tick = false
  let target = false
  for (const o of opts) {
    const opens = (o.match(/\$\(/g) ?? []).length
    const ticks = (o.match(/`/g) ?? []).length
    if (target) target = false
    else if (depth === 0 && !tick && /^(?:\d*(?:>>?|<)|&>>?)$/.test(o)) target = true
    else if (depth === 0 && !tick && !opens && !ticks && !/^(?:\d*[<>]|&>)/.test(o)) out.push(o)
    depth = Math.max(0, depth + opens - (o.match(/\)/g) ?? []).length)
    if (ticks % 2) tick = !tick
  }
  return out
}

const ALIAS: Risk = { reason: 'git runs an alias defined in the command, which blast-radius cannot read', checks: [] }

// Deleting, replacing or force-moving a branch or ref, here or on a remote, or an alias that could.
function branchDeletion({ alias, sub, opts }: GitWords): Risk | undefined {
  const { short, long } = flags(opts)
  if (alias || (sub === 'config' && opts.some(o => /^alias\./i.test(o)))) return ALIAS
  if (sub === 'push') {
    // --prune and --mirror delete every remote branch the push does not name.
    const pruning = long('--prune') || long('--mirror')
    if (!pruning && !short('d') && !long('--delete') && !opts.some(o => /^\+?:[^:]/.test(o))) return undefined
    const positional: string[] = []
    let repo: string | undefined
    for (let i = 0; i < opts.length; i++) {
      const o = opts[i]!
      if (o.startsWith('--repo=')) repo = o.slice('--repo='.length)
      else if (PUSH_VALUE_OPTIONS.has(o)) repo = o === '--repo' ? opts[++i] : (i++, repo)
      else if (!o.startsWith('-')) positional.push(o)
    }
    const remote = positional.shift() ?? repo ?? 'origin'
    const names = argumentWords(positional).map(r => r.replace(/^\+?:/, ''))
    // The remote goes into dry runs that run before the question, so an option-looking one gets none.
    const listed = !remote.startsWith('-')
    return pruning
      ? {
          reason: `Deleting remote branches on ${remote} that the push does not name (--prune or --mirror)`,
          checks: listed ? [{ label: `branches on ${remote}`, argv: ['git', 'branch', '-r', '--list', `${remote}/*`] }] : [],
        }
      : {
          reason: `Deleting remote branch ${names.join(' ') || 'named by a command'} on ${remote}`,
          checks: listed ? names.map(n => ({ label: `last commits of ${remote}/${n}`, argv: ['git', 'log', '--oneline', '-5', `${remote}/${n}`] })) : [],
        }
  }
  if (sub === 'branch') {
    // Left to right, a value option uses up the next word, even one that looks like an option (`--sort --sort -D`).
    // After `--` or `--end-of-options` every word is a branch name.
    const words: string[] = []
    let ended = false
    for (let i = 0; i < opts.length; i++) {
      words.push(opts[i]!)
      if (opts[i] === '--' || opts[i] === '--end-of-options') ended = true
      else if (!ended && BRANCH_VALUE_OPTIONS.has(opts[i]!)) i++
    }
    const { has, short, long } = flags(words)
    const names = argumentWords(words).filter(o => !o.startsWith('-'))
    if (short('d') || short('D') || long('--delete')) {
      const force = short('D') || short('f') || has('--force')
      return {
        reason: `${force ? 'Force-deleting' : 'Deleting'} branch ${names.join(' ')}`.trim(),
        checks: names.map(n => ({ label: `unpushed on ${n}`, argv: ['git', 'log', '--oneline', n, '--not', '--remotes'] })),
      }
    }
    // -M, -C and -f point an existing branch elsewhere; where it pointed is lost.
    if (short('M') || short('C') || short('f') || long('--force'))
      return {
        reason: `Replacing branch ${names.join(' ')}`.trim(),
        checks: names.map(n => ({ label: `last commits of ${n}`, argv: ['git', 'log', '--oneline', '-5', n] })),
      }
  }
  // checkout -B and switch -C (--force-create) point an existing branch elsewhere, like branch -f. A bare --force
  // is switch's own option, not a prefix of --force-create.
  if (sub === 'checkout' || sub === 'switch') {
    const letter = sub === 'checkout' ? 'B' : 'C'
    const at = opts.findIndex(o => new RegExp(`^-[a-zA-Z]*${letter}`).test(o) ||
      (sub === 'switch' && o.split('=')[0]!.length > '--force'.length && '--force-create'.startsWith(o.split('=')[0]!)))
    if (at >= 0) {
      const flag = opts[at]!
      const attached = flag.startsWith('--') ? flag.split('=')[1] : flag.slice(flag.indexOf(letter) + 1)
      const name = attached || opts[at + 1] || ''
      // The name goes into a dry run that runs before the question, so an option-looking word gets none.
      const named = name !== '' && !name.startsWith('-')
      return {
        reason: `Replacing branch ${named ? name : ''}`.trim(),
        checks: named ? [{ label: `last commits of ${name}`, argv: ['git', 'log', '--oneline', '-5', name] }] : [],
      }
    }
  }
  if (sub === 'update-ref' && long('--stdin')) return { reason: 'git update-ref --stdin can delete any ref', checks: [] }
  if (sub === 'update-ref' && short('d')) {
    const refs = opts.filter(o => !o.startsWith('-'))
    return {
      reason: `Deleting ref ${refs[0] ?? ''}`.trim(),
      checks: refs.slice(0, 1).map(r => ({ label: `last commits of ${r}`, argv: ['git', 'log', '--oneline', '-5', r] })),
    }
  }
  return undefined
}

function ghBranchDeletion(args: string[]): Risk | undefined {
  const words = args.map(a => a.replace(/['"]/g, ''))
  const { short } = flags(words)
  if (words[0] === 'pr' && (words[1] === 'merge' || words[1] === 'close') && (short('d') || words.some(w => /^--delete-branch(?:=(?!false$).*)?$/i.test(w))))
    return { reason: `gh pr ${words[1]} --delete-branch deletes the branch here and on GitHub`, checks: [] }
  const deletes = words.some((w, i) => (/^(-X|--method)$/.test(w) && /^delete$/i.test(words[i + 1] ?? '')) || /^(-X=?|--method=)DELETE$/i.test(w))
  if (words[0] === 'api' && deletes && words.some(w => w.includes('git/refs')))
    return { reason: 'gh api deletes a ref on GitHub', checks: [] }
  return undefined
}

function kubectl(args: string[]): Risk | undefined {
  if (args[0] !== 'delete') return undefined
  return {
    reason: 'kubectl delete removes cluster resources',
    checks: [{ label: 'would delete', argv: ['kubectl', ...args, '--dry-run=client', '-o', 'name'] }],
  }
}
