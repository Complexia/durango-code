# Native Computer Use (Desktop Control)

Durango Code includes a built-in, Durango-owned Computer Use runtime for inspecting and controlling
native desktop applications (macOS first, structured around a platform-agnostic helper driver so
Windows and Linux backends can plug in cleanly).

Off by default. Configure it in **Settings → Computer Use → Desktop Control**.

## Architecture

```
MCP tools (src/main/computer-tools.js)
  ├── computer_repl       Persistent, sandboxed per-thread JS REPL (`computer.*` SDK)
  ├── computer_state      Read-only display & window inventory
  ├── computer_snapshot   Read-only window/display screenshot + interactive AX outline ([ref=eN])
  └── computer_action     Atomic fallback for single click/type/press/scroll/drag/app/clipboard calls
         │
         ▼
Core runtime (src/main/computer/*)
  ├── repl.js             Hardened `node:vm` per-thread session + async `computer.*` SDK
  ├── ax-tree.js          AX outline formatter, monotonic `[ref=eN]` store, stale-ref checks, `findNodes`
  ├── coords.js           Retina / maxEdge / multi-monitor negative-origin / cropped-region geometry
  ├── policy.js           Access-mode gating, Allowed Apps scoping, takeover state machine
  ├── hud.js              Always-on-top, non-activating floating pill HUD (`BrowserWindow`)
  └── helper-client.js    JSON / `--stdin-json` / JSONL adapter over `durango-snapshot` v2
```

Renderer settings live in `src/app/DesktopControlSettings.tsx`.

## Native Helper Protocol (`durango-snapshot` v2)

All OS inspection and input flows through the bundled `durango-snapshot` binary using a compact
JSON stdout / `--stdin-json` stdin protocol:

- `version` — capability negotiation (`snapshot`, `cua`, `ax-actions`, `screencapture`, `takeover-watch`).
- `displays` / `windows [--limit N] [--app <nameOrBundleId>]` — display geometry and window list.
- `capture --stdin-json` — captures a window, display, or region with Retina-accurate `logicalBounds`,
  `imageWidth`, `imageHeight`, and `scale`.
- `ax --pid <pid> […]` — reads the accessibility tree with stable index `path` arrays, frames, roles,
  values, editability, and supported `actions`.
- `ax-action --stdin-json` / `ax-set-value --stdin-json` — performs native Accessibility actions
  (`AXPress`, `AXConfirm`, `AXShowMenu`, `AXScrollToVisible`, `AXRaise`) and value updates in the
  background; returns `fallbackRecommended: true` when the target app does not support AX mutation.
- `input --stdin-json` — tagged `CGEvent` fallback for `click`, `move`, `drag`, `scroll`, `type`,
  and `press`.
- `app --stdin-json` — `launch`, `focus`, `hide`, `focus-window`.
- `clipboard-get` / `clipboard-set --stdin-json` — system clipboard access.
- `watch-takeover --parent-pid <pid> [--mouse-threshold 28]` — long-running JSONL monitor. Before
  every synthetic mouse event, `helper-client.js` writes `{"expect":{"x":n,"y":n,"untilMs":n}}` to
  stdin so synthetic cursor motion is distinguished from human movement; human Escape or mouse
  movement emits `{"event":"takeover","reason":"escape"|"mouse"}`.

## Background-First Execution & Automatic Fallback

To avoid hijacking the user's mouse cursor whenever possible:

1. **`computer.click(ref)`** checks whether the resolved AX ref advertises `AXPress` (and isn't a
   double-click, right-click, modifier-click, or `physical: true`). If so, it runs `ax-action`
   (`AXPress`) in **Background** mode. If the app rejects it or AX isn't supported, it automatically
   falls back to a tagged `CGEvent` click at the element's `logicalCenter` in **Screen Control** mode.
2. **`computer.type(text, { ref })`** tries `ax-set-value` first when `ref` is editable (and neither
   `paste: true` nor `physical: true`), falling back to focus + clipboard paste / `CGEvent` typing.
3. **Stale refs**: ref numbers (`e1`, `e2`, …) increase monotonically across snapshots per thread.
   Acting on a ref from an older snapshot fails immediately with a clear `Stale ref` error instead of
   clicking a shifted control.

## `computer_repl` Sandbox & Secret Handling

- Runs inside a persistent per-thread `node:vm` context created with
  `codeGeneration: { strings: false, wasm: false }` (blocks `eval` and `new Function`) and with no
  access to `process`, `require`, `fs`, `child_process`, or `Buffer`.
- Captures `console.log`/`info`/`warn`/`error`/`debug`, persists `state` and `globalThis` across
  calls in the same thread, and enforces strict per-call sync + async timeouts (default 30s, max 120s).
- **Secret refs (`dsr_…`)**: `computer.type` and `computer.clipboard.set` resolve Durango secret
  refs *outside* the VM so raw secrets never enter script memory, restore the clipboard if `paste`
  was used, and run every REPL result, log line, and error message through `redactSecrets`.

## Safety, Policy & User Takeover

- **Access mode gating**:
  - Disabled in Settings → all `computer_*` tools are refused.
  - `read-only` / `workspace-write` → read-only tools (`computer_state`, `computer_snapshot`) only.
  - `full-access` → full CUA (`computer_repl`, `computer_action`) when enabled in Settings.
- **Allowed Apps scoping**: optional `scopeMode: "allowed-apps"` restricts every mutating action to
  apps matching `allowedApps` by app name (`.app` optional) or macOS bundle ID.
- **Instant user takeover & HUD**: while an agent is acting, the non-activating floating pill HUD
  shows **Background** vs **Screen Control**, the latest action, a **Take Over** button, and
  `"Esc or move mouse to pause"`. Triggering takeover immediately aborts in-flight `computer_repl`
  calls (including `computer.sleep` and `computer.waitFor`) and blocks further actions until resumed.

## Unit Tests

```bash
cd code
node scripts/test-computer-use.mjs
bun run typecheck
bun run lint
```
