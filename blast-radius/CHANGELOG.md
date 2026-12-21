# Changelog

## 0.8.0 - 2026-12-21

- Changed: off by default. The new `enabled` option (default `false`) gates the
  whole mod: while it is off no hook is registered, so every Bash command,
  including one from a `BLAST_RADIUS_UNATTENDED=1` worker, runs as if the mod
  were not installed. Turn it on with
  `echo '{"enabled": "true"}' | claude plugin configure blast-radius@claude-code-mods --values-stdin`
  and a restart; nothing else about the checks changed.
- Tests: `claude plugin test blast-radius` checks the off default; the checks
  themselves run with the option on through `scripts/test-enabled.py`, in an
  isolated plugin copy (`tests/enabled.fixture.ts`).

## 0.7.0 - 2026-12-21

- Read-only checks no longer sink an unattended chain. In the allowlist
  decision, a segment made only of `git status`/`log`/`diff`/`show`/`rev-parse`,
  `git branch --show-current`, `ls`, `pwd`, `echo`, `head`, `tail`, `wc`, `grep`
  or `cat` (named literally; `git` takes only `-C` before the subcommand and no
  `--output`/`--ext-diff`) adds nothing to the scope, and may be a pipeline of
  them or discard output with `2>/dev/null`, `>/dev/null` or `2>&1`. Its only
  `$` outside single quotes may be a double-quoted `"$NAME"` or `"${NAME}"` not
  followed by `[`, so it cannot assign (`${D:=x}`, zsh `${D::=x}`) or run a
  planted value (`$[x]`, `${!x}`, `${a[x]}`, zsh GLOB_SUBST on `$x`). git words
  are checked after quote, escape and variable expansion, and unquoted
  `{}*?[]` in them deny, so braces cannot inject `-c`, `clean` or `branch -D`;
  any abbreviation of `--output` or `--ext-diff` (`--outp`) is refused.
- Changed: an unquoted `#` that starts a word (a shell comment) now denies the
  unattended allowlist and the worktree-removal shortcut. `ls # \` before a
  newline made the shell run the next line that this reader joined into the
  comment; this also closes the same hole after a risky command.
- Changed: a backslash-newline (line continuation) outside single quotes now
  denies the unattended allowlist and the worktree-removal shortcut. The shell
  joins the lines, except at the end of a comment, so `ls \⏎#c \⏎git reset
  --hard` ran a hidden line and `--out\⏎put=` slipped past the option check.
- Fixed: a command with a backslash-newline (or backslash-CRLF) or a final
  backslash is read three ways (continuations removed, turned into newlines,
  turned into spaces, the old reading), with a final backslash dropped, and every
  risk any reading finds is reported. Before, `git re\⏎set --hard`,
  `r\⏎m -rf x`, `git branch -\⏎D x`, `ls \⏎#c \⏎rm -rf x`, `echo a\\⏎rm -rf x`
  and `git reset --hard\` carried no risk at all and ran without the question,
  attended or not. Commands without either read exactly as before.
- Because one command can need one continuation read as a line break and
  another as a join (`ls #c \⏎git re\⏎set --hard`), such a command also gets a
  check-less "Line continuation blast-radius cannot read" risk whenever its
  joined text names a word a rule checks (`rm`, `git`, `kubectl`, `gh`, a
  `GIT_CONFIG_*` alias, SQL wipes, migrations). The words come from the rule
  tables. The same risk is added, whatever the words, when a continuation has
  text right before its backslash and right after its newline (also for
  `\␍⏎`), as in `ls #c\⏎r\⏎m -rf x` or `ls x\␍⏎r\⏎m -rf x`: it may join or
  split words depending on what came before. An attended session asks; a
  worker is denied. `echo a \⏎b` and `curl -s \⏎  -H x` still carry no risk.
- Known limits: command names hidden by quoting or expansion (`r""m`,
  `$'\x72m'`, `${x:-rm}`, aliases) are not detected; this predates 0.7.0.
  `git status -sb | head -2 && git reset --hard origin/main` in an allowlisted
  repository now runs unasked; 31 worker commands were denied in ten days for
  the read-only pipe alone.
- Risky segments keep the 0.6.0 rules: a pipe or redirect on `rm`/`git`, a pipe
  into anything outside the set (`xargs`, `sh`, `bash`, `tee`, …), `$(...)` and
  backticks (also inside double quotes), `<`, `<(...)`, `>`/`>>` to a file, `&`
  and `||` still deny. A non-risky command that writes (`git merge`) still may
  not share the chain with a risk.
- Both unattended denies (worker and dismissed dialog) now name the reason (for
  example `"git merge" is not a risk blast-radius can bound…`; an unsupported
  operator now names its character) and a one-line tip: run the
  risky git/rm command alone, as its own Bash call, with literal paths and no
  pipes, `$(...)` or redirects. The worker deny keeps "Record it in your summary
  and continue without it."

## 0.6.0 - 2026-12-19

