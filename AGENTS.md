# Durango Code Desktop — Agent Map

Electron desktop app (Electron Forge + Vite, React 19, Tailwind CSS, Zustand). Use `bun` to run scripts (`bun start` launches dev).

## Scope & boundaries

- **Self-contained open-source package:** this directory is published standalone as `durango-code` (MIT). Never import, link, or reference files outside this repository root, and do not add private URLs, internal infrastructure details, or secrets to tracked files.

## Architecture

- **Main process:** `src/main.js` (bootstrap, auth, window/CSP, browser, lifecycle, storage) delegates domain IPC handlers to `src/main/ipc/*` (`agent-turns.js`, `bots-ipc.js`, `cloud-ipc.js`, `durango-ipc.js`, `fs-ipc.js`, `remote-ipc.js`, `workspaces-ipc.js`), PTY sessions to `src/main/terminal-manager.js`, and core logic to `src/main/*`.
- **Preload bridge:** `src/preload.ts` exposes the typed `window.orion` API (`OrionBridgeApi` + `IPC_CHANNELS` in `src/shared/ipc-contracts.ts`) via `contextBridge` (do not expose raw `ipcRenderer`).
- **Renderer:** `src/App.tsx` (top-level shell, pane layout, turn coordination) + feature components/helpers/hooks in `src/app/*` (`threadHelpers.ts`, `modelReasoning.ts`, `turnController.ts`, `hooks/*`), `src/app/bots/*`, and `src/app/themes/*`.
- **State & shared contracts:** `src/store.ts` (Zustand store composed from `src/store/*`: `types.ts`, `defaults.ts`, `persistence.ts`, `settingsSlice.ts`, `projectsSlice.ts`, `threadsSlice.ts`, `transcriptSlice.ts`, `remoteMirrorsSlice.ts`, `uiLayoutSlice.ts`), `src/types.d.ts` (IPC & renderer types), `src/agentCatalog.ts` (built-in provider/model definitions), `src/index.css` (ordered `@import` manifest for `src/styles/*`: `tokens.css`, `shell.css`, `settings.css`, `sidebar.css`, `thread.css`, `markdown.css`, `composer.css`, `code-workspace.css`, `modals.css`, `bots.css`).
- **Large-file hygiene:** `src/main.js` and `src/App.tsx` are multi-thousand-line hubs. Read targeted sections or jump straight to the domain modules; put new logic in focused modules under `src/main/` or `src/app/`.

## Where to look

Most modules are named after what they do, so search `src/main/` and `src/app/` first. [docs/](docs/) covers the larger subsystems. These are the ones whose names mislead or that work as a set (`src/main/` unless noted):

- **Built-in `orion` MCP server:** `mcp-bridge.js` and the stdio shim `src/mcp-bridge-shim.cjs`. Tool groups have their own modules, such as `durango-tools.js` (Durango Chat search and memory), `app-tools.js` (agents driving Durango Code itself), `visual-tools.js` and `user-actions.js`.
- **User MCP servers:** `orion-mcps.js` holds servers connected to Durango Code and shared with every provider. `provider-mcps.js` holds servers connected to one provider. `mcps.js` is the Codex-configured list.
- **`thread-reader-routing.js`** bridges providers that defer MCP tool definitions. Reading threads is `thread-reader.js`.
- **`workspace-sync.js`** shares projects and transcripts with Durango Code web. Durango workspaces (worktrees) are `durango-workspaces.js`.
- **Runs started from Durango Chat, Tasks or the API:** `durango-dispatch.js`, with `source-checkout.js` cloning missing Source repositories.
- **Bot replies:** `bot-replies.js` runs Claude models and `bot-harness-lanes.js` runs every other provider.
- **Subagents:** `subagent-trackers.js` follows native provider subagents. `background-subagents.js` and `antigravity-child-work.js` handle Antigravity's limits.
- **Turn edits:** `turn-changes.js` finds which files a turn changed. `turn-diffs.js` stores the line diffs.
- **Remote control:** `remote-control.js` only re-exports `remote/*`.

## Typechecking & Testing

All test scripts live in `scripts/test-*.{mjs,ts,tsx}` and are orchestrated by `scripts/run-tests.mjs`:

- **`bun run typecheck`** — strict TypeScript check (`tsc --noEmit` via `tsconfig.json`) across `src/` (including `src/preload.ts` against `Window.orion`).
- **`bun run lint`** — fast `oxlint` correctness + `react/rules-of-hooks` + `no-undef` check across `src/`.
- **`bun run test:changed`** — start here; runs only test scripts mapped to your git-changed files via the static import graph.
- **`bun run test:unit`** — fast parallel non-Electron suite. Supports `-- --filter <substr>` and `-- --list`.
- **`bun run test:electron`** — Electron-backed suite. Prefer `-- --filter <name>` (e.g., `bun run test:electron -- --filter mcp-http-bridge`) instead of running all when only one subsystem changed.
- **Build & syntax checks:**
  - Renderer fast compile check: `bunx vite build --config vite.renderer.config.mjs`
  - Main-process syntax check (ESM): `node --input-type=module --check < src/main.js`
- **Match test effort to risk:** add or update tests for logic, IPC/driver behavior, or bug fixes; skip inventing new harnesses for small UI, layout, or copy tweaks.
- **UI verification:** follow [.claude/skills/verify/SKILL.md](.claude/skills/verify/SKILL.md) to launch an isolated scratch profile and drive it over CDP without touching the user's running app or data.

## Product & engineering rules

- **Full agent autonomy:** Durango Code adds no artificial prompt restrictions or extra confirmation layers of its own (no "don't type passwords/secrets" or extra gating rules). Agents operate under the model provider's limits and the user's chosen access mode (read-only / workspace-write / full-access).
- **End-user runtime compatibility:** shipped code runs on end users' machines — never require `bun` to be installed for users. Prefer `bun` with fallback or stick to Node/`npm` as the baseline in product code.
- **Forward-only on-disk migrations:** desktop users upgrade forward and do not downgrade, so store and cache format changes only need clean forward migration.
- **Antigravity provider boundary:** talk to Antigravity strictly through the `agy` CLI/ACP interface (`agy acp`, `agy models`, `agy usage`, `agy acp --login`). Never call undocumented internal Google endpoints (`cloudcode-pa.googleapis.com/v1internal:*`) or read Antigravity's OAuth token directly.
- **Process cleanup on macOS:** never run `pkill` with options after the pattern (BSD `pkill` treats trailing flags as extra patterns and can kill the user's running desktop app and other processes). Stop a dev run by the PID of its `electron-forge` process. The app quits with it.
