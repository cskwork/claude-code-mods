import type { EngineInterface } from 'claude-code'

import { analyze } from './analyze'

// `words` is the first command of the segment. With `filters`, a segment may
// also be a pipeline (`pipeline` holds every command) and may discard output
// (`2>/dev/null`, `>/dev/null`, `2>&1`); `filtered` marks either. Callers
// must only accept a filtered segment that is read-only.
type Segment = { words: string[]; after?: string; pipeline?: string[][]; filtered?: boolean }

// A deliberately small shell subset. Never run the command to expand it: an
// unsupported construct must keep the human-confirmation requirement.
export function segments(command: string, filters = false): Segment[] {
  const result: Segment[] = []
  let words: string[] = []
  let word = ''
  let quote = ''
  let pipeline: string[][] = []
  let filtered = false
  const flush = () => { if (word) words.push(word); word = '' }
  const end = (after?: string) => {
    flush()
    if (pipeline.length) {
      if (!words.length) throw new Error('empty command in pipeline')
      pipeline.push(words)
      result.push({ words: pipeline[0]!, after, pipeline, filtered })
    } else if (words.length || after) {
      result.push(filtered ? { words, after, filtered } : after ? { words, after } : { words })
    }
    words = []
    pipeline = []
    filtered = false
  }
  // Only an exact discard target may follow `>`: end of command or a separator.
  const boundary = (at: number) => at >= command.length || /[\s;|&]/.test(command[at]!)
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (c === '\\' && quote !== "'") {
      // The shell drops a backslash-newline (in double quotes too) and joins the
      // lines, except at the end of a comment, which still ends there. This
      // reader cannot follow both, so `ls \<nl>#c \<nl>git reset --hard` and
      // `--out\<nl>put` deny.
      if (command[i + 1] === '\n' || command[i + 1] === '\r') throw new Error('line continuation (backslash-newline)')
      word += c + (command[++i] ?? '')
    } else if (c === quote) {
      quote = ''
      word += c
    } else if (quote) {
      word += c
    } else if (c === '"' || c === "'") {
      quote = c
      word += c
    } else if (c === '#' && word === '') {
      // The shell ignores the rest of the line, including a trailing backslash,
      // so `ls # \<newline>cd / && ...` would run `cd /` that this reader joins
      // into a comment-free word. Comments are never parsed: deny instead.
      throw new Error('shell comment')
    } else if (c === '&' && command[i + 1] === '&') {
      end('&&')
      i++
    } else if (c === ';' || c === '\n') {
      end(';')
    } else if (/\s/.test(c)) {
      flush()
    } else if (filters && c === '|' && !'|&'.includes(command[i + 1] ?? '')) {
      flush()
      if (!words.length) throw new Error('empty command in pipeline')
      pipeline.push(words)
      words = []
      filtered = true
    } else if (filters && c === '>' && (word === '' || word === '2')) {
      const fd = word
      word = ''
      if (command.startsWith('/dev/null', i + 1) && boundary(i + 10)) i += 9
      else if (fd === '2' && command.startsWith('&1', i + 1) && boundary(i + 3)) i += 2
      else throw new Error('redirect to a file or descriptor other than /dev/null')
      filtered = true
    } else if ('|&<>()`'.includes(c)) {
      throw new Error(`unsupported shell operator or substitution (${c})`)
    } else {
      word += c
    }
  }
  if (quote) throw new Error('unterminated shell quote')
  end()
  return result
}

// Commands that only read. A filtered (piped or discarding) segment is skipped
// only when every command in it is one of these, named literally, and analyze()
// finds no risk in it. Nothing here runs or writes another program's input:
// no xargs, sh, eval, env, tee, sort -o, find, sudo.
const READ_ONLY = new Set(['ls', 'pwd', 'echo', 'head', 'tail', 'wc', 'grep', 'cat'])
const READ_ONLY_GIT = new Set(['status', 'log', 'diff', 'show', 'rev-parse'])

// Read-only words are not expanded, so they must not be able to change a
// variable or run code when the shell expands them. Outside single quotes, the
// only `$` allowed is a double-quoted "$NAME" or "${NAME}" not followed by `[`.
// That refuses `${D:=x}`, `${D=x}`, zsh `${D::=x}`, `${!x}`, `${a[x]}`, `$[x]`,
// `$((x))`, `$(...)`, `$'...'` and zsh `$x[...]` subscripts (all of which can
// assign, or evaluate a planted value as arithmetic that runs a substitution),
// and an unquoted `$x`, which zsh with GLOB_SUBST would glob, running any
// `(e:...:)` qualifier in its value.
function plainExpansions(word: string): boolean {
  if (word.includes('`')) return false
  let quote = ''
  for (let i = 0; i < word.length; i++) {
    const c = word[i]!
    if (c === quote) quote = ''
    else if (!quote && (c === '"' || c === "'")) quote = c
    else if (c === '\\' && quote !== "'") i++
    else if (c === '$' && quote !== "'") {
      const match = word.slice(i).match(/^\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)/)
      if (!match || quote !== '"' || word[i + match[0].length] === '[') return false
      i += match[0].length - 1
    }
  }
  return true
}

