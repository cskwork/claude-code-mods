import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

import { analyze } from '../hooks/analyze'

describe('analyze', () => {
  test('safe commands carry no risk', async () => {
    expect(analyze('ls -la && git status')).toEqual([])
    expect(analyze('rm file.txt')).toEqual([])
  })

  test('rm -rf sizes its targets in the cd it runs under', async () => {
    const [risk] = analyze('cd app && rm -rf build dist')
    expect(risk?.reason).toBe('Recursive delete of build dist')
    expect(risk?.checks[0]).toEqual({ label: 'size', argv: ['du', '-sh', '--', 'build', 'dist'], cwd: 'app' })
    expect(analyze('rm -rf /')[0]?.reason).toContain('VERY WIDE TARGET')
  })

  test('destructive git commands get matching dry runs', async () => {
    expect(analyze('git clean -fdx')[0]?.checks[0]?.argv).toEqual(['git', 'clean', '-n', '-d', '-x'])
    expect(analyze('git -C repo push --force origin main')[0]?.checks[0]?.cwd).toBe('repo')
    expect(analyze('git branch -D old')[0]?.checks[0]?.argv).toEqual(['git', 'log', '--oneline', 'old', '--not', '--remotes'])
    expect(analyze('git branch -D old')[0]?.reason).toBe('Force-deleting branch old')
    expect(analyze('git branch -d old')[0]?.reason).toBe('Deleting branch old')
    expect(analyze('git branch --delete a b')[0]?.reason).toBe('Deleting branch a b')
    expect(analyze('git branch -rd origin/old')[0]?.reason).toBe('Deleting branch origin/old')
    expect(analyze('git push origin --delete feat')[0]?.reason).toBe('Deleting remote branch feat on origin')
    expect(analyze('git push origin :feat')[0]?.checks[0]?.argv).toEqual(['git', 'log', '--oneline', '-5', 'origin/feat'])
    expect(analyze('git push origin HEAD:main')).toEqual([])
    // Abbreviated long options, bundled short flags, quotes, global options and wrappers do not hide a branch deletion.
    // Wherever the git word sits, and however the option is spelled, a branch deletion is a risk.
    for (const command of [
      'git branch --del b1', 'git branch --d b1', 'git -c a=b branch -D b1', 'env git branch -D b1', '/usr/bin/git branch -d b1',
      'GIT_DIR=.git command git branch -d b1', 'sudo -u bob git branch -D b1', 'nice -n 10 git branch -D b1', 'env -u FOO git branch -D b1',
      '/usr/bin/env git branch -D b1', '\\git branch -D b1', `'git' branch -D b1`, `bash -c 'git branch -D b1'`, '(git branch -D b1)',
      'for b in b1; do git branch -D b1; done', 'if true; then git branch -D b1; fi', 'git branch --merged | grep b1 | xargs git branch -d b1',
    ])
      expect(analyze(command).map(r => r.reason)).toContainEqual(expect.stringMatching(/^(Force-d|D)eleting branch b1$/))
    for (const command of ['git push -df origin x', 'git push origin --del x', `git push origin ':x'`, 'git push origin +:x', 'git push -o ci.skip origin --delete x', 'git push --receive-pack=/x origin :x'])
      expect(analyze(command)[0]?.reason).toBe('Deleting remote branch x on origin')
    expect(analyze('git branch -M a main')[0]?.reason).toBe('Replacing branch a main')
    expect(analyze('git branch -f main HEAD~3')[0]?.reason).toBe('Replacing branch main HEAD~3')
    expect(analyze(`git -c 'alias.nuke=branch -D' nuke x`)[0]?.reason).toContain('alias')
    expect(analyze('printf "delete refs/heads/x\\n" | git update-ref --stdin')[0]?.reason).toBe('git update-ref --stdin can delete any ref')
    expect(analyze('gh pr merge 12 --squash --delete-branch')[0]?.reason).toContain('gh pr merge --delete-branch')
    expect(analyze('gh api -X DELETE repos/o/r/git/refs/heads/x')[0]?.reason).toBe('gh api deletes a ref on GitHub')
    expect(analyze('git -C repo branch -d old').length).toBe(1)
    expect(analyze('gh pr merge 12 --squash')).toEqual([])
    for (const command of ['gh pr close 12 -d', 'gh pr close 12 --delete-branch', 'gh pr merge 12 --delete-branch=true'])
      expect(analyze(command)[0]?.reason).toContain('--delete-branch')
    expect(analyze('gh pr merge 12 --delete-branch=false')).toEqual([])
    expect(analyze('gh api -X=DELETE repos/o/r/git/refs/heads/x')[0]?.reason).toBe('gh api deletes a ref on GitHub')
    for (const command of ['gh api -X DELETE repos/{owner}/{repo}/git/refs/heads/feat', 'gh api -X DELETE "repos/{owner}/{repo}/git/refs/heads/feat"'])
      expect(analyze(command)[0]?.reason).toBe('gh api deletes a ref on GitHub')
    for (const command of ['git checkout -B main origin/main', 'git switch -C main', 'git switch --force-create main', 'git switch --force-create=main'])
      expect(analyze(command)[0]?.reason).toBe('Replacing branch main')
    expect(analyze('git checkout -b feat && git switch -c other')).toEqual([])
    // Redirects and command substitutions are no branch names.
    expect(analyze('git push origin --delete feat 2>&1 | tail -3')[0]?.reason).toBe('Deleting remote branch feat on origin')
    expect(analyze('git push origin $(git branch --show-current) --delete')[0]?.reason).toBe('Deleting remote branch named by a command on origin')
    expect(analyze('git branch -d old 2>/dev/null')[0]?.reason).toBe('Deleting branch old')
    expect(analyze('git branch -D foo > /tmp/log').map(r => r.reason)).toEqual(['Force-deleting branch foo'])
    expect(analyze('git branch -D `git branch --merged`').map(r => r.reason)).toEqual(['Force-deleting branch'])
    expect(analyze('git checkout -Bfoo')[0]?.reason).toBe('Replacing branch foo')
    // An option-looking name never reaches the dry run, which runs before the question.
    for (const command of ['git checkout -B --output=/tmp/x', 'git switch -C --output=/tmp/x']) {
      expect(analyze(command)[0]?.reason).toBe('Replacing branch')
      expect(analyze(command)[0]?.checks).toEqual([])
    }
    expect(analyze('git switch --force other')).toEqual([])
    expect(analyze('git push --repo=--output=/tmp/x --delete y')[0]?.checks).toEqual([])
    expect(analyze('git push --repo --output=/tmp/x --prune')[0]?.checks).toEqual([])
    expect(analyze('git switch --force-c main')[0]?.reason).toBe('Replacing branch main')
    // An alias set in the same command, in any form, asks.
    for (const command of [`git config alias.rmb "branch -D" && git rmb main`, 'V=x git --config-env alias.rmb=V rmb main', 'git --config-env=alias.rmb=V rmb main',
      `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.rmb GIT_CONFIG_VALUE_0='branch -D' git rmb main`])
      expect(analyze(command).map(r => r.reason)).toContain('git runs an alias defined in the command, which blast-radius cannot read')
    expect(analyze('git branch --merged | xargs -I{} git push origin :{}')[0]?.reason).toContain('Deleting remote branch')
    // A value word of a branch option is no flag.
    expect(analyze('git branch --sort -committerdate')).toEqual([])
    expect(analyze('git branch --abbrev -D foo')[0]?.reason).toBe('Force-deleting branch foo')
    expect(analyze('git branch --abbrev --delete foo')[0]?.reason).toBe('Deleting branch foo')
    expect(analyze('git --attr-source HEAD branch -D foo')[0]?.reason).toBe('Force-deleting branch foo')
    expect(analyze('git --attr-source HEAD push origin :foo')[0]?.reason).toBe('Deleting remote branch foo on origin')
    expect(analyze('git --shallow-file x branch -D foo')[0]?.reason).toBe('Force-deleting branch foo')
    for (const cmd of ['git branch --sort --sort -D foo', 'git branch --format --format -D foo', 'git branch --format --sort -D foo', 'bash -c "git branch --sort --sort -D foo"'])
      expect(analyze(cmd)[0]?.reason).toBe('Force-deleting branch foo')
    expect(analyze('git branch --format x -D foo')[0]?.reason).toBe('Force-deleting branch foo')
    expect(analyze('git branch -D -- --sort foo')[0]?.reason).toBe('Force-deleting branch foo')
    expect(analyze('git branch -D --end-of-options --sort foo')[0]?.reason).toBe('Force-deleting branch foo')
    expect(analyze('git branch --format %(refname) -d old')[0]?.reason).toBe('Deleting branch old')
    expect(analyze('git branch -m old new && git branch --format=%(refname)')).toEqual([])
    // A wrapper changes nothing for rm, as before.
    expect(analyze('nohup rm -rf build')).toEqual([])
    expect(analyze(`git push --prune origin 'refs/heads/*:refs/heads/*'`)[0]?.checks[0]?.argv).toEqual(['git', 'branch', '-r', '--list', 'origin/*'])
    expect(analyze('git push --mirror backup')[0]?.reason).toContain('Deleting remote branches on backup')
    expect(analyze('git update-ref -d refs/heads/x')[0]?.reason).toBe('Deleting ref refs/heads/x')
    expect(analyze('git push --dry-run -u origin feature-d')).toEqual([])
    expect(analyze('git branch --show-current && git branch -vv')).toEqual([])
    expect(analyze('git restore --staged a.ts')).toEqual([])
    expect(analyze('git -C repo worktree remove ../old')[0]?.checks[0]).toEqual({ label: 'worktrees', argv: ['git', 'worktree', 'list', '--porcelain'], cwd: 'repo' })
    expect(analyze('git checkout origin/dev -- src/a.ts')[0]?.reason).toContain('overwrites')
  })

  test('SQL wipes and migrations are flagged without a dry run', async () => {
    expect(analyze('mysql -e "DROP TABLE users"')[0]?.checks).toEqual([])
    expect(analyze('npx prisma migrate deploy')).toHaveLength(1)
  })

  test('each line and each & starts a new command', async () => {
    expect(analyze('rm -rf /tmp/build\ngit reset --hard').map(r => r.reason)).toEqual(['Recursive delete of /tmp/build', 'git reset --hard discards every uncommitted change'])
    expect(analyze('rm -rf /tmp/build & git clean -fd')).toHaveLength(2)
    expect(analyze("cat <<'EOF'\nnotes\nEOF\nrm -rf /etc/old")[0]?.reason).toBe('Recursive delete of /etc/old')
    expect(analyze('rm -rf \\\n  build')[0]?.reason).toBe('Recursive delete of build')
    expect(analyze('rm -rf build 2>&1')).toHaveLength(1)
    expect(analyze('rm -rf build &>/dev/null')).toHaveLength(1)
  })
})

