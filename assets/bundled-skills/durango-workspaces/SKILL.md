---
name: durango-workspaces
description: Work safely in a repository that has a durango.toml at its root, where several agents work at once (works with plain Git/GitHub repositories as well as Durango Source). Use before you edit files, install dependencies, run dev servers or tests that write, or commit in such a repository; when running target checks (`ws check`); when finishing a coding task (branch/PR on GitHub or open/auto-land a change on Durango Source); or to pick up an existing open change. Not needed to answer questions, read code, or look things up.
---

# Durango workspaces

A repository with a `durango.toml` is shared by several agents at once. Its
base checkout only tracks `main`: never edit, install, commit, or `git push`
there. Each task gets its own **workspace**: an isolated git worktree under
`~/.durango/ws/<repo>/<name>` with copy-on-write clones of the dependency
directories, local env files, and a private port block. Creating one takes a few
seconds.

## When to create one

Create the workspace when the task needs to change something: edit files,
install packages, run a dev server, run tests that write files, or open a
PR/change. Questions, explanations, code reading, `git log`, and other read-only
look-ups don't need one; answer them from the base checkout.

Skip creating one when you are already in a workspace: your working directory
is under `~/.durango/ws/`, or your prompt has a `[Durango workspace]` block that
names it. Use that one for the whole task and don't make a second.

## Start

```bash
# On Durango Source (detached worktree, starts from main on Source):
durango-code ws new fix-sidebar-dots
# On GitHub / plain Git (checks out a local branch, starts from latest origin/main):
durango-code ws new fix-sidebar-dots --branch
# Monorepos: clone only the durango.toml target(s) you need:
durango-code ws new fix-sidebar-dots --target <target>

cd "$(durango-code ws path fix-sidebar-dots)"
```

- `ds` is an alias for `durango-code` (`ds ws new …`).
- Do all of the task's work inside the workspace, including installs, dev
  servers and tests. If your shell starts in the base checkout on later turns,
  `cd` back into the workspace (or use its paths) before running anything.
- In a monorepo with multiple `[target.<name>]` entries in `durango.toml`, pass
  `--target <name>` (repeatable or comma-separated) to `ws new` so it skips
  unrelated `node_modules` and `target/` directories. If scope grows later,
  materialize additional dependencies on demand with `durango-code ws deps --target <name>`
  (or `ws deps --all` / `ws deps --dir <subdir>`).
- For long-lived tasks when `main` has moved on, run `durango-code ws sync`
  inside the workspace to rebase cleanly onto the latest default branch tip
  (creates a pre-rebase backup commit and exits `3` on conflicts).
- New workspaces copy local env files such as `.env.local` and `.dev.vars` from
  the base checkout by default (pass `--no-copy-env` to skip). On Durango Source
  repos, if env files are missing, run `durango-code env files pull` to restore
  them from the vault.
- Ports: use the workspace's block (`$PORT`, `$DURANGO_PORT_<TARGET>` in
  `.durango/ws.env`), never a hard-coded port.
