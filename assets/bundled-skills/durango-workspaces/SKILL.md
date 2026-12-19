---
name: durango-workspaces
description: Use isolated workspaces, run ws check, and finish changes in repositories with durango.toml on Durango Source, GitHub or plain Git.
---

# Durango workspaces

Read the project's instructions and check the current path, branch and working tree. Questions and read-only investigations can stay in the shared checkout. For edits, installs, servers and tests that write files, use a task workspace. Preserve unrelated work.

## Start or resume

Reuse the workspace named in the prompt or the current one under `~/.durango/ws/`. If the shell returns to the base checkout, use `cd "$(durango-code ws path <name>)"` with the original name.

For a new task, choose one command. Use the repository's Source configuration and remotes to distinguish Durango Source from plain Git.

- Durango Source starts from the server's main branch with `durango-code ws new <name>`.
- Resume an open change with `durango-code ws new <name> --change <id>`.
- For a local Git branch use `durango-code ws new <name> --branch`.

Enter the workspace before working. In a monorepo, repeat `--target <target>` for the areas needed. Add dependencies later with `durango-code ws deps --target <target>`. Local env files copy by default unless you pass `--no-copy-env`. Keep credentials out of changes and logs. Use `durango-code run -- <command>` for development vault values.

## Verify

- Run targeted checks inside the workspace. `durango-code ws check` runs affected fast checks locally. Use `--verify` or `--full` when appropriate.
- For a configured dev server run `durango-code ws serve <name>` in the background. Use the assigned ports in `.durango/ws.env` and stop your server with `durango-code ws stop <name>` when done.
- Use `durango-code ws sync` to update a long-running workspace when needed. Resolve conflicts and repeat affected checks after a rebase.

## Plain Git / GitHub

Follow the project's contribution workflow and the user's requested scope. A local task can end with verified edits. Commit, push or open a pull request only when authorized. Check the branch and remote before publishing.

## Durango Source

For a completed implementation, run `durango-code change create --title "<title>" --description-file <path>` from the workspace. It uses the working tree and runs fast checks. For an existing change use `durango-code change amend`.

- Explain the change, verification and risks. Include `--public-description` for public projections and keep private details out of published content. Attach UI screenshots with `durango-code change attach`.
- Respect `[approval].auto_land`. Eligible changes merge automatically. Use `--no-auto-land` only for an explicit hold or a pre-merge review. Resolve review findings before landing.
- Sensitive changes need a passed non-author review or owner approval. Same-account agents cannot record a Source review. Follow any explicit standing approval only within its stated scope. One-way doors require explicit approval for that revision.
- For authorized manual landing, use `durango-code land <id>` for the intended change. Never use `land --all` without explicit confirmation of every change. On exit 3, resolve conflicts, recheck and renew any required review.
- Report the exact change URL and verified status. If the change remains open, explain why.

## Deployment and cleanup

Check each target's `deploy_gate`. Automatic deployment may start after landing (`none`) or verification (`green`). Manual targets wait for promotion. Landing a Durango Build app publishes it. Check `durango-code deploys --changes` for pending changes. Promote, hotfix or trigger a manual release only when requested. Verify live status separately from the merge.

Keep workspaces with open or unfinished work. Landing can remove a clean workspace automatically. If needed, remove only the completed workspace with `durango-code ws rm <name>` after its change is merged or abandoned.