// git long options git would accept as an abbreviation of one that writes a
// file (--output) or runs a program (--ext-diff).
const writes = (option: string) => {
  const name = option.split('=')[0]!
  return name.length > 2 && ['--output', '--ext-diff'].some(o => o.startsWith(name))
}

// Other read-only commands have no write or exec option, so globs and braces
// can only change which files they read. git words are checked after expand(),
// which strips quotes and escapes, resolves earlier assignments and rejects
// unquoted `{}*?[]`, so braces cannot inject `-c`, `clean` or `--output`.
function readOnly(words: string[], variables: Map<string, string>, home: string): boolean {
  if (!words.every(plainExpansions)) return false
  const [cmd, ...raw] = words
  if (READ_ONLY.has(cmd!)) return true
  if (cmd !== 'git') return false
  let args: string[]
  try {
    args = raw.map(w => expand(w, variables, home))
  } catch {
    return false
  }
  // Only -C may come before the subcommand: no -c, --git-dir or --exec-path.
  while (args[0] === '-C') {
    if (!args[1]) return false
    args.splice(0, 2)
  }
  const [sub, ...opts] = args
  if (opts.some(writes)) return false
  if (sub === 'branch') return opts.length === 1 && opts[0] === '--show-current'
  return READ_ONLY_GIT.has(sub!)
}

function readOnlySegment(segment: Segment, variables: Map<string, string>, home: string): boolean {
  const pipeline = segment.pipeline ?? [segment.words]
  return pipeline.every(w => readOnly(w, variables, home)) && analyze(pipeline.map(w => w.join(' ')).join(' | ')).length === 0
}

export function expand(raw: string, variables: Map<string, string>, home: string): string {
  let value = ''
  let quote = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!
    if (c === quote) { quote = ''; continue }
    if (!quote && (c === '"' || c === "'")) { quote = c; continue }
    if (c === '\\' && quote !== "'") {
      const next = raw[++i]
      if (!next || next === '\n' || (quote === '"' && !'$`"\\'.includes(next))) throw new Error('unsupported shell escape')
      value += next
    } else if (c === '$' && quote !== "'") {
      const match = raw.slice(i).match(/^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/)
      const name = match?.[1] ?? match?.[2]
      const replacement = name ? variables.get(name) : undefined
      if (!match || replacement === undefined) throw new Error('unresolvable variable or substitution')
      if (!quote && /[\s*?\[\]{}]/.test(replacement)) throw new Error('unquoted variable may split or expand')
      value += replacement
      i += match[0].length - 1
    } else if (!quote && i === 0 && c === '~' && (raw[1] === '/' || raw.length === 1)) {
      value += home
    } else {
      if (quote !== "'" && (c === '`' || (!quote && '*?[]{}'.includes(c)))) throw new Error('unresolvable shell expansion')
      value += c
    }
  }
  return value
}

export function absolute(path: string, cwd: string): string {
  if (!path || /[$~\n\r\0]/.test(path) || path.startsWith(':')) throw new Error('unresolvable affected path')
  return path.startsWith('/') ? path : `${cwd}/${path}`
}

