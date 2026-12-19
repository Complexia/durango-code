---
name: use-orion-cli
description: Use durango-code for Durango Source, Cloud, Build apps, pull requests, deployments, Notes and explicitly requested shareable plans.
---

# Durango Code CLI

Run `durango-code` from the relevant project. The desktop app bundles it. Use `<command> --help` for installed options and [the command reference](references/commands.md) for syntax. Prefer `--json` where available. Check the exit status and the returned state.

- Inspect the current account, repository, environment and target before making changes. Authenticate via `durango-code login` or an existing `DURANGO_CODE_TOKEN`. Keep credentials out of arguments, logs and remote URLs.
- For workspace setup, checks, changes and landing, follow `durango-workspaces` and the project's instructions. For pull requests, inspect the current head and checks before an authorized push or merge.
- For Build apps, use `build list`, `build clone` and `build status`. Landing publishes the app. Database and file commands operate on live data.
- For a requested Cloud deployment outside Durango Source, verify the intended commit at `HEAD`. Use `durango-code deploy --no-env-sync --json`, check the final status and smoke-test the returned URL. Keep local environment files out of production.
- For Notes, use `durango-code notes --help`. Locate the exact page before updating it. Use `--section` for targeted edits.
- Upload a plan only when the user requests a shareable link. Anyone with the link can read it. Exclude private data and credentials. Use `plan upload <file.html> --json` for a new plan or `plan update <id-or-link> <file.html> --json` to preserve a link. Return the verified URL.