- On Durango Source, to continue an existing open change (yours from an earlier
  thread, or another agent's): `durango-code ws new <name> --change <id>`.
  `change amend` and `land` there update that same change.
- If `durango-code` / `ds` is already on your `PATH`, don't reinstall it.

## Run things and check your work

- Long-running dev servers go through the server queue so agents share a few
  slots: `durango-code ws serve <name>` (run it in the background). It waits for
  a free slot, first come first served. Check with `durango-code ws servers` and
  stop yours as soon as you're done: `durango-code ws stop <name>`. Don't start
  dev servers directly.
- Commands that finish (tests, typecheck, lint, builds) don't need a slot:
  `durango-code ws run <name> -- <cmd>`, or run them in the workspace directory.
- Run affected `durango.toml` target checks locally (works offline on both
  GitHub and Durango Source repos):
  ```bash
  durango-code ws check               # runs `fast` checks for affected targets
  durango-code ws check --verify      # or `--full` / `--all` / `--target <t>`
  ```
- On Durango Source repos with a vault: `durango-code run -- <cmd>` injects
  development secrets, and `durango-code env files pull` restores missing local
  env files.

## Finish

How you finish depends on whether the repository uses **GitHub / plain Git** or
**Durango Source** (check `git config --get orion.cloudrepoid` or `git remote -v`
if unsure).

### Option A: Plain Git / GitHub repository

1. Run `durango-code ws check` to verify affected `durango.toml` targets pass.
2. If the workspace is detached (created without `--branch`), create a branch:
   `git checkout -b <branch-name>`.
3. Commit your changes, push the branch (`git push -u origin <branch-name>`),
   and open a pull request if requested (`gh pr create`).
4. Stop any running dev server (`durango-code ws stop <name>`). Keep the
   workspace until the PR is merged or the user asks to remove it; clean up
   merged workspaces with `durango-code ws rm <name>` or
   `durango-code ws prune --check-main`.

### Option B: Durango Source repository

Finish a coding task by opening a change with `durango-code change create`:

```bash
durango-code change create --title "Fix sidebar dots" --description-file /tmp/fix-sidebar-dots.md
durango-code change amend                       # more edits go into the same change
durango-code change amend --description-file /tmp/fix-sidebar-dots.md   # rewrite the description
```

- `change create` runs the repository's fast checks for the targets you touched
  and refuses without a description.
- **Respect `[approval].auto_land` in `durango.toml`:**
  - When a repository enables `auto_land` (`"non_deploying"`, `"normal"`, or
    `"all"`), `change create` automatically lands eligible changes to `main`.
    Do **not** pass `--no-auto-land` or tell subagents `"Do NOT land"` unless
    the user explicitly asked to keep changes open for review.
  - If you need an internal review/fix loop before merging, either run the
    review before `change create`, or pass `--no-auto-land` during the
    review/fix pass and let the change land once the fixes are applied — don't
    leave reviewed changes parked open unless the user asked.
  - Sensitive changes need a passed non-author `review` check or user approval.
    An independent agent using the author's account cannot record `change review`.
    Follow any explicit standing owner approval in the project's instructions
    within its stated limits. One-way doors always require explicit user approval.
  - When `auto_land` is `"off"` (or unset), opening the change ends the task —
    don't run `durango-code land` unless the user asks.
- Write the description like a pull request's, in Markdown: what changes and
  why, how it works (approach, key files), how you verified it, and anything
  risky or worth a close look. Keep it current when an amend changes the
  approach.
- Show UI changes with screenshots: `durango-code change attach shot.png` uploads
  them and prints `![…](url)` lines to put in the description.
- Paths the repository publishes publicly (its `durango.toml` lists them) need
  `--public-description "…"` and must not depend on private paths.
- `durango-code change create --snapshot` backs up work in progress; snapshots
  never land.
- Every amend is kept as a revision: `durango-code change log` lists them,
  `change diff --from N --to M` shows what changed between two, and
  `change restore --rev N` undoes a bad amend.
- Large tasks can land as a stack of small changes: `durango-code commit -m "…"`
  makes a local commit backed up on the server as a draft, `durango-code sl`
  shows the stack, and `change create --stack` opens one change per commit.
- Report the change URL exactly as the CLI prints it (and whether it merged or
  remains open awaiting approval/review).

### Landing and production deploys (Durango Source)

When a change stayed open (e.g. `auto_land = "off"`, sensitive/one-way-door, or
held for review) and the user says "land it" / "ship it", run `durango-code land`
for what they asked:

- `land` waits until the change is merged (exit 0) or sent back to open (exit 1,
  with the reason). Exit 3 is a conflict: the workspace was rebased onto the new
  `main`; resolve the listed files and run `land` again (or pass `--auto-rebase`).
- **Production deploys follow each target's `deploy_gate` in `durango.toml`:**
  - `"none"`: landing deploys affected targets in the background.
  - `"green"`: post-merge `verify` advances `last_green`, which then deploys
    automatically.
  - `"manual"`: landing merges and verifies in the background, while production
    waits until the user asks to promote (`durango-code deploys promote`) or
    ship a prod hotfix (`durango-code deploys hotfix`). Never promote, hotfix,
    or trigger manual releases unless the user asks.
  - `durango-code deploys --changes` shows landed changes ahead of live prod;
    `durango-code deploys --watch` follows active deploys in the background.
- **Only land the change(s) for this task**: run `durango-code land` (from the
  workspace) or `durango-code land <id> <id>…`. **Never run `durango-code land
  --all` without explicitly confirming every other open change.** Use
  `land --cancel <id>` to take one off the train. Never deploy any other way.
- Land is refused when an added line contains a secret.
- A stacked workspace lands with `durango-code land <id> <id>…`.
- Reverting a merged change: `durango-code change revert <id>` (or
  `durango-code revert r<seq>`) opens a revert change; land it like any other.

## Clean up

Keep the workspace until its PR or change is merged or abandoned (the user may
ask for more edits). On Durango Source, `land` removes the workspace after the
merge when it holds nothing beyond the change and nothing else runs in it
(`--keep-workspace` keeps it). Periodically sweep finished workspaces with
`durango-code ws prune` (or `durango-code ws prune --check-main` on GitHub
repos; `--dry-run` shows why each stays), or remove one by hand with
`durango-code ws rm <name>`.
