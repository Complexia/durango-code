# Native Computer Use (Desktop Control)

Durango Code includes a built-in, Durango-owned Computer Use runtime for inspecting and controlling
native desktop applications (macOS first, structured around a platform-agnostic helper driver so
Windows and Linux backends can plug in cleanly).

Off by default. Configure it in **Settings → Computer Use → Desktop Control**.

## Architecture

```
MCP tools (src/main/computer-tools.js)
  ├── computer_run        Goal-level Desktop Motor Cortex (0-LLM playbooks + fast Flash/Nano loop + OCR/vision)
  ├── computer_batch      Speculative 1–25 step desktop pipeline with guards & inline expect assertions
  ├── computer_repl       Persistent, sandboxed per-thread JS REPL (`computer.*` SDK)
  ├── computer_playbook   List, inspect, replay (0-LLM), and delete saved desktop playbooks & macOS recipes
  ├── computer_state      Read-only display & window inventory
  ├── computer_snapshot   Read-only window/display screenshot + interactive AX/OCR outline ([ref=eN]) + diffs
  └── computer_action     Atomic fallback for click/type/fill/select/press/scroll/drag/app/menu/select_file/ocr/locate
         │
         ▼
Core runtime (src/main/computer/*)
  ├── motor-cortex.js     Bare-metal fast model loop + 0-LLM playbook replay + escalation
  ├── playbooks.js        Atomic secret-free desktop playbooks (`computer-playbooks.json`) + 1-step healing
  ├── speculative.js      Speculative desktop batch engine (`if_present`/`if_text`/`if_window`/`expect`)
  ├── spatial-grounding.js 3-stage locator: AX → Apple Vision OCR → fast vision model (secret-safe)
  ├── repl.js             Hardened `node:vm` per-thread worker + async `computer.*` SDK + semantic targeting
  ├── ax-tree.js          AX/OCR outline formatter, `[offscreen]` & `[popup]` tagging, diffs, ranked semantic lookup
  ├── coords.js           Retina / maxEdge / multi-monitor negative-origin / cropped-region geometry
  ├── policy.js           Access-mode gating, Allowed Apps scoping, takeover state machine
  ├── hud.js              Always-on-top, non-activating floating pill HUD (`BrowserWindow`)
  └── helper-client.js    Resident NDJSON JSON-RPC daemon + CLI fallback adapter over `durango-snapshot` v3
```

Renderer settings live in `src/app/DesktopControlSettings.tsx`.

## Native Helper Protocol (`durango-snapshot` v3)

All OS inspection and input flows through the bundled `durango-snapshot` binary. When the helper
advertises `"daemon"`, `helper-client.js` keeps a single resident `durango-snapshot serve` daemon
alive over newline-delimited JSON-RPC (zero per-call process spawn overhead, O(1) in-memory
`AXUIElement` handle cache, short-TTL frame cache, and integrated takeover monitoring), with
seamless fallback to one-shot CLI subcommands:

- `version` — capability negotiation (`snapshot`, `cua`, `ax-actions`, `screencapture`, `takeover-watch`,
  `daemon`, `screen-capture-kit`, `vision-ocr`, `ax-handles`, `ax-popups`, `compound-ops`).
- `serve --parent-pid <pid>` — persistent resident NDJSON JSON-RPC daemon with `ping`, `shutdown`,
  in-memory `AXHandleCache`, 250ms `CaptureFrameCache`, and integrated takeover watcher
  (`takeover-start`, `takeover-stop`, `takeover-expect`, `takeover-suppress-esc`).
- `displays` / `windows [--limit N] [--app <nameOrBundleId>]` — display geometry and window list.
- `capture --stdin-json` — GPU-accelerated `ScreenCaptureKit` (`SCScreenshotManager` on macOS 14+,
  falling back to `CGWindowListCreateImage` / `screencapture`) with optional `inlineBase64: true`.
- `ax --pid <pid> […]` — viewport-prioritized BFS accessibility traversal including open popups,
  sheets, popovers, overlay windows (`includePopups: true`), and O(1) daemon `handleId`s.
- `ax-action` / `ax-set-value` / `ax-get-value` / `ax-scroll-into-view` — O(1) handle-first native
  Accessibility mutations in background mode with `fallbackRecommended: true` on unsupported apps.
- `ocr --stdin-json` — Apple Silicon Vision framework (`VNRecognizeTextRequest`) OCR returning
  global logical bounding boxes for canvas/Electron/custom-rendered surfaces.
- `input --stdin-json` / `input-batch --stdin-json` — tagged `CGEvent` input and single-RPC compound
  sequences (`focus`, `click`, `clear`, atomic clipboard-preserving `paste`, `type`, `press`, `scroll`).
- `menu --stdin-json` / `select-file --stdin-json` — direct `AXMenuBar` invocation and deterministic
  `NSOpenPanel`/`NSSavePanel` file selection.
- `app --stdin-json` / `clipboard-get` / `clipboard-set --stdin-json` — app lifecycle and clipboard.

## Background-First Execution, Semantic Targeting & Browser Bridge Steering

1. **Browser Bridge fast-path:** when Durango Browser Bridge is connected and a Chromium window is
   inspected, snapshots steer agents to `browser_*` tools (`browser_fill`, `browser_upload`,
   `browser_batch`, `browser_run`) for web pages while reserving `computer_*` for native apps/dialogs.
2. **Background-first AX & O(1) handles:** `computer.click` and `computer.type` dispatch `AXPress`
   / `AXSetValue` via daemon `handleId` without touching the cursor, auto-scroll `[offscreen]` refs
   via `AXScrollToVisible` before physical fallback, and auto-paste long/multiline strings safely.
3. **Semantic targeting & incremental diffs:** action tools and `computer_batch` accept semantic
   `{ query, role, name, nth }` targets (supporting `|` OR clauses) without needing a prior ref,
   and `diff: true` returns compact incremental AX diffs between snapshots of the same window.

## `computer_repl` Sandbox & Secret Handling

- Runs inside an isolated child worker process (`repl-worker.cjs`) with `node:vm`
  `codeGeneration: { strings: false, wasm: false }` and zero access to `process`, `require`, `fs`,
  `child_process`, or `Buffer`.
- **Secret refs (`dsr_…`)**: resolved *outside* the worker; screenshots and vision spatial grounding
  are automatically suppressed on secret-tainted non-password windows; playbooks strictly reject
  persisting any secret material (`detectSecretMaterial`).

## Safety, Policy & User Takeover

- **Access mode gating**:
  - Disabled in Settings → all `computer_*` tools are refused.
  - `read-only` / `workspace-write` → read-only tools (`computer_state`, `computer_snapshot`) only.
  - `full-access` → all 7 tools (`computer_run`, `computer_batch`, `computer_repl`, `computer_playbook`,
    `computer_action`, `computer_state`, `computer_snapshot`) when enabled in Settings.
- **Allowed Apps scoping**: optional `scopeMode: "allowed-apps"` restricts every mutating action to
  apps matching `allowedApps` by app name or bundle ID.
- **Instant user takeover & HUD**: Escape, mouse movement, or clicking **Take Over** on the floating
  pill HUD immediately aborts in-flight `computer_repl`, `computer_batch`, `computer_run`, and
  `computer_playbook` calls and blocks further actions until resumed.

## Unit Tests

```bash
cd code
node scripts/test-computer-use.mjs
bun run typecheck
bun run lint
```
