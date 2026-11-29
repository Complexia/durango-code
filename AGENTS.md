# Durango Code Desktop — Agent Map

Electron desktop app (Electron Forge + Vite, React 19, Tailwind CSS, Zustand). Use `bun` to run scripts (`bun start` launches dev).

## Architecture

- **Main process:** `src/main.js` (app lifecycle, IPC handlers, agent run orchestration) delegates to domain modules in `src/main/*`.
- **Preload bridge:** `src/preload.js` exposes the typed `window.orion` API via `contextBridge` (do not expose raw `ipcRenderer`).
- **Renderer:** `src/App.tsx` (top-level shell, pane layout, turn coordination) + feature components/hooks in `src/app/*` and `src/app/themes/*`.
- **State & shared contracts:** `src/store.ts` (Zustand store for settings, projects, threads, transcripts), `src/types.d.ts` (IPC & renderer types), `src/agentCatalog.ts` (built-in provider/model definitions), `src/index.css` (global styles).
- **Large-file hygiene:** `src/main.js`, `src/App.tsx`, `src/store.ts`, and `src/app/BotsWorkspace.tsx` are multi-thousand-line hubs. Read targeted sections or jump straight to the domain modules below; put new logic in focused modules under `src/main/` or `src/app/`.

## Domain Lookup

| Domain | Main process (`src/main/*` unless noted) | Renderer & shared (`src/app/*` unless noted) |
|---|---|---|
| **Providers & drivers** | `claude-driver.js`, `codex-driver.js`, `codex-app-server-manager.js`, `codex-config.js`, `antigravity-driver.js`, `antigravity-*.js`, `grok-driver.js`, `kimi-driver.js`, `fx-driver.js`, `command-for-model.js`, `models.js`, `provider-updates.js`, `stream-adapters.js` | `src/agentCatalog.ts`, `ModelPickerPopover.tsx`, `modelPrefs.ts`, `AntigravityProviderPanel.tsx`, `FxConnectionsPanel.tsx` |
| **MCP bridge & Orion tools** | `mcp-bridge.js`, `src/mcp-bridge-shim.cjs`, `mcps.js`, `orion-mcps.js`, `provider-mcps.js`, `mcp-apps.js`, `durango-tools.js`, `app-tools.js`, `visual-tools.js`, `user-actions.js`, `secret-requests.js`, `project-notes-tool.js` | `McpsSettings.tsx`, `orionMcps.ts`, `McpAppVisual.tsx`, `HtmlVisual.tsx`, `UserActions.tsx` |
| **Threads, transcripts & storage** | `thread-storage.js`, `thread-reader.js`, `thread-reader-routing.js`, `thread-links.js`, `paths.js`, `session-fork.js`, `session-import.js`, `run-registry.js`, `events.js` | `src/store.ts`, `src/thread-shell.js`, `src/thread-branching.ts`, `ThreadPane.tsx`, `SidebarV2.tsx`, `chat.tsx`, `Composer.tsx`, `threadLists.ts`, `threadSearch.tsx` |
| **Subagents & orchestration** | `subagent-trackers.js`, `background-subagents.js`, `antigravity-child-work.js`, `orchestration-files.js`, `skills.js` | `activity.tsx`, `RoleModelPicker.tsx`, `SkillsSettings.tsx`, `slashCommands.ts` |
| **Bots & command center** | `bot-replies.js`, `local-bots.js`, `bot-harness-lanes.js`, `bot-harness-models.js`, `bot-models.js`, `bot-sessions.js`, `bot-thread-tools.js`, `bot-thread-requests.js`, `bot-attachments.js`, `bot-memory.js`, `durango-dispatch.js` | `BotsWorkspace.tsx`, `bots.ts`, `BotReplyCards.tsx`, `BotNeedsYou.tsx`, `botThreadWindow.ts`, `botThreadRequests.ts`, `DurangoBotsSetting.tsx`, `DurangoDispatchSettings.tsx` |
| **Remote control & machines** | `remote-control.js`, `remote-transport.js`, `remote-crypto.js`, `remote-api.js`, `remote-exec.js`, `machine-tools.js`, `workspace-sync.js` | `useRemoteThreadSync.ts`, `remoteThreads.ts`, `remote-control-policy.ts`, `RemoteControlSettings.tsx`, `MachinePicker.tsx`, `pendingRemoteSteers.ts` |
| **Workspaces & source control** | `durango-workspaces.js`, `source-control.js`, `source-checkout.js`, `git-utils.js`, `git-credential-helper.js`, `repository-credentials.js`, `bundled-cli.js`, `durango-deploy-watcher.js`, `src/cloud-sync.js` | `DurangoWorkspaceControl.tsx`, `WorkspacesSettings.tsx`, `durangoWorkspaceCommand.ts`, `CodeWorkspace.tsx`, `DeploymentsSettings.tsx` |
| **Themes** | `ui-themes-store.js`, `theme-tools.js`, `theme-community.js`, `theme-t3.js`, `src/ui-themes.js`, `src/ui-themes-builtin.js`, `src/t3-themes.js` | `themes/*` (`ThemeLayer.tsx`, `ThemeControls.tsx`, `CommunityThemes.tsx`, `CustomizationsSettings.tsx`, `themeState.ts`) |
| **Browser & devices** | `browser/*` (`manager.js`, `actions.js`, `cdp.js`, `snapshot.js`, `security.js`, `policy.js`), `browser-tools.js`, `devices/*` (`device-ipc.js`, `device-toolchain.js`, `agent-device-launcher.js`), `device-tools.js` | `BrowserPanel.tsx`, `BrowserSettings.tsx`, `useBrowserTabs.ts`, `DeviceCard.tsx`, `DevicesSettings.tsx` |
| **Updater, releases & usage** | `app-updater.js`, `whats-new.js`, `app-identity.js`, `linux-relaunch.js`, `usage-stats.js`, `usage-pricing.js`, `usage-limits.js`, `provider-usage-limits.js`, `scripts/deploy.mjs` | `AppUpdateUi.tsx`, `UsageSettings.tsx`, `SettingsPage.tsx` |

## Testing & Conventions

All test scripts live in `scripts/test-*.{mjs,ts,tsx}` and are orchestrated by `scripts/run-tests.mjs`:

- **`bun run test:changed`** — start here; runs only test scripts mapped to your git-changed files.
- **`bun run test:unit`** — fast parallel non-Electron suite (88 scripts). Supports `-- --filter <substr>` and `-- --list`.
- **`bun run test:electron`** — Electron-backed suite (26 scripts). Prefer `-- --filter <name>` (e.g., `bun run test:electron -- --filter mcp-http-bridge`) instead of running all 26 when only one subsystem changed.
- **Match test effort to risk:** add or update tests for logic, IPC/driver behavior, or bug fixes; skip inventing new harnesses for small UI, layout, or copy tweaks.
- **Self-contained package:** this directory is published standalone as `durango-code` (MIT). Never import from or reference paths outside this repository root.
