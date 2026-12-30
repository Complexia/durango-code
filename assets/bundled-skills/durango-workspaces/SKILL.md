---
name: durango-workspaces
description: Use isolated workspaces, check edits once, and finish changes in repositories with durango.toml on Durango Source, GitHub or plain Git.
---

# Durango workspaces

Read the project's instructions and check the current path, branch and working tree. Questions and read-only investigations can stay in the shared checkout. For edits, installs, servers and tests that write files, use a task workspace. Preserve unrelated work.

## Start or resume

Reuse the workspace named in the prompt or the current one under `~/.durango/ws/`. If the shell returns to the base checkout, use `cd "$(durango-code ws path <name>)"` with the original name.

For a new task, choose one command. Use the repository's Source configuration and remotes to distinguish Durango Source from plain Git.

- Durango Source starts from the repository’s default branch with `durango-code ws new <name>`.
- To target another Source branch, check that `durango-code branch capabilities --json` reports `targetBranch: true`. Use `durango-code branch list` and `durango-code ws new <name> --target-branch <branch>`. Use the short branch name. Stop if the CLI lacks support or the branch disappeared.
- Resume an open change with `durango-code ws new <name> --change <id>`.
- For a local Git branch use `durango-code ws new <name> --branch`.

Enter the workspace before working. In a monorepo, repeat `--target <target>` for the areas needed. Add dependencies later with `durango-code ws deps --target <target>`. Local env files copy by default unless you pass `--no-copy-env`. Keep credentials out of changes and logs. Use `durango-code run -- <command>` for development vault values.

## Verify

- While editing, run only the tests that cover your edits.
- On Durango Source, `change create`, `change amend` and `land` run the affected fast checks. Don't run `durango-code ws check` or repeat the same typecheck and tests right before them.
- Use `durango-code ws check` for those checks without submitting, such as before a plain Git commit. Add `--verify` or `--full` when appropriate. A passing `ws check` counts for the next `change create` while the edits stay the same.
- For a configured dev server run `durango-code ws serve <name>` in the background. Use the assigned ports in `.durango/ws.env` and stop your server with `durango-code ws stop <name>` when done.
- Use `durango-code ws sync` to rebase a workspace onto its recorded Source branch. Resolve conflicts and repeat affected checks after a rebase.

## Plain Git / GitHub

Follow the project's contribution workflow and the user's requested scope. A local task can end with verified edits. Commit, push or open a pull request only when authorized. Check the branch and remote before publishing.

## Durango Source

For a completed implementation, run `durango-code change create --title "<title>" --description-file <path> --json` from the workspace. It uses the working tree and runs fast checks. A workspace keeps its Source target through creation and landing. For an unbound checkout, `change create --target-branch <branch>` requires a compatible base. For an existing ordinary change use `durango-code change amend --json`.

- Wait for the command to exit. Check the exit code and `ok`, then read `changeId` and `status` from JSON stdout (older CLIs may nest them under `change`). Only `landed` confirms a merge. Keep stderr separate. Never extract IDs from logs or overlap warnings, or pipe the command through `tail`, which can hide a failure.
- Explain the change, verification and risks. Include `--public-description` (or `--public-from-title` when the title is public-safe) for public projections and keep private details out of published content. Attach UI screenshots with `durango-code change attach`.
- Respect `[approval].auto_land`. Eligible changes merge automatically. Use `--no-auto-land` only for an explicit hold or while a required review is pending.
- Start a review only when the user asks or the project's instructions require one for this change. Skip it if the user says so. Resolve findings before landing.
- Sensitive changes need a passing `review` check (`durango-code change review <id> --oid <commitOid> --status passed|failed --summary "<findings>"`) or owner approval on that exact revision. One-way doors always require explicit owner approval for that revision.
- For authorized manual landing, use `durango-code land <id> --json`, or `durango-code land <id> --exact --oid <commitOid> --json` to land an exact reviewed/approved revision via bound queueing without amending or locally rebasing (sensitive changes require a passing `change review --oid` or prior `change approve --oid`). If another thread opened the change, check the displayed title, ID and revision against the task before adding the suggested `--ack`. This acknowledges the selection only. Never use `land --all` without explicit confirmation of every change. On exit 3, resolve conflicts and recheck. Repeat a review only if one was required.
- Report the exact change URL and verified status. If the change remains open, explain why.

## Integrating branches

- `durango-code branch compare <source> --into <target>` shows the two tips and how far each branch is ahead.
- To propose a reviewable merge use `durango-code branch merge <source> --into <target>`. To bring updates into a branch use `durango-code branch sync <target> --from <source>`. Confirm direction and include a public description when needed.
- Both commands open a change and leave it open. Review the proposed code before executing it. In a trusted checkout, `durango-code branch check <change-id>` runs fast checks against the exact proposal. Integration commits are fixed. If the target moved or the content needs edits, compare again and open a new proposal. Land only the authorized change after required checks and approvals pass.

## Deployment and cleanup

Landing on a secondary Source branch does not publish or deploy. Only the default branch follows the repository’s deployment settings. Check each target's `deploy_gate`. Automatic deployment may start after landing (`none`) or verification (`green`). Manual targets wait for promotion. Landing a Durango Build app publishes it. `durango-code change show <id>` says whether a merged change is already live, even when another session released it. Check `durango-code deploys --changes` for pending changes. Promote, hotfix or trigger a manual release only when requested. Verify live status separately from the merge.

Keep workspaces with open or unfinished work. Landing can remove a clean workspace automatically. If needed, remove only the completed workspace with `durango-code ws rm <name>` after its change is merged or abandoned.