describe('blast-radius hook', () => {
  const RM = { tool: 'Bash', command: 'rm -rf build', description: 'clean' } as const

  test('Proceed runs the command, with the dry run in the question', async ($, on) => {
    mock.env(on, {})
    let asked = ''
    on('process.run', ($, e) => ({
      value: {
        exitCode: 0,
        stdout: e.argv[0] === 'du' ? '12M\tbuild\n' : 'a\nb\nc\n',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }))
    on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
      asked = e.questions[0]?.question ?? ''
      return { result: { questions: e.questions, answers: { [asked]: 'Proceed' } } }
    })
    on('tool.call', { tool: 'Bash' }, () => ({
      result: { stdout: 'removed', stderr: '', interrupted: false },
    }))

    const ran = await $.tool.call(RM)
    expect(ran.deny).toBeUndefined()
    expect(asked).toContain('12M')
    expect(asked).toContain('files: 3')
  })

  test('Cancel denies the command', async ($, on) => {
    mock.env(on, {})
    let didRun = false
    on('process.run', () => ({
      value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }))
    on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => ({
      result: { questions: e.questions, answers: { [e.questions[0]?.question ?? '']: 'Cancel' } },
    }))
    on('tool.call', { tool: 'Bash' }, () => {
      didRun = true
      return { result: { stdout: '', stderr: '', interrupted: false } }
    })

    const ran = await $.tool.call(RM)
    expect(didRun).toBe(false)
    expect(ran.deny).toContain('cancelled')
  })
})

