# Durango Code Desktop — Agent Map

Electron desktop app (Electron Forge + Vite, React 19, Tailwind CSS, Zustand). Use `bun` to run scripts (`bun start` launches dev).

## Scope & boundaries

- **Self-contained open-source package:** this directory is published standalone as `durango-code` (MIT). Never import, link, or reference files outside this repository root, and do not add private URLs, internal infrastructure details, or secrets to tracked files.

## Architecture

- **Main process:** `src/main.js` (bootstrap, auth, window/CSP, browser, lifecycle, storage) delegates domain IPC handlers to `src/main/ipc/*` (`agent-turns.js`, `bots-ipc.js`, `cloud-ipc.js`, `durango-ipc.js`, `fs-ipc.js`, `remote-ipc.js`, `workspaces-ipc.js`), PTY sessions to `src/main/terminal-manager.js`, and core logic to `src/main/*`.
- **Preload bridge:** `src/preload.ts` exposes the typed `window.orion` API (`OrionBridgeApi` + `IPC_CHANNELS` in `src/shared/ipc-contracts.ts`) via `contextBridge` (do not expose raw `ipcRenderer`).
- **Renderer:** `src/App.tsx` (top-level shell, pane layout, turn coordination) + feature components/helpers/hooks in `src/app/*` (`threadHelpers.ts`, `modelReasoning.ts`, `turnController.ts`, `hooks/*`), `src/app/bots/*`, and `src/app/themes/*`.
- **State & shared contracts:** `src/store.ts` (Zustand store composed from `src/store/*`: `types.ts`, `defaults.ts`, `persistence.ts`, `settingsSlice.ts`, `projectsSlice.ts`, `threadsSlice.ts`, `transcriptSlice.ts`, `remoteMirrorsSlice.ts`, `uiLayoutSlice.ts`), `src/types.d.ts` (IPC & renderer types), `src/agentCatalog.ts` (built-in provider/model definitions), `src/index.css` (ordered `@import` manifest for `src/styles/*`: `tokens.css`, `shell.css`, `settings.css`, `sidebar.css`, `thread.css`, `markdown.css`, `composer.css`, `code-workspace.css`, `modals.css`, `bots.css`).
- **Large-file hygiene:** `src/main.js` and `src/App.tsx` are multi-thousand-line hubs. Read targeted sections or jump straight to the domain modules below; put new logic in focused modules under `src/main/` or `src/app/`.

## Domain Lookup

