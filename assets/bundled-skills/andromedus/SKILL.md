---
name: andromedus
description: Build, run and verify local Andromedus apps. Use when the user requests Andromedus or the repository already uses it, including local SQLite, live queries and explicitly requested previews.
---

# Andromedus

## Integrate an existing game

Keep the engine, renderer, save format and build. Check the host's network and
storage rules before adding dependencies. If CLI help lists inspect storage,
run `andromedus inspect storage --json` at the game root. This source scan is
read-only. Trace dynamic keys, wrappers and save conflicts manually. Do not
print player data or migrate settings, credentials or an entire origin.

Use the [game recipes](https://andromedus.dev/games) and, for native clients,
the [project HTTP contract](https://andromedus.dev/openapi.json). Choose a
private live document for editable fields, a revisioned mutation for an
existing slot or private files for large replays. Use trusted server functions
for valuable rewards. Keep high-frequency physics in the simulation.

For an import, confirm the owner and source slot. Keep the original, refuse
an occupied destination and check a read-back before switching. Test offline
retry, two devices, another identity and an existing remote save. Report
what actually ran, including any untested engine or sandbox.

## Start locally

Inspect the repository and its AGENTS.md first. Use a trusted directory. Check
for an existing andromedus.json, package scripts and backend before scaffolding.
Respect the project's package manager, framework, database and identity provider.
Check the installed CLI version. Check the minimum version before using newer commands.

- New full-stack app with Bun and Node 22.13+ available? Run
  `bunx andromedus@latest create taskboard --start --json` in its parent. Pick an
  unused lowercase name. Keep @latest so Bun skips older cached CLIs. The command installs dependencies and runs both
  servers in the foreground. Keep it alive. Read the first JSON line from stdout.
- Existing installed starter? Run `bunx andromedus start --json` inside it.
  Use `--frontend-port 5174 --port 8788` if the default ports are busy.
- Existing frontend? Use `andromedus init --detect --json` (0.12+). Inspect
  `andromedus add realtime --dry-run` or choose database, auth or storage.
  Add only the requested integration. Keep existing data and auth intact.
  For an older public backend demo, use `andromedus init --backend` and
  `andromedus dev`. Run the frontend separately.
- If the project has the MCP server with `--allow-local`, use create_local
  with a name or start_local instead of launching a second process.
  Use inspect_local to verify it and stop_local when done.

No account, login, cloud project or payment details are required locally.
Wait for ready and accountRequired=false. Open the reported frontend URL.
Check the backend /healthz and the database engine. If the runtime falls
back to JSON, use Node 22.13+ or Bun for SQLite. If installation fails, fix
dependencies in the created directory and run start there.

## Change and test

Read the generated AGENTS.md. Edit app.jsx, andromedus/schema.ts and
andromedus/tasks.ts as needed. Keep generated files machine-owned. Use
validated queries for reads and mutations for transactional changes.
Check authorization in backend functions before handling private data.
The current starter is private by default. Review older apps for shared access. Use `andromedus templates --json` to find examples and add
`--template <id>` to create. Use only synthetic data. Test as Alice and Bob
with ?as=alice and ?as=bob, then try ?as=guest. For team apps, Alice and Alex
share an organization. Anyone with local access can switch identities.
Keep the dev server on loopback. Test direct-ID edits across users.

On 0.12+, use `andromedus inspect --json` and `andromedus explain tasks:list`
to understand a backend. Run `andromedus verify --json`, checking findings,
skips and exit status. Run `andromedus test` for failure output. Review
`andromedus doctor --local` before using --fix to regenerate types. Use Studio
only locally and keep its URL private. Run `andromedus handoff` for owner steps.

Run `bunx andromedus codegen --check` and `bun run build` in the starter.
Add a task in one tab, check it off in another and reload to verify persistence.
Report the working URL, checks and restart command. Ctrl+C stops both servers.

## Sharing a playtest

When asked for a preview link, use `andromedus preview --branch playtest --out dist --json`
for a standalone public game export with synthetic data. Use the same checkout
and branch for updates. Return the verified URL and expiry. A request for a
public preview is sufficient authorization. Proceed without asking again.
No prior login, private project or production grant is required. A saved
Andromedus login or signed-in Durango Code CLI provides the account allowance
automatically. At the anonymous network limit, run `andromedus login` once
and retry. At the account limit, update an existing preview. After a confirmed
dashboard kill or expiry, run the same preview command to create a fresh link.
Never switch to `--private` to resolve a quota error. It protects backend data
and requires a project grant. The frontend is still publicly downloadable.

## Publishing is separate

Only publish on explicit request. Use `andromedus production-check` (0.12+)
and review actual sign-in, permissions and recovery before launch.

For managed hosting with 0.13+, run `andromedus launch --plan --json` inside
the installed app. Review access, providers and intended audience. For a
temporary deployment with a private backend use `andromedus preview --private`. For a new
production project use `andromedus launch`. Ask the owner to review the page
on andromedus.dev and enter the CLI code personally. With --device the browser
stays closed. The URL and code appear on stderr even with --json. Use
`andromedus link <project-slug>` for an existing project. Check the linked
project before an approved `andromedus deploy`. Local data stays local.

When asked to delete a private preview and its data, check the URL with
`andromedus inspect --private` and run `andromedus preview delete --private --json`
from the linked checkout. For older versions or grants, use **Kill preview**
at https://andromedus.dev/console/previews. Verify the URL no longer serves
the app. Logging out or publishing a blank page leaves the address live.

Check `andromedus verify --production --json` or `verify --private`. Report
failed checks and outstanding pending steps. Verify actual sign-in, permissions
between two accounts and realtime updates separately. Inspect `andromedus releases`
before retrying an interrupted release. Ask the owner to manage grants directly
and never request a server key or CI token. See the
[launch guide](https://andromedus.dev/docs/launch) for browser approval,
optional production MCP tools, data import and rollback.

With CLI 0.14+, use `andromedus diagnostics --production --json` in a linked
checkout for recent execution summaries and projected usage. In MCP use
`--allow-diagnostics` for read-only production diagnostics. For a supported
private tasks starter, `andromedus verify --production --deep` asks the
owner to approve a one-hour hosted test replica. This deploys code, uses
capacity and requires consent. Report the replica’s checks separately
from actual email delivery, OAuth and custom data permissions. See
[production operations](https://andromedus.dev/docs/operations).

A guest preview cannot open a private board. For an intentionally shared demo,
create a separate project with --auth guest. Its `bun run preview` uploads a
publicly editable demo that expires after 72 hours if unclaimed. Use synthetic data. The owner
signs in to claim a hosted project. Never show tokens, server keys, claim links,
.env.local, .andromedus or raw diagnostic output in shared messages.

Read [agent setup](https://andromedus.dev/docs/agents) or the
[SDK reference](https://andromedus.dev/llms-full.txt) for details.
