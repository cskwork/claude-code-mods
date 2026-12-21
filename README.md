# claude-code-mods

Mods for Claude Code (2.1.287+): plugins of function hooks that observe, rewrite or answer
what Claude Code does and draw their own UI. Based on
[Getting started with Claude Code mods](https://claude.dev/blog/getting-started-with-claude-code-mods/).

Landing page: https://cskwork.github.io/claude-code-mods/

| Mod | What it does |
| --- | --- |
| [`token-weather`](token-weather) | A one-line forecast of the context window above the prompt: ☀ Clear → ↯ Compact soon, tokens used, a sparkline of the last 12 turns, and how much the last turn added. |
| [`blast-radius`](blast-radius) | **Off by default** since 0.8.0; [turn it on](#blast-radius-turn-it-on) with its `enabled` option. Once on: before a risky Bash command runs (recursive `rm`, destructive git including `worktree remove` and file checkout/restore, `kubectl delete`, SQL wipes, migrations), dry-runs what it would touch and asks **Proceed** or **Cancel**. Deletes that stay inside system temp or a `.scratch`/`tmp`/`.tmp` folder [run without asking](#blast-radius-safe-targets), and so does [`git worktree remove` of a linked worktree with no uncommitted work](#blast-radius-linked-worktree-removal), for unattended workers too. Branch deletion, local or remote, always asks. Cancel denies; `BLAST_RADIUS_UNATTENDED=1` skips the dialog and requires the explicit [unattended allowlist](#blast-radius-unattended-sessions), as does an unavailable dialog. |
| [`usage-reporter`](usage-reporter) | Shows the weekly (`seven_day`) limit percentage and reset time in `/usage-reporter`. With your receiver URL, account ID and token configured, sends fresh readings on hourly ticks while Claude Code runs. Off by default. |
| [`template`](template) | Starter mod, not installed: a slash command, a status line entry, a band, and a `$.state` contract with a test. |

## Install

Inside Claude Code:

```
/plugin marketplace add cskwork/claude-code-mods
/plugin install token-weather@claude-code-mods
/plugin install blast-radius@claude-code-mods
/plugin install usage-reporter@claude-code-mods
/reload-plugins
```

### blast-radius turn it on

Since **0.8.0** blast-radius installs switched off: it registers no hook and every
command runs as if it were not installed. To turn it on, set its `enabled` option and restart Claude Code (or run `/reload-plugins`):

```bash
echo '{"enabled": "true"}' | claude plugin configure blast-radius@claude-code-mods --values-stdin
```

This saves `pluginConfigs["blast-radius@claude-code-mods"].options.enabled` in
`~/.claude/settings.json`. Save `"false"` the same way, or run
`claude plugin disable blast-radius@claude-code-mods`, to turn it off again. Everything below applies only while it is on.

### blast-radius safe targets

Since **0.3.0**, a command runs without the question when every risk it carries
is a recursive `rm` and every target resolves inside one of:

- system temp: `/tmp`, `/var/tmp`, `/usr/tmp`, or `$TMPDIR` when it sits under
  system temp (macOS `/var/folders/...`). The temp folder itself and `/tmp/*` still ask.
- a folder named `.scratch`, `tmp` or `.tmp` anywhere in the path, such as
  `scripts/.scratch` or `~/.cache/tmp`. A relative target must name that folder
  itself; `cd /tmp; rm -rf build` still asks.

Targets are resolved with `realpath`, so a temp symlink into a project still asks.
The command text is read, never run: unknown variables, command or process
substitution, assignments that may not run, a changed `PATH`, an `rm` behind
`sudo`/`xargs` or inside a subshell, patterns before the last path part, and any
other risk in the same command (git, SQL, kubectl) keep the question. The Bash
result and the log say why the command ran unasked.

### blast-radius linked worktree removal

Since **0.5.0**, `git worktree remove <path>` runs without the question when every
risk in the command is such a removal and `<path>` resolves (through `realpath`)
to a linked worktree that `git worktree list --porcelain` registers for that
repository, not the main one. `git -C repo worktree remove ../repo-feature`
qualifies too. Without `--force`, git itself refuses to remove a worktree with
modified or untracked files, so only ignored files (such as `node_modules` or
build output) can go.

Since **0.6.0**, the same holds for unattended workers, with no allowlist needed,
and with or without `-f`/`--force`, but only for a worktree that holds nothing the
removal would lose: `git status --porcelain --untracked-files=all
--ignore-submodules=none` there is empty (so a `status.showUntrackedFiles=no`
setting hides nothing), `git submodule status` is empty, the worktree is not
locked, and a detached HEAD is contained in some branch, remote branch or tag.
`git worktree prune` and `git worktree list` may share the chain, and output
filters that end the whole command (`2>&1`, `2>/dev/null`, `| tail -3`,
`| head -n 5`, `| cat`) no longer bring the question back.

A worktree with modified, staged or untracked files, submodules, a lock, or
detached commits no ref holds; a worktree with another worktree inside it; a
word that also ends another worktree's path (git matches that suffix before it
reads the word as a path); the main worktree; a path git does not list or that
does not exist; unknown variables and substitutions; a pipe that does not end the
command (a `cd` before it would run in a subshell) or any other pipe or redirect;
and any other command in the same chain (a command such as `git checkout -f`
could empty the worktree first) keep the question; an unattended worker is
denied instead. Only assignments and `cd` may come before it. Edits hidden from
`git status` with `git update-index --assume-unchanged` or `--skip-worktree` are
not seen, as in 0.5.0, and neither are commits that only the worktree's HEAD
reflog still holds (work committed on a detached HEAD before checking a branch
out again, or commits a rebase replaced).

Branch deletion is never automatic. Since **0.6.0**, `git branch -d`/`--delete`
(not only `-D`), `git branch -M`, `-C` or `-f`, `git checkout -B` and
`git switch -C` (they replace a branch),
`git push <remote> --delete <branch>`, `git push <remote> :<branch>`,
`git push --prune` or `--mirror`, `git update-ref -d` or `--stdin`, an alias
set in the same command (`git -c alias.x=…`, `--config-env`, `git config alias.x`,
`GIT_CONFIG_KEY_n=alias.x`), `gh pr merge` or `gh pr close` with
`--delete-branch`, and `gh api -X DELETE …/git/refs/…` are risks of their own. Every `git` or `gh` word
counts, wherever it sits: after `xargs`, `do` or `then`, behind `sudo -u`, `env`
or `nice`, as `\git`, in a subshell, or inside quotes such as `bash -c '…'`; so
does an abbreviated long option (`--del`), bundled short flags (`-df`) or a
global option (`git -c k=v`). An attended session asks, and an unattended worker
is denied even inside its allowlist. Text that only mentions such a command, such
as a commit message, asks too. A hook reads the command text, so an alias set
earlier or a script that deletes a branch is out of its reach. Removing a
worktree leaves its branch and commits in place.

### blast-radius unattended sessions

Since **0.4.0**, set `BLAST_RADIUS_UNATTENDED=1` before starting a factory worker
to skip the confirmation dialog even when the host can show it. The safe-target
rules above run first; other risky commands go straight to the existing allowlist
decision. Commands it does not allow are denied immediately with the risk and an
instruction to record the command in the result summary and continue without it.
Only the exact value `1` enables this mode. Leave it unset for interactive sessions.

Since **0.2.0**, if the confirmation dialog throws because nobody can answer,
blast-radius proceeds only when **every risk's targets and execution directories
(cwd / git `-C`, including the git working-tree root)** fall under an explicitly
allowed prefix. Without `BLAST_RADIUS_UNATTENDED=1`, successful dialogs keep the
same Proceed/Cancel behavior; Cancel always denies. Auto-proceed adds its reason
to the Bash result so it appears in the transcript.

The allowlist is `${BLAST_RADIUS_ALLOW_FILE:-~/.config/blast-radius/unattended-allow}`.
Set the environment variable before starting Claude Code to use a different file.
Use one absolute directory prefix per line; blank lines and `#` comments are ignored:

```text
# Only directories owned by these workers
/absolute/path/to/agent-repository
/absolute/path/to/agent-worktrees
```

Earlier assignments in the same command (`W=/absolute/worktree; git -C "$W" ...`),
`~`, quotes, relative targets, and sequential `cd ... && ...` are resolved without
executing shell text. Prefix matching respects directory boundaries and resolves
symlinks with `realpath`. Missing/unreadable/invalid allowlists, paths that `realpath`
cannot resolve (including missing targets on some systems), unresolved variables,
unsupported shell constructs, SQL wipes, migrations, cluster deletion and force
pushes still deny with an explicit reason. No allowlist is installed by default.

Since **0.7.0**, a sequence may also hold read-only segments, such as
`git status -sb | head -2 && rm -rf <allowed path>`. A segment counts as read-only
when every command in its pipeline is `ls`, `pwd`, `echo`, `head`, `tail`, `wc`,
`grep`, `cat`, or `git status|log|diff|show|rev-parse` (no `--output`, no `-c`).
Its only redirects may be `2>/dev/null`, `>/dev/null` or `2>&1`. Such a segment is
skipped when the affected paths are resolved. Pipes or redirects on a risky segment,
`$(...)`, and `||` still deny. Every deny names the reason and ends with a rewrite
tip: run the risky `git`/`rm` command alone, as its own Bash call, with literal
paths.

### usage-reporter 빠른 설치 (한국어)

준비물은 Claude Code 2.1.287 이상(최신 버전 권장), Python 3, git입니다.
GitHub 또는 복제한 Git 저장소 중 **한 곳만** 마켓플레이스로 추가하세요.

GitHub에서 설치:

```bash
git clone https://github.com/cskwork/claude-code-mods.git
cd claude-code-mods
python3 scripts/setup-usage-reporter.py
```

다른 Git 서버에서 설치 (`git.example.com/your-team`은 실제 저장소 주소로 바꾸세요):

```bash
git clone https://git.example.com/your-team/claude-code-mods.git
cd claude-code-mods
python3 scripts/setup-usage-reporter.py --marketplace https://git.example.com/your-team/claude-code-mods.git
```

Windows에서는 `python3` 대신 `py -3`를 사용하세요. macOS와 Claude Code 2.1.300에서 검증했습니다.

스크립트는 설치하는 사람 본인의 계정 UUID, 수신 URL, 수신 키를 물어봅니다. 저장소에는
운영 주소, 실제 UUID, 키가 없습니다. 수신 URL은 직접 입력해야 합니다. 키는 화면에 표시되지
않고, Claude Code 보안 저장소에 들어갑니다.
보고는 마지막 질문에 `y`라고 답할 때만 켜집니다. 끝나면 Claude Code에서 `/reload-plugins`를
실행하고 `/usage-reporter`로 상태를 확인하세요. 자세한 내용은
[usage-reporter/README.md](usage-reporter/README.md)에 있습니다.

## Make a new mod

```bash
scripts/new-mod.sh my-mod "One line about what it does"
claude --plugin-dir "$PWD/my-mod"     # hot-reloads on every save
```

The script copies `template/`, renames it, adds it to `.claude-plugin/marketplace.json`,
then runs `claude plugin validate` and `claude plugin test` on it.

A mod is three files plus an optional state contract:

```
my-mod/
├── .claude-plugin/plugin.json   name, version, description, "types"
├── hooks/hooks.json             { "modules": ["./register.tsx"] }
├── hooks/register.tsx           export const register: Register = on => { ... }
├── types/index.d.ts             PluginState contract for $.state values
└── tests/my-mod.test.ts         claude plugin test my-mod
```

Rules that bite:

- Every hook is `($, e, next)`. Call `next(e)` to pass on, `next({ ...e, x })` to rewrite, return without it to answer.
- Keep values in `$.state` (`atom` / `read` / `update`); module variables reset on every hot reload.
- No Node, no DOM: files, processes, clock and UI go through `$`. UI elements come from `$.ui.resolve(e)`.
- Test mocks are hooks too: `on('process.run', ($, e) => ({ value: ... }))`.
- After the engine loads a mod it writes `.claude-plugin/types/` beside it, so `tsc -p <mod>` type-checks it (gitignored).

## Check

```bash
for m in token-weather blast-radius usage-reporter template; do claude plugin validate $m && claude plugin test $m; done
python3 blast-radius/scripts/test-enabled.py
python3 usage-reporter/scripts/test-enabled.py
python3 -m unittest discover -s scripts -p 'test_setup*.py'
```
