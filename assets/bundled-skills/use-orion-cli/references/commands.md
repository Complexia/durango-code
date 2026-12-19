# Durango Code CLI command reference

Every command below also runs as `orion-cli …`, `orion-cloud …`,
`durango-source …`, or `ds …`; those are aliases of `durango-code`.

## Authentication and discovery

```sh
durango-code login
durango-code whoami --json
durango-code list --json
durango-code status --json
durango-code open
```

`DURANGO_CODE_ORIGIN` selects the Durango web origin (default
`https://durango.sh`). `DURANGO_CODE_TOKEN` overrides saved credentials for
CI and agent runs. `DURANGO_CODE_CONFIG_DIR` selects the local credential
directory (default `~/.config/durango-code`). `DURANGO_CODE_NO_UPDATE_CHECK=1`
skips the daily version check. The legacy `ORION_ORIGIN`, `ORION_TOKEN`,
`ORION_CONFIG_DIR`, and `ORION_NO_UPDATE_CHECK` names still work; the
`DURANGO_CODE_*` name wins when both are set.

## Repositories and collaborators

```sh
durango-code repo list --json
durango-code repo create <name> --default-branch main --json
durango-code repo configure <name-or-id> --visibility private --description <text> --json
durango-code collaborator list --project <name-or-id> --json
durango-code collaborator add <handle> --project <name-or-id> --role write --json
durango-code collaborator role <handle> --project <name-or-id> --role admin --json
durango-code collaborator remove <handle> --project <name-or-id> --yes --json
durango-code repo delete <name-or-id> --yes --json
```

## Source control and GitHub mirroring

```sh
durango-code source status --json
durango-code source use-durango --json
durango-code source mirror status --json
durango-code source mirror authorize
durango-code source mirror disconnect --json
```

`source use-durango` (also accepted as `source use-orion`) imports refs, makes
Durango Code authoritative, preserves GitHub as
the `github` remote, and starts mirroring unless `--no-github-mirror` is set.

## Pull requests

```sh
durango-code pr list --state open --json
durango-code pr view <number> --json
durango-code pr create --title <title> --body <body> --base <branch> --head <branch> --json
durango-code pr checkout <number>
durango-code pr update-branch <number>
durango-code pr push <number> --json
durango-code pr merge <number> --merge --json
durango-code pr close <number> --json
durango-code pr reopen <number> --json
```

`pr update-branch` may intentionally leave a conflicted merge in progress.
Resolve and test the merge. Commit and use `pr push` only when authorized, then recheck mergeability.

## Parallel workspaces, changes, and landing (Durango Source)

```sh
durango-code ws new <name> [--target <target>…] [--from <rev>] [--repo <dir>] [--copy-env | --no-copy-env] --json   # starts from main on Source and copies ignored local env files by default
durango-code ws new <name> --change <changeId> --json   # pick up an open change
durango-code ws list --json
durango-code ws path <name>
durango-code ws deps --target <target>
durango-code ws check [name] [--verify | --full] [--target <target>…]
durango-code ws sync [name]
durango-code ws serve <name>
durango-code ws stop <name>
durango-code ws run <name> -- <command…>
durango-code ws rm <name> [--force] --json
durango-code change create --title <title> --description-file <path|-> [--public-description <text>] [--base <rev>] --json
durango-code change create --title <title> --description <text> --json   # a one-line description instead of a file
durango-code change create --snapshot --json
durango-code change amend [changeId] [--title <title>] [--description-file <path|->] [--public-description <text>] --json   # .publicDescriptionReminder: new edits touch a public prefix, public description left as is
durango-code change show [changeId] --json
durango-code change attach <image…> --json        # screenshots for the description: .attachments[].markdown
durango-code change list --status open|queued|landed|abandoned [--kind change|snapshot] [--limit 50] --json
durango-code change revert <changeId> --json       # opens a revert change
durango-code change log [changeId] --json          # .revisions[]: rev, op, oid, baseOid, actor, checks, title
durango-code change diff [changeId] [--from N] [--to M] --json   # interdiff: .files, .diff, .baseChanged
durango-code change restore [changeId] --rev N --json            # rev N's content again, as a new revision
durango-code log [--branch <b>] [-n 20] --json     # landed commits: .commits[].seq (r<seq>), oid, changeId, title
durango-code show <r123|oid|chg_…> --json          # .commit, .change, .deploys[].live, .files, .diff
durango-code history <path> [--branch <b>] [-n 30] --json       # .entries[], .backfilling
durango-code blame <path> [--rev <branch|oid|r123>] --json      # .ranges[]: start, count, seq, changeId
durango-code revert <r123|oid|chg_…> --json        # change revert, by commit
durango-code commit -m "<subject>" [-m "<body>"] [--amend] --json   # local commit + private draft change (stacks)
durango-code sl [--all] --json                     # .main, .base, .commits[] (bottom up): changeId, kind, status, rev, inSync
durango-code change create --stack [--description-file <path|->] [--title <t>] --json   # .changes[] bottom up
durango-code change approve [changeId] --json      # alias: durango-code approve <changeId>
durango-code change unqueue <changeId> --json      # alias: durango-code land --cancel <changeId>
durango-code change abandon [changeId] --json
durango-code land [changeIds…] [--no-wait] [--title <title>] --json
durango-code land --cancel <changeId> --json
durango-code train status --json
durango-code train --once [--dry-run] --json
durango-code train [--interval 30]
durango-code run [--environment development] [--allow-production] -- <command…>
durango-code secrets check [--environment <slug>] --json
durango-code projection list --json
durango-code projection create <prefix> [--name <repo>] [--description <text>] --json
durango-code projection attach <prefix> --repo <name-or-id> --seed-source <oid> --seed-target <oid> --json
durango-code projection sync [<prefix>|--all] --json
```