const ROOT = '/Users/agent/project'
const REPO = `${ROOT}/service-api`
const WORKTREE = `${ROOT}/worktrees/TICKET-1-viewer-api-stg`

function unattended(on: On, options: {
  allow?: string; cwd?: string; file?: string; answer?: string; readError?: string
  env?: Record<string, string>; onAsk?: () => void
  canonical?: (path: string) => string | undefined
  repositoryRoot?: string
  logs?: string[]
} = {}) {
  let didRun = false
  const file = options.file ?? '/Users/agent/.config/blast-radius/unattended-allow'
  mock.env(on, { HOME: '/Users/agent', ...(options.file ? { BLAST_RADIUS_ALLOW_FILE: options.file } : {}), ...options.env })
  on('session.cwd', () => ({ value: options.cwd ?? ROOT }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', ($, e) => { options.logs?.push(e.text); return { value: undefined } })
  on('fs.read', ($, e) => {
    expect(e.path).toBe(file.replace(/^~/, '/Users/agent'))
    return options.readError ? { deny: options.readError } : { value: options.allow ?? `${ROOT}\n` }
  })
  on('process.run', ($, e) => {
    const path = e.argv[e.argv.length - 1]!
    const resolved = options.canonical ? options.canonical(path) : path
    return { value: {
      exitCode: resolved === undefined ? 1 : 0,
      stdout: e.argv[0] === 'realpath' && resolved ? `${resolved}\n` : e.argv[1] === 'rev-parse' ? `${options.repositoryRoot ?? e.init?.cwd}\n` : '', stderr: '',
      isStdoutTruncated: false, isStderrTruncated: false,
    } }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    options.onAsk?.()
    return options.answer ? {
      result: { questions: e.questions, answers: { [e.questions[0]?.question ?? '']: options.answer } },
    } : { deny: 'no one to ask' }
  })
  on('tool.call', { tool: 'Bash' }, () => {
    didRun = true
    return { result: { stdout: 'command ran', stderr: '', interrupted: false } }
  })
  return () => didRun
}

describe('explicit unattended worker', () => {
  test('an allowlisted command proceeds without asking even when the host has a dialog', async ($, on) => {
    let asks = 0
    const didRun = unattended(on, {
      env: { BLAST_RADIUS_UNATTENDED: '1' }, answer: 'Cancel', onAsk: () => asks++,
    })
    const ran = await $.tool.call({ tool: 'Bash', command: 'git reset --hard' })
    expect(asks).toBe(0)
    expect(didRun()).toBe(true)
    expect(ran.deny).toBeUndefined()
    expect(ran.result?.stdout).toContain('auto-proceed')
    expect(ran.result?.stdout).toContain('BLAST_RADIUS_UNATTENDED=1')
  })

  test('a command outside the allowlist denies without asking or running', async ($, on) => {
    let asks = 0
    const didRun = unattended(on, {
      env: { BLAST_RADIUS_UNATTENDED: '1' }, allow: '/other-owned\n',
      answer: 'Proceed', onAsk: () => asks++,
    })
    const ran = await $.tool.call({ tool: 'Bash', command: 'git reset --hard' })
    expect(asks).toBe(0)
    expect(didRun()).toBe(false)
    expect(ran.deny).toBe('blast-radius: unattended worker (BLAST_RADIUS_UNATTENDED=1); no one can confirm "git reset --hard discards every uncommitted change". Not run. Record it in your summary and continue without it.')
  })

  for (const target of ['/tmp/worker-build', `${ROOT}/.scratch/worker-build`]) {
    test(`temp/scratch rules still run before the allowlist: ${target}`, async ($, on) => {
      const state = safeTargets(on, { env: { BLAST_RADIUS_UNATTENDED: '1' } })
      const ran = await $.tool.call({ tool: 'Bash', command: `rm -rf ${target}` })
      expect(state.asked).toBe(false)
      expect(state.didRun).toBe(true)
      expect(ran.deny).toBeUndefined()
      expect(ran.result?.stdout).toContain('auto-proceed')
    })
  }

  for (const value of [undefined, '0', 'true']) {
    test(`a worker flag other than 1 still asks: ${value}`, async ($, on) => {
      let asks = 0
      const didRun = unattended(on, {
        env: value === undefined ? {} : { BLAST_RADIUS_UNATTENDED: value },
        answer: 'Cancel', onAsk: () => asks++, readError: 'allowlist must not be read',
      })
      const ran = await $.tool.call({ tool: 'Bash', command: 'git reset --hard' })
      expect(asks).toBe(1)
      expect(didRun()).toBe(false)
      expect(ran.deny).toContain('cancelled')
    })
  }
})

describe('unattended allowlist', () => {
  test('worktree removal checks both the repository and the target and explains auto-proceed', async ($, on) => {
    const logs: string[] = []
    unattended(on, { allow: `# factory-owned directories\n${ROOT}/\n\n`, logs })
    const ran = await $.tool.call({ tool: 'Bash', command: `git -C ${REPO} worktree remove ${WORKTREE}` })
    expect(ran.deny).toBeUndefined()
    expect(ran.result?.stdout).toContain('auto-proceed')
    expect(ran.result?.stdout).toContain('unattended-allow')
    expect(logs[0]).toContain('auto-proceed')
  })

  test('expands earlier assignments for checkout of specific files', async ($, on) => {
    unattended(on)
    const ran = await $.tool.call({ tool: 'Bash', command: `W=${WORKTREE}; git -C $W checkout origin/dev -- src/a.ts src/b.ts` })
    expect(ran.deny).toBeUndefined()
    expect(ran.result?.stdout).toContain('auto-proceed')
  })

  test('expands tilde, braces, quotes and sequential cd', async ($, on) => {
    unattended(on)
    const ran = await $.tool.call({ tool: 'Bash', command: 'W=~/project; cd "$W" && cd worktrees && rm -rf "${W}/old tree"' })
    expect(ran.deny).toBeUndefined()
    expect(ran.result?.stdout).toContain('auto-proceed')
  })

  const denied = [
    ['one of multiple targets is outside', `rm -rf ${ROOT}/old /outside/old`],
    ['cwd is outside even with an allowed absolute target', `cd /outside && rm -rf ${ROOT}/old`],
    ['git -C is outside', `git -C /outside worktree remove ${WORKTREE}`],
    ['worktree target is outside', `git -C ${REPO} worktree remove /outside/tree`],
    ['checkout target is outside', `git -C ${REPO} checkout HEAD -- /outside/a.ts`],
    ['checkout without a separator checks all paths', `git -C ${REPO} checkout . /outside/a.ts`],
    ['a sibling prefix does not match', `rm -rf ${ROOT}-other/old`],
    ['an unresolved variable is denied', `git -C $UNKNOWN reset --hard`],
    ['later assignments cannot resolve earlier risks', `git -C $W reset --hard; W=${ROOT}`],
    ['HOME assignments cannot redirect tilde expansion', 'HOME=/outside; rm -rf ~/project/old'],
    ['git environment overrides cannot redirect writes', `GIT_WORK_TREE=/outside; git -C ${REPO} reset --hard`],
    ['a single-quoted variable stays literal', `rm -rf '$UNKNOWN/old'`],
    ['command substitution is never evaluated', `rm -rf $(echo ${ROOT})/old`],
    ['conditional assignments are ambiguous', `W=${ROOT} || W=/outside; git -C $W reset --hard`],
    ['git directory overrides are denied', `git --work-tree=/outside -C ${REPO} reset --hard`],
    ['pathspec files are unresolved', `git -C ${REPO} restore --pathspec-from-file=/outside/list`],
    ['SQL wipe has no filesystem scope', 'mysql -e "DROP TABLE users"'],
    ['migration has no filesystem scope', 'npx prisma migrate deploy'],
    ['cluster deletion has no filesystem scope', 'kubectl delete pod worker'],
    ['force push has remote scope', `git -C ${REPO} push --force origin main`],
    ['remote branch deletion has remote scope', `git -C ${REPO} push origin --delete old`],
    ['branch deletion is never automatic', `git -C ${REPO} branch -d old`],
    ['forced branch deletion is never automatic', `git -C ${REPO} branch -D old`],
    ['every risk must qualify', `rm -rf ${ROOT}/old; mysql -e "TRUNCATE TABLE users"`],
  ]
  for (const [name, command] of denied) {
    test(name!, async ($, on) => {
      const didRun = unattended(on)
      const ran = await $.tool.call({ tool: 'Bash', command: command! })
      expect(ran.deny).toContain('blast-radius:')
      expect(didRun()).toBe(false)
    })
  }

  test('an allowlist never overrides an attended Cancel', async ($, on) => {
    const didRun = unattended(on, { answer: 'Cancel', readError: 'allowlist must not be read' })
    const ran = await $.tool.call({ tool: 'Bash', command: `rm -rf ${ROOT}/old` })
    expect(ran.deny).toContain('cancelled')
    expect(didRun()).toBe(false)
  })

  test('attended Proceed needs no allowlist and preserves the result', async ($, on) => {
    unattended(on, { answer: 'Proceed', readError: 'allowlist must not be read' })
    const ran = await $.tool.call({ tool: 'Bash', command: `git -C ${REPO} worktree remove ${WORKTREE}` })
    expect(ran.deny).toBeUndefined()
    expect(ran.result?.stdout).toBe('command ran')
  })

  test('multiple allowed risks and prefixes qualify together', async ($, on) => {
    unattended(on, { allow: `${ROOT}\n/other-owned # second prefix\n` })
    const ran = await $.tool.call({ tool: 'Bash', command: `git -C ${REPO} reset --hard && rm -rf /other-owned/build` })
    expect(ran.deny).toBeUndefined()
    expect(ran.result?.stdout).toContain('auto-proceed')
  })

  test('reads the configured allowlist file, including a tilde in its name', async ($, on) => {
    unattended(on, { file: '~/factory/allow' })
    const ran = await $.tool.call({ tool: 'Bash', command: `rm -rf ${ROOT}/old` })
    expect(ran.deny).toBeUndefined()
    expect(ran.result?.stdout).toContain('/Users/agent/factory/allow')
  })

  for (const allow of ['', '# no prefixes\n', 'relative/prefix\n']) {
    test(`invalid allowlist denies: ${JSON.stringify(allow)}`, async ($, on) => {
      const didRun = unattended(on, { allow })
      const ran = await $.tool.call({ tool: 'Bash', command: `rm -rf ${ROOT}/old` })
      expect(ran.deny).toContain('absolute prefix')
      expect(didRun()).toBe(false)
    })
  }

  test('an allowed target cannot excuse an outside initial cwd', async ($, on) => {
    const didRun = unattended(on, { cwd: '/outside' })
    const ran = await $.tool.call({ tool: 'Bash', command: `rm -rf ${ROOT}/old` })
    expect(ran.deny).toContain('outside the unattended allowlist')
    expect(didRun()).toBe(false)
  })

  for (const target of ['escape/secret', '../outside']) {
    test(`canonical paths cannot escape: ${target}`, async ($, on) => {
      const didRun = unattended(on, { canonical: path => path.includes(target) ? '/outside/secret' : path })
      const ran = await $.tool.call({ tool: 'Bash', command: `rm -rf ${ROOT}/${target}` })
      expect(ran.deny).toContain('outside the unattended allowlist')
      expect(didRun()).toBe(false)
    })
  }

  test('a failed realpath lookup denies explicitly', async ($, on) => {
    const didRun = unattended(on, { canonical: path => path.endsWith('/old') ? undefined : path })
    const ran = await $.tool.call({ tool: 'Bash', command: `rm -rf ${ROOT}/old` })
    expect(ran.deny).toContain('cannot resolve affected path')
    expect(didRun()).toBe(false)
  })

  test('an allowed git subdirectory cannot hide an outside repository root', async ($, on) => {
    const didRun = unattended(on, { repositoryRoot: '/outside/repository' })
    const ran = await $.tool.call({ tool: 'Bash', command: `git -C ${REPO} reset --hard` })
    expect(ran.deny).toContain('outside the unattended allowlist')
    expect(didRun()).toBe(false)
  })

  test('canonicalization preserves trailing spaces in outside sibling names', async ($, on) => {
    const didRun = unattended(on, { canonical: path => path.endsWith('/old') ? `${ROOT} ` : path })
    const ran = await $.tool.call({ tool: 'Bash', command: `rm -rf ${ROOT}/old` })
    expect(ran.deny).toContain('outside the unattended allowlist')
    expect(didRun()).toBe(false)
  })

  test('missing allowlist denies with the read failure', async ($, on) => {
    unattended(on, { readError: 'ENOENT: allowlist missing' })
    const ran = await $.tool.call({ tool: 'Bash', command: `rm -rf ${ROOT}/old` })
    expect(ran.deny).toContain('ENOENT')
  })
})

const LINKS: Record<string, string> = { '/tmp': '/private/tmp', '/var/tmp': '/private/var/tmp', '/var/folders': '/private/var/folders' }

function safeTargets(on: On, options: {
  env?: Record<string, string>; links?: Record<string, string>; missing?: string[]; logs?: string[]
} = {}) {
  const state = { asked: false, didRun: false }
  const links = Object.entries({ ...LINKS, ...options.links }).sort(([a], [b]) => b.length - a.length)
  mock.env(on, { HOME: '/Users/agent', ...options.env })
  on('session.cwd', () => ({ value: ROOT }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', ($, e) => { options.logs?.push(e.text); return { value: undefined } })
  on('fs.read', () => ({ deny: 'safe targets must not need the unattended allowlist' }))
  on('process.run', ($, e) => {
    const path = e.argv[e.argv.length - 1]!
    const link = links.find(([from]) => path === from || path.startsWith(`${from}/`))
    const resolved = link ? link[1] + path.slice(link[0].length) : path
    const missing = e.argv[0] === 'realpath' && options.missing?.includes(path)
    return { value: {
      exitCode: missing ? 1 : 0, stdout: e.argv[0] === 'realpath' && !missing ? `${resolved}\n` : '', stderr: '',
      isStdoutTruncated: false, isStderrTruncated: false,
    } }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    state.asked = true
    return { result: { questions: e.questions, answers: { [e.questions[0]?.question ?? '']: 'Cancel' } } }
  })
  on('tool.call', { tool: 'Bash' }, () => {
    state.didRun = true
    return { result: { stdout: 'command ran', stderr: '', interrupted: false } }
  })
  return state
}

// Shapes of two worker commands that waited on the question for 15 and 24 minutes.
const SCRATCH_RUN = [
  `cd ${ROOT}/.worktrees/s2-player; E=${ROOT}/.forge/e2e/s2; mkdir -p scripts/.scratch; python3 - <<'EOF'`,
  `s=open('scripts/drive-class.mjs').read()`,
  `a="""await shot('17-eng-phase3')`,
  `"""`,
  `b="""ok('Esc', (await cls.count()) === 0 && (await p.locator('[data-testid="preview"] .f-stage').count()) === 1)`,
  `"""`,
  `open('scripts/.scratch/drive-class.mjs','w').write(s.replace(a,b))`,
  `EOF`,
  `timeout 300 node scripts/.scratch/drive-class.mjs http://127.0.0.1:5302 $E/drive-class > $E/drive-class.log 2>&1; echo exit=$?; cp scripts/.scratch/drive-class.mjs $E/drive-class.patched.mjs; rm -r scripts/.scratch; grep -E "FAIL|PASS|errs" $E/drive-class.log | tail -8`,
].join('\n')
const TEMP_CHECKOUT = `W=${ROOT}/.worktrees/s5-ai; B=/tmp/s5-before; rm -rf $B; mkdir -p $B && git -C $W archive 7352b09 | tar -x -C $B && ln -s $W/node_modules $B/node_modules && for d in runtime worlds; do [ -e $B/public/$d ] || ln -s $W/public/$d $B/public/$d; done; ls $B/public | head; cd $B && (PORT=5316 nohup npx vite --port 5306 --strictPort > /tmp/s5-before.log 2>&1 &) ; sleep 4; curl -s -o /dev/null -w "%{http_code}\\n" http://127.0.0.1:5306/`

describe('safe targets', () => {
  test('a system temp checkout is replaced without asking, and the reason is shown', async ($, on) => {
    const logs: string[] = []
    const state = safeTargets(on, { missing: ['/tmp/s5-before'], logs })
    const ran = await $.tool.call({ tool: 'Bash', command: TEMP_CHECKOUT })
    expect(state.asked).toBe(false)
    expect(ran.deny).toBeUndefined()
    expect(ran.result?.stdout).toContain('auto-proceed')
    expect(ran.result?.stdout).toContain('/private/tmp/s5-before')
    expect(logs[0]).toContain('auto-proceed')
  })

  test('a .scratch folder is removed after a heredoc without asking', async ($, on) => {
    const state = safeTargets(on)
    const ran = await $.tool.call({ tool: 'Bash', command: SCRATCH_RUN })
    expect(state.asked).toBe(false)
    expect(ran.result?.stdout).toContain(`${ROOT}/.worktrees/s2-player/scripts/.scratch`)
  })

  const auto = [
    ['a JavaScript heredoc with template literals', `cd ${ROOT}/.worktrees/s2; cat > scripts/.scratch/a.mjs <<'EOF'\nawait p.screenshot({ path: \`\${out}/a.png\` })\nEOF\nnode scripts/.scratch/a.mjs; cp scripts/.scratch/*.mjs out/; rm -r scripts/.scratch; git status --short`],
    ['$TMPDIR under the system temp folder', 'rm -rf "$TMPDIR/build-cache"'],
    ['a pattern in the last part of a temp path', 'rm -rf /tmp/run-*'],
    ['strict mode and several scratch folders', `set -euo pipefail; cd ${ROOT}/app && rm -rf .tmp node_modules/.cache/tmp`],
    ['a tmp folder under home', 'rm -rf ~/.cache/tmp'],
    ['a redirected delete', 'rm -rf /tmp/build 2>&1 | tail -1'],
  ]
  for (const [name, command] of auto) {
    test(`proceeds without asking: ${name}`, async ($, on) => {
      const state = safeTargets(on, { env: { TMPDIR: '/var/folders/xy/T/' } })
      const ran = await $.tool.call({ tool: 'Bash', command: command! })
      expect(state.asked).toBe(false)
      expect(ran.result?.stdout).toContain('auto-proceed')
    })
  }

  const asks: [string, string, Parameters<typeof safeTargets>[1]?][] = [
    ['the temp folder itself', 'rm -rf /tmp'],
    ['everything in the temp folder', 'rm -rf /tmp/*'],
    ['a path that climbs out of temp', 'rm -rf /tmp/../Users/agent'],
    ['a project folder', `rm -rf ${ROOT}/src`],
    ['one of two targets outside', `rm -rf /tmp/build ${ROOT}/src`],
    ['a relative folder that is not scratch, even after cd /tmp', 'cd /tmp; rm -rf build'],
    ['a name that only starts with tmp', 'rm -rf ~/tmp-notes'],
    ['a temp symlink that points into the project', 'rm -rf /tmp/link/src', { links: { '/tmp/link': ROOT } }],
    ['a pattern before the last part', 'rm -rf /tmp/*/src'],
    ['$TMPDIR set outside system temp', 'rm -rf "$TMPDIR/project"', { env: { TMPDIR: '/Users/agent' } }],
    ['an unknown variable', 'rm -rf $UNKNOWN/tmp'],
    ['a command substitution', 'rm -rf "$(mktemp -d)"'],
    ['an assignment that may not run', `W=/tmp/x; false && W=${ROOT}; rm -rf $W`],
    ['rm behind sudo', 'sudo rm -rf /tmp/x'],
    ['another rm behind xargs', 'find /tmp/x -print0 | xargs -0 rm -rf; rm -rf /tmp/y'],
    ['an rm inside a substitution', 'echo "$(rm -rf ~)"; rm -rf /tmp/x'],
    ['an rm inside a subshell', `(cd ${ROOT} && rm -rf src); rm -rf /tmp/x`],
    ['a changed PATH', 'PATH=/tmp/bin:/usr/bin; rm -rf /tmp/x'],
    ['a git reset beside it', 'rm -rf /tmp/x; git reset --hard'],
    ['a git reset on the next line', 'rm -rf /tmp/build\ngit reset --hard'],
    ['a git clean on the next line', 'rm -rf /tmp/build\ngit clean -fdx'],
    ['a git reset after a background delete', 'rm -rf /tmp/build & git reset --hard'],
    ['a cluster delete on the next line', 'rm -rf /tmp/build\nkubectl delete ns prod'],
    ['a git reset inside a group', 'rm -rf /tmp/build; { git reset --hard; }'],
    ['a git reset behind nohup', 'rm -rf /tmp/build; nohup git reset --hard'],
    ['a SQL wipe beside it', 'rm -rf /tmp/x && mysql -e "DROP TABLE users"'],
  ]
  for (const [name, command, options] of asks) {
    test(`still asks: ${name}`, async ($, on) => {
      const state = safeTargets(on, options)
      const ran = await $.tool.call({ tool: 'Bash', command })
      expect(state.asked).toBe(true)
      expect(state.didRun).toBe(false)
      expect(ran.deny).toContain('cancelled')
    })
  }
})

const MAIN = `${ROOT}/aidt-content-forge`
const LINKED = [`${MAIN}/.worktrees/feat-a`, `${ROOT}/aidt-content-forge-feat-b`]

type WorktreeOptions = { logs?: string[]; list?: string[]; env?: Record<string, string>; locked?: string[]; dirty?: string[]; submodules?: string[]; detached?: string[]; orphaned?: string[] }

function worktreeTargets(on: On, options: WorktreeOptions = {}) {
  const state = { asked: false, didRun: false }
  const exists = new Set([ROOT, MAIN, ...LINKED, `${ROOT}/unregistered`])
  mock.env(on, { HOME: '/Users/agent', ...options.env })
  on('session.cwd', () => ({ value: MAIN }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', ($, e) => { options.logs?.push(e.text); return { value: undefined } })
  on('fs.read', () => ({ deny: 'worktree removal must not need the unattended allowlist' }))
  on('process.run', ($, e) => {
    const out = (exitCode: number, stdout: string) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (e.argv[0] === 'realpath') {
      const path = e.argv[e.argv.length - 1]!.split('/').reduce<string[]>((acc, c) => (c === '..' ? acc.slice(0, -1) : c && c !== '.' ? [...acc, c] : acc), []).join('/')
      return exists.has(`/${path}`) ? out(0, `/${path}\n`) : out(1, '')
    }
    if (e.argv.join(' ') === 'git worktree list --porcelain')
      return out(0, (options.list ?? [MAIN, ...LINKED]).map(p => `worktree ${p}\nHEAD abc\n${options.detached?.includes(p) ? 'detached' : 'branch refs/heads/x'}\n${options.locked?.includes(p) ? 'locked in use\n' : ''}`).join('\n'))
    const at = e.init?.cwd ?? ''
    if (e.argv.join(' ') === 'git status --porcelain --untracked-files=all --ignore-submodules=none')
      return out(0, options.dirty?.includes(at) ? ' M src/a.ts\n?? notes.md\n' : '')
    if (e.argv.join(' ') === 'git submodule status')
      return out(0, options.submodules?.includes(at) ? ' 74bb467 sub (heads/main)\n' : '')
    if (e.argv.join(' ') === 'git for-each-ref --count=1 --contains HEAD --format=%(refname) refs/heads refs/remotes refs/tags')
      return out(0, options.orphaned?.includes(at) ? '' : 'refs/heads/x\n')
    return out(0, '')
  })
  on('tool.call', { tool: 'AskUserQuestion' }, ($, e) => {
    state.asked = true
    return { result: { questions: e.questions, answers: { [e.questions[0]?.question ?? '']: 'Cancel' } } }
  })
  on('tool.call', { tool: 'Bash' }, () => {
    state.didRun = true
    return { result: { stdout: 'command ran', stderr: '', interrupted: false } }
  })
  return state
}

describe('linked worktree removal', () => {
  test('a plain remove of a registered linked worktree runs without asking, and the reason is shown', async ($, on) => {
    const logs: string[] = []
    const state = worktreeTargets(on, { logs })
    const ran = await $.tool.call({ tool: 'Bash', command: 'git worktree remove .worktrees/feat-a' })
    expect(state.asked).toBe(false)
    expect(state.didRun).toBe(true)
    expect(ran.result?.stdout).toContain('auto-proceed')
    expect(ran.result?.stdout).toContain(LINKED[0]!)
    expect(logs[0]).toContain('auto-proceed')
  })

  const auto = [
    ['a sibling worktree through git -C', `git -C ${MAIN} worktree remove ../aidt-content-forge-feat-b`],
    ['a sibling worktree after cd, with --', `cd ${MAIN} && git worktree remove -- ${LINKED[1]}`],
    ['two worktrees through a variable', `R=${MAIN}; git -C "$R" worktree remove .worktrees/feat-a; git -C "$R" worktree remove ../aidt-content-forge-feat-b`],
    ['--force on a clean worktree', 'git worktree remove --force .worktrees/feat-a'],
    ['-f after --, with output filters', `git -C ${MAIN} worktree remove -f -- ${LINKED[1]} 2>&1 | tail -3`],
    ['a final pipe into cat', 'git worktree remove .worktrees/feat-a; git worktree remove ../aidt-content-forge-feat-b 2>/dev/null | cat'],
    ['final pipes into head and tail', 'git worktree remove .worktrees/feat-a 2>&1 | head -n 5 | tail -1'],
    ['prune and list around it', 'git worktree prune -v && git worktree remove .worktrees/feat-a && git worktree list --porcelain'],
    ['a relative cd without CDPATH', 'cd .worktrees && git worktree remove feat-a'],
  ]
  for (const [name, command] of auto) {
    test(`proceeds without asking: ${name}`, async ($, on) => {
      const state = worktreeTargets(on)
      const ran = await $.tool.call({ tool: 'Bash', command: command! })
      expect(state.asked).toBe(false)
      expect(ran.result?.stdout).toContain('auto-proceed')
    })
  }

  const asks = [
    ['the main worktree', `git -C ${LINKED[0]} worktree remove ${MAIN}`],
    ['--force on the main worktree', `git -C ${LINKED[0]} worktree remove --force ${MAIN}`],
    ['an unregistered folder', `git worktree remove ${ROOT}/unregistered`],
    ['a missing path', 'git worktree remove ../gone'],
    ['a mix with rm -rf', 'git worktree remove .worktrees/feat-a && rm -rf build'],
    ['a mix with a risky git command', 'git worktree remove .worktrees/feat-a; git branch -D feat-a'],
    ['a command substitution', 'git worktree remove "$(ls -d .worktrees/*)"'],
    ['a pipe into a shell', 'git worktree remove .worktrees/feat-a | sh'],
    ['a pipe into tee', 'git worktree remove .worktrees/feat-a | tee log.txt'],
    ['a filter-looking word inside quotes', `git worktree remove "${LINKED[0]} | cat"`],
    ['an or-chain', 'git worktree remove .worktrees/feat-a || true'],
    ['an output redirect to a file', 'git worktree remove .worktrees/feat-a > removed.txt'],
    ['a doubled force flag', 'git worktree remove -ff .worktrees/feat-a'],
    ['a filter pipe before another command', 'git worktree remove .worktrees/feat-a | cat; git worktree remove ../aidt-content-forge-feat-b'],
    ['a cd that a pipe runs in a subshell', `cd ${ROOT} | cat && git worktree remove -f aidt-content-forge-feat-b`],
    ['a redirect-looking word after an escaped space', 'git worktree remove -f .worktrees/feat-a\\ 2>/dev/null'],
    ['a branch deletion inside quotes', `git worktree remove .worktrees/feat-a && echo 'git branch -D feat-a'`],
    ['a branch deletion through xargs after it', 'git worktree remove .worktrees/feat-a; git branch --merged | xargs git branch -d'],
    ['an unknown variable', 'git worktree remove $W'],
    ['another command in the chain', 'npm run build && git worktree remove .worktrees/feat-a'],
    ['a worktree move first', 'git worktree move .worktrees/feat-a ../x; git worktree remove ../x'],
    ['a forced checkout that empties it first', 'git -C .worktrees/feat-a add -A && git -C .worktrees/feat-a checkout -f && git worktree remove .worktrees/feat-a'],
    ['a safe-looking git command after it', 'git worktree remove .worktrees/feat-a && git branch -d feat-a'],
  ]
  for (const [name, command] of asks) {
    test(`still asks: ${name}`, async ($, on) => {
      const state = worktreeTargets(on)
      const ran = await $.tool.call({ tool: 'Bash', command: command! })
      expect(state.asked).toBe(true)
      expect(state.didRun).toBe(false)
      expect(ran.deny).toContain('cancelled')
    })
  }

  for (const [name, command, options] of [
    ['--force on a worktree with uncommitted work', 'git worktree remove --force .worktrees/feat-a', { dirty: [LINKED[0]!] }],
    ['a plain remove of a worktree with uncommitted work (status settings can hide untracked files from git)', 'git worktree remove .worktrees/feat-a', { dirty: [LINKED[0]!] }],
    ['--force on a locked worktree', 'git worktree remove -f .worktrees/feat-a', { locked: [LINKED[0]!] }],
    ['--force on a worktree with submodules', 'git worktree remove -f .worktrees/feat-a', { submodules: [LINKED[0]!] }],
    ['a detached worktree whose commits no branch or tag holds', 'git worktree remove .worktrees/feat-a', { detached: [LINKED[0]!], orphaned: [LINKED[0]!] }],
    ['a word that ends another worktree path, which git removes first', 'git worktree remove .worktrees/feat-a', { list: [MAIN, ...LINKED, `${ROOT}/other/.worktrees/feat-a`] }],
    ['a worktree inside the one removed', 'git worktree remove .worktrees/feat-a', { list: [MAIN, ...LINKED, `${LINKED[0]}/.worktrees/sub`] }],
    ['a relative cd while CDPATH is set', 'cd .worktrees && git worktree remove feat-a', { env: { CDPATH: '/elsewhere' } }],
  ] as [string, string, WorktreeOptions][]) {
    test(`still asks: ${name}`, async ($, on) => {
      const state = worktreeTargets(on, options)
      const ran = await $.tool.call({ tool: 'Bash', command })
      expect(state.asked).toBe(true)
      expect(state.didRun).toBe(false)
      expect(ran.deny).toContain('cancelled')
    })
  }

  test('a detached worktree whose commits a branch holds is removed without asking', async ($, on) => {
    const state = worktreeTargets(on, { detached: [LINKED[0]!] })
    const ran = await $.tool.call({ tool: 'Bash', command: 'git worktree remove .worktrees/feat-a' })
    expect(state.asked).toBe(false)
    expect(ran.result?.stdout).toContain('auto-proceed')
  })

  test('an unattended worker removes a clean linked worktree without the allowlist', async ($, on) => {
    const state = worktreeTargets(on, { env: { BLAST_RADIUS_UNATTENDED: '1' } })
    const ran = await $.tool.call({ tool: 'Bash', command: 'git worktree remove --force .worktrees/feat-a 2>&1 | tail -2' })
    expect(state.asked).toBe(false)
    expect(state.didRun).toBe(true)
    expect(ran.result?.stdout).toContain('auto-proceed')
  })

  test('an unattended worker removing a worktree with work in it is denied, not asked', async ($, on) => {
    const state = worktreeTargets(on, { env: { BLAST_RADIUS_UNATTENDED: '1' }, dirty: [LINKED[0]!] })
    const ran = await $.tool.call({ tool: 'Bash', command: 'git worktree remove --force .worktrees/feat-a' })
    expect(state.asked).toBe(false)
    expect(state.didRun).toBe(false)
    expect(ran.deny).toContain('unattended worker')
  })

  test('a worktree remove chained with a branch delete keeps the question', async ($, on) => {
    const state = worktreeTargets(on)
    const ran = await $.tool.call({ tool: 'Bash', command: 'git worktree remove .worktrees/feat-a | tail -2; git branch -d feat-a' })
    expect(state.asked).toBe(true)
    expect(state.didRun).toBe(false)
    expect(ran.deny).toContain('Deleting branch feat-a')
  })
})