- Agents clean up worktrees freely. Removing a registered linked worktree now runs
  without the question for unattended workers too (no allowlist needed), with or
  without `-f`/`--force`, when the worktree holds nothing the removal would lose:
  no modified, staged or untracked files (checked with `--untracked-files=all
  --ignore-submodules=none`, whatever the repository's status settings), no
  submodules, no lock, and no detached commits that no branch, remote branch or
  tag holds. `git worktree prune` and `git worktree list` may share the chain,
  and output filters that end the whole command (`2>&1`, `2>/dev/null`,
  `| tail -3`, `| head -n 5`, `| cat`) no longer bring the question back.
- Changed: a plain `git worktree remove` of a worktree with uncommitted work now
  asks (0.5.0 let it through because git refuses it, but a
  `status.showUntrackedFiles=no` setting lets git delete untracked files).
- Branch deletion is never automatic. `git branch -d`/`--delete` (before, only
  `-D`), `git branch -M`/`-C`/`-f`, `git checkout -B`, `git switch -C`/
  `--force-create`, `git push <remote> --delete <branch>`,
  `git push <remote> :<branch>`, `git push --prune`/`--mirror`,
  `git update-ref -d`/`--stdin`, an alias set in the same command
  (`git -c alias.x=…`, `--config-env`, `git config alias.x`,
  `GIT_CONFIG_KEY_n=alias.x`), `gh pr merge`/`gh pr close --delete-branch` and
  `gh api -X DELETE …/git/refs/…` are risks. Every `git` or `gh` word counts
  wherever it sits (after `xargs`, `do`, `then`, `sudo -u`, `env`, `nice`, as
  `\git`, in a subshell, inside `bash -c '…'`), and so do abbreviated long
  options (`--del`), bundled short flags (`-df`), quotes and global options
  (`git -c k=v`). An attended session asks with the branch's unpushed or last
  commits, and an unattended worker is denied, even inside its allowlist, which
  before allowed `git branch -D` there.
- Changed: a command that only mentions such a git or gh command in its text
  (a commit message, an echo) now asks too, and `git branch -f`, `git checkout
  -B` and `git switch -C`, which ran unasked before, ask (workers are denied).
- A remove of a worktree that would lose work, of a worktree with another
  worktree inside it, or with a word that also ends another worktree's path (git
  matches that suffix first), the main worktree, unlisted paths, a pipe that does
  not end the command, other pipes or redirects, and other commands in the chain
  keep the question; workers are denied instead.
- With `CDPATH` set, a relative `cd` before the removal keeps the question: the
  shell could change to a different folder of the same name.
- Known limits: edits hidden with `git update-index --assume-unchanged` or
  `--skip-worktree` are not seen (checking would mean reading the whole index
  listing, megabytes in large repositories); commits only the worktree's HEAD
  reflog holds (detached work before checking a branch out again, commits a
  rebase replaced) go with the worktree, because asking for them would ask after
  every rebase; and an alias set earlier or a script that deletes a branch is out
  of a text reader's reach.

## 0.5.0 - 2026-12-03

- Run `git worktree remove <path>` without the Proceed/Cancel question when every
  risk in the command is such a removal, none uses `-f`/`--force`, and each path
  resolves (through `realpath`) to a linked worktree that
  `git worktree list --porcelain` registers for that repository. Without
  `--force`, git refuses to remove a worktree with modified or untracked files,
  so only ignored files can be lost. The Bash result and the log say why it ran
  unasked. `git -C repo worktree remove ../repo-feature` (a sibling worktree)
  qualifies; before, interactive sessions asked for every worktree removal.
- `--force`, the main worktree, unlisted or missing paths, unknown variables,
  substitutions, pipes, and any other command in the same chain (even
  `git branch -d`) keep the question, because a command such as `git checkout -f`
  could empty the worktree first. `BLAST_RADIUS_UNATTENDED=1` workers keep the
  unattended allowlist for worktree removal.

## 0.4.0 - 2026-11-06

- Skip the Proceed/Cancel question when `BLAST_RADIUS_UNATTENDED=1`, even on
  hosts that can show it. Five factory workers stalled between 2026-10-26 and
  2026-11-05 waiting for answers and ended as `OUTPUT_SCHEMA_FAILED`.
- Apply the existing unattended allowlist immediately. If it does not allow the
  command, deny with the risk and tell the agent to record it in its result
  summary and continue without it. System temp and `.scratch`/`tmp`/`.tmp`
  deletes still qualify first; interactive sessions keep Proceed/Cancel behavior.

## 0.3.0 - 2026-10-29

- Run recursive deletes without the Proceed/Cancel question when every risk in the
  command is a recursive `rm` and every target resolves (through `realpath`) inside
  system temp (`/tmp`, `/var/tmp`, `/usr/tmp`, or `$TMPDIR` when it sits under
  system temp) or inside a folder named `.scratch`, `tmp` or `.tmp`. The temp
  folder itself, `/tmp/*`, and relative targets that do not name such a folder
  still ask. The Bash result and the log say why the command ran unasked.
- The command text is read, never run. Unknown variables, command or process
  substitution, assignments that may not run, a changed `PATH`, an `rm` behind
  `sudo`/`xargs` or inside a subshell, patterns before the last path part, and any
  other risk in the same command keep the question.
- Treat each line and each bare `&` as a new command when looking for risks.
  Before, `cat <<'EOF' … EOF` followed by `rm -rf dir` on a later line, or
  `rm -rf /tmp/x` then `git reset --hard` on the next line, hid the later command
  from the check.
- Before this, the check ran only after the question failed, so hosts that can show
  the question (Paseo, the terminal) asked even for `/tmp` and `.scratch` cleanup;
  two workers waited 15 and 24 minutes on such deletes on 2026-10-29.

## 0.2.0 - 2026-10-28

- Let unattended workers proceed after a failed confirmation dialog only when all
  affected targets and cwd / git `-C` directories are inside the configured
  `BLAST_RADIUS_ALLOW_FILE` (default `~/.config/blast-radius/unattended-allow`).
- Resolve earlier command-local assignments, tilde, quotes and relative paths;
  check canonical paths and directory boundaries, and explain auto-proceed in the
  returned Bash result. Unresolved or non-filesystem risks still deny explicitly.
- Add `git worktree remove` previews and allow eligible unattended file checkouts,
  covering the factory worktree removal and delivery-checkout incidents from the
  2026-10-28 retrospective. Attended Proceed/Cancel behavior is preserved.

## 0.1.0

- Preview risky Bash commands and require Proceed before running them.