| Domain | Main process (`src/main/*` unless noted) | Renderer & shared (`src/app/*` unless noted) |
|---|---|---|
| **Providers & drivers** | `claude-driver.js`, `claude-runtime.js`, `codex-driver.js`, `codex-app-server-manager.js`, `codex-config.js`, `antigravity-driver.js`, `antigravity-*.js`, `grok-driver.js`, `kimi-driver.js`, `fx-driver.js`, `command-for-model.js`, `models.js`, `provider-updates.js`, `stream-adapters.js` | `src/agentCatalog.ts`, `ModelPickerPopover.tsx`, `modelPrefs.ts`, `AntigravityProviderPanel.tsx`, `FxConnectionsPanel.tsx` |
| **MCP bridge & Orion tools** | `mcp-bridge.js`, `src/mcp-bridge-shim.cjs`, `mcps.js`, `orion-mcps.js`, `provider-mcps.js`, `mcp-apps.js`, `durango-tools.js`, `app-tools.js`, `visual-tools.js`, `user-actions.js`, `secret-requests.js`, `project-notes-tool.js` | `McpsSettings.tsx`, `orionMcps.ts`, `McpAppVisual.tsx`, `HtmlVisual.tsx`, `UserActions.tsx` |
| **Threads, transcripts & storage** | `thread-storage.js`, `thread-reader.js`, `thread-reader-routing.js`, `thread-links.js`, `paths.js`, `session-fork.js`, `session-import.js`, `run-registry.js`, `events.js`, `turn-changes.js`, `turn-diffs.js` | `src/store.ts`, `src/thread-shell.js`, `src/thread-branching.ts`, `ThreadPane.tsx`, `SidebarV2.tsx`, `chat.tsx`, `Composer.tsx`, `ChangedFiles.tsx`, `FilePatch.tsx`, `threadLists.ts`, `threadSearch.tsx` |
| **Subagents & instructions** | `subagent-trackers.js`, `background-subagents.js`, `antigravity-child-work.js`, `skills.js` | `activity.tsx`, `InstructionsSetting.tsx`, `SkillsSettings.tsx`, `slashCommands.ts` |
| **Bots & command center** | `bot-replies.js`, `local-bots.js`, `bot-harness-lanes.js`, `bot-harness-models.js`, `bot-models.js`, `bot-sessions.js`, `bot-thread-tools.js`, `bot-thread-requests.js`, `bot-attachments.js`, `bot-memory.js`, `durango-dispatch.js` | `BotsWorkspace.tsx`, `bots/*` (`botCaches.ts`, `BotFormModal.tsx`, `BotProjectPage.tsx`, `BotSidebarItems.tsx`, `BotPane.tsx`, `BotLibraryPanel.tsx`), `bots.ts`, `BotReplyCards.tsx`, `BotNeedsYou.tsx`, `botThreadWindow.ts`, `botThreadRequests.ts`, `DurangoBotsSetting.tsx`, `DurangoDispatchSettings.tsx` |
| **Remote control & machines** | `remote-control.js` (barrel → `remote/*`: `state.js`, `host-server.js`, `host-uploads.js`, `controller-client.js`, `controller-uploads.js`, `index.js`), `remote-transport.js`, `remote-crypto.js`, `remote-api.js`, `remote-exec.js`, `machine-tools.js`, `workspace-sync.js` | `useRemoteThreadSync.ts`, `remoteThreads.ts`, `remote-control-policy.ts`, `RemoteControlSettings.tsx`, `MachinePicker.tsx`, `pendingRemoteSteers.ts` |
| **IPC registrars & PTY** | `ipc/*` (`agent-turns.js`, `bots-ipc.js`, `cloud-ipc.js`, `durango-ipc.js`, `fs-ipc.js`, `remote-ipc.js`, `workspaces-ipc.js`), `terminal-manager.js` | `src/preload.ts`, `src/types.d.ts` |
| **Shared main utilities** | `lib/*` (`strings.js`, `fs-json.js`, `async.js`, `tool-result.js`), `atomic-write.js` | — |
| **Workspaces & source control** | `durango-workspaces.js`, `source-control.js`, `source-checkout.js`, `git-utils.js`, `git-credential-helper.js`, `repository-credentials.js`, `bundled-cli.js`, `durango-deploy-watcher.js`, `src/cloud-sync.js` | `DurangoWorkspaceControl.tsx`, `WorkspacesSettings.tsx`, `durangoWorkspaceCommand.ts`, `CodeWorkspace.tsx`, `DeploymentsSettings.tsx` |
| **Themes** | `ui-themes-store.js`, `theme-tools.js`, `theme-community.js`, `theme-t3.js`, `src/ui-themes.js`, `src/ui-themes-builtin.js`, `src/t3-themes.js` | `themes/*` (`ThemeLayer.tsx`, `ThemeControls.tsx`, `CommunityThemes.tsx`, `CustomizationsSettings.tsx`, `themeState.ts`) |
| **Browser & devices** | `browser/*` (`manager.js`, `actions.js`, `cdp.js`, `snapshot.js`, `security.js`, `policy.js`), `browser-tools.js`, `devices/*` (`device-ipc.js`, `device-toolchain.js`, `agent-device-launcher.js`), `device-tools.js` | `BrowserPanel.tsx`, `BrowserSettings.tsx`, `useBrowserTabs.ts`, `DeviceCard.tsx`, `DevicesSettings.tsx` |
| **Updater, releases & usage** | `app-updater.js`, `whats-new.js`, `app-identity.js`, `linux-relaunch.js`, `usage-stats.js`, `usage-pricing.js`, `usage-limits.js`, `provider-usage-limits.js`, `scripts/deploy.mjs` | `AppUpdateUi.tsx`, `UsageSettings.tsx`, `SettingsPage.tsx` |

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
- **Process cleanup on macOS:** never run `pkill` with options after the pattern (BSD `pkill` treats trailing flags as extra patterns and can kill the user's running desktop app and other processes). Stop dev Electron processes by explicit PID.