See `durango-workspaces` for setup, approval and landing rules. A change
uses the working tree relative to its base commit. Check the change status
after creation because eligible changes can auto-land.

- `deploys --changes` shows what is ahead of production.
- `deploys --watch` follows deployments and reports each target's live commit.
- `deploys retry [target…]` retries failed targets. Omitting targets selects
  all failed deployments, so name the intended ones.

Use `change log`, `change diff` and `change restore` for numbered revisions.
Use `r<seq>`, an object ID or a change ID for landed history. For stacks,
`commit -m` saves a private draft and `change create --stack` opens one change
per commit, bottom up. Check `sl` and specify the intended IDs when landing.

`land` normally waits for the merge. Check the change status on failure.
Exit 3 indicates a conflict. Resolve the listed files and repeat affected
checks. A post-merge deployment failure can leave the change merged.
Check each target's live revision separately. Manual targets require promotion.

## Deployments and configuration

```sh
durango-code deploy --json
durango-code deploy --project <id> --no-push --json
durango-code configure --root <dir> --build-command <cmd> --start-command <cmd> --healthcheck /healthz --json
durango-code activity --json
durango-code logs <deployment-id> --stream build --json
```

The first deploy creates and links a Durango Code repository when needed. Later
deploys reuse the `orion.cloudrepoid` Git config value. `deploy` waits for a
terminal state and returns the app and management URLs. It syncs local dotenv
files into the vault only with `--env-sync` or `--env-file`.

## Environments, previews, and vaults

```sh
durango-code environment list --json
durango-code environment create <name> --slug <slug> --json
durango-code preview configure --enable --pull-request-previews --ttl 72 --json
durango-code env list --environment <slug> --json
durango-code env push <file> --environment <slug> --json
printf '%s' "$VALUE" | durango-code env set NAME --stdin --environment <slug> --json
```

Use `env set --stdin` for individual secrets. Keep secret values out of arguments and output. Do not copy local env files into production. Preview environments should normally be limited to open pull requests.

## Services, domains, and storage

```sh
durango-code service list --json
durango-code service create <name> --root <dir> --inherit DATABASE_URL --json
durango-code service configure <name> --no-deploy-on-push --json
durango-code service deploy <name> --json
durango-code domain list --json
durango-code domain add <hostname> --json
durango-code domain verify <hostname> --json
durango-code domain primary <hostname> --json
durango-code domain add <hostname> --service <name> --json
durango-code bucket list --json
durango-code bucket create <name> --json
durango-code resources list --json
durango-code resources sync <resources.json> --json
```

## Durango Build apps

```sh
durango-code build list --json
durango-code build clone <project> [dir] [--thread <id|branch|title>] --json
durango-code build status [project] --json
durango-code build db query "<sql>" [--write] [--limit <rows>] --json   # "-" reads the SQL from stdin
durango-code build db migrations --json
durango-code build db export [--output <file>] --json
durango-code build db restore <bookmark> --yes --json
durango-code build files ls [prefix] [--recursive] [--limit <n>] [--cursor <c>] --json
durango-code build files get <key> [dest|-] --json
durango-code build files put <key> <file> [--content-type <type>] --json
durango-code build files rm <key> --yes --json
```

`<project>` (or `--project`) is a project id, repository id or name; inside a
clone made by `build clone` it defaults to that app (`orion.cloudrepoid`).
`build clone` signs git in with the CLI's credential helper, checks out the
thread's branch when asked, and links the clone. `build status` returns
`.state` (`live`, `deploying`, `failed`, `behind`, `unpublished`), the live
URL (`.project.app.url`), the newest deploy and its error, recent deploys and
threads. Read-only queries allow SELECT, WITH, VALUES, EXPLAIN and
introspection PRAGMAs; `--write` (owners/admins, token scope `cloud:write`)
records a D1 Time Travel bookmark first and returns `.bookmark` and
`.restoreCommand`. File downloads and uploads use 15-minute storage links.
Reads need write access to the project (token scope `cloud:read`).

## Notes

Use `durango-code notes --help` for hierarchy, imports, archiving and restore options.

```sh
durango-code notes list --query "<query>" --json
durango-code notes get <id-or-url> --json
durango-code notes update <id-or-url> --section "<heading>" --body "<text>" --append --json
```

## Plans

```sh
durango-code plan upload <plan.html> --json
durango-code plan update <id-or-link> <plan.html> --json
```

The plan must be non-empty HTML no larger than 5 MB. The result contains the
opaque plan `id`, unlisted public `url`, and `revision`. Upload only when the user requests a shareable link. Return the exact URL.

`plan update` replaces the HTML behind an existing link and keeps the link.
It accepts the share link or the bare id, requires the account that published
the plan, and returns the incremented `revision` and `updatedAt`. A 403 means a
different account owns the plan; a 404 means no plan exists at that id.