// Includes the execution directory as well as explicit targets. Ref names are
// not paths; remote effects and file-supplied pathspecs cannot be bounded here.
function affectedScope(command: string, cwd: string, home: string) {
  const parsed = segments(command, true)
  const variables = new Map<string, string>()
  const paths: string[] = []
  const repositories: string[] = []
  let found = 0
  for (let i = 0; i < parsed.length; i++) {
    const { words, filtered } = parsed[i]!
    if (!words.length) continue
    // A read-only segment (status, log, ls, a grep | head filter) changes no
    // path, so it adds nothing to the scope. Everything else keeps the rules below.
    if (readOnlySegment(parsed[i]!, variables, home)) continue
    if (filtered) throw new Error('pipe or redirect outside a read-only command')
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
    const name = cmd === 'git' ? `git ${args.find((a, k) => !a.startsWith('-') && args[k - 1] !== '-C') ?? ''}`.trim() : cmd
    if (cmd !== 'rm' && cmd !== 'git') throw new Error(`"${name}" has no bounded filesystem scope and is not a read-only check`)
    const risks = analyze([cmd, ...args].join(' '))
    if (risks.length === 0) throw new Error(`"${name}" is not a risk blast-radius can bound and must not share the chain with one`)
    if (risks.length !== 1 || risks[0]!.checks.length === 0) throw new Error('risk has no bounded filesystem scope')
    found++
    if (cmd === 'rm') {
      if (args.some(a => a.startsWith('--') && !['--', '--recursive', '--force', '--verbose'].includes(a))) throw new Error('unsupported rm option')
      paths.push(cwd, ...args.filter(a => !a.startsWith('-')).map(p => absolute(p, cwd)))
      continue
    }
    let at = cwd
    while (args[0]?.startsWith('-')) {
      if (args.shift() !== '-C' || !args[0]) throw new Error('unsupported git directory or configuration option')
      at = absolute(args.shift()!, at)
      paths.push(at)
    }
    paths.push(at)
    repositories.push(at)
    const [sub, ...opts] = args
    if (sub === 'push') throw new Error('push has remote scope')
    if (sub === 'branch') throw new Error('branch deletion is never automatic')
    if (sub === 'worktree') {
      const targets = opts.slice(1).filter(o => !o.startsWith('-'))
      if (targets.length !== 1 || opts.slice(1).some(o => o.startsWith('-') && !['--', '-f', '--force'].includes(o))) throw new Error('unresolvable worktree target')
      paths.push(absolute(targets[0]!, at))
    } else if (sub === 'checkout' || sub === 'restore' || sub === 'clean') {
      const separator = opts.indexOf('--')
      const targets: string[] = []
      for (let n = 0; n < opts.length; n++) {
        const opt = opts[n]!
        if (n === separator) continue
        if (separator >= 0 && n > separator) { targets.push(opt); continue }
        if (sub === 'restore' && ['-s', '--source'].includes(opt)) { n++; continue }
        if (opt.startsWith('-')) {
          if (!/^-[fdxXnqWS]+$/.test(opt) && !['--force', '--worktree', '--staged', '--ours', '--theirs'].includes(opt) && !(sub === 'restore' && opt.startsWith('--source='))) throw new Error('unsupported git path option')
        } else if (sub !== 'checkout' || separator < 0) targets.push(opt)
      }
      paths.push(...targets.map(p => absolute(p, at)))
    } else if (!['reset', 'stash'].includes(sub!)) {
      throw new Error('risk has no bounded filesystem scope')
    }
  }
  if (!found || found !== analyze(command).length) throw new Error('not every risk has resolvable affected paths')
  return { paths: [...new Set(paths)], repositories: [...new Set(repositories)] }
}

export async function unattendedReason($: EngineInterface, command: string, worker = false): Promise<string> {
  const [home, override, cwd] = await Promise.all([$.env.get('HOME'), $.env.get('BLAST_RADIUS_ALLOW_FILE'), $.session.cwd()])
  const file = override || '~/.config/blast-radius/unattended-allow'
  const allowFile = file === '~' || file.startsWith('~/') ? `${home ?? ''}${file.slice(1)}` : file
  if (!home?.startsWith('/') || !allowFile.startsWith('/') || !cwd.startsWith('/')) throw new Error('HOME, cwd and allowlist file must resolve to absolute paths')
  const prefixes = (await $.fs.read(allowFile)).split('\n').map(line => line.split('#')[0]!.trim()).filter(Boolean)
  if (!prefixes.length || prefixes.some(p => !p.startsWith('/'))) throw new Error('allowlist needs one absolute prefix per line')
  const canonical = async (path: string) => {
    const ran = await $.process.run(['realpath', '--', path], { timeoutMs: 5_000 })
    const resolved = ran.stdout.replace(/\n$/, '')
    if (ran.exitCode !== 0 || ('isStdoutTruncated' in ran && ran.isStdoutTruncated) || !resolved.startsWith('/') || /[\n\r\0]/.test(resolved)) throw new Error(`cannot resolve affected path: ${path}`)
    return resolved.replace(/\/$/, '') || '/'
  }
  const allowed = await Promise.all(prefixes.map(canonical))
  const scope = affectedScope(command, cwd, home)
  // Commands such as reset --hard affect the repository root even when -C
  // names a subdirectory. Do not let an allowed subdirectory conceal that root.
  for (const cwd of scope.repositories) {
    const ran = await $.process.run(['git', 'rev-parse', '--show-toplevel'], { cwd, timeoutMs: 5_000 })
    const root = ran.stdout.replace(/\n$/, '')
    if (ran.exitCode !== 0 || ('isStdoutTruncated' in ran && ran.isStdoutTruncated) || !root.startsWith('/') || /[\n\r\0]/.test(root)) throw new Error(`cannot resolve git working tree: ${cwd}`)
    scope.paths.push(root)
  }
  for (const path of scope.paths) {
    const resolved = await canonical(path)
    if (!allowed.some(p => p === '/' || resolved === p || resolved.startsWith(`${p}/`))) throw new Error(`affected path is outside the unattended allowlist: ${path}`)
  }
  const context = worker ? 'this is an unattended worker (BLAST_RADIUS_UNATTENDED=1)' : 'the confirmation dialog is unavailable'
  return `blast-radius: auto-proceed because ${context} and every affected path is under ${allowFile}`
}
