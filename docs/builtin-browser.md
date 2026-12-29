# Built-in browser

Durango Code has its own browser (globe button in the title bar): a small
preview in the bottom-right corner of the chat that opens into a modal with the
live page, tabs and address bar when clicked. Its tabs agents drive through the `browser_*` tools of Durango
Code's `orion` MCP server. Every provider gets the same tools; the user can
watch, take over and hand back.

## Pieces

| File | Role |
|---|---|
| `src/main/browser/manager.js` | Tab registry. Each tab is a `WebContentsView` owned by the main process (tabs survive the panel closing and renderer reloads), with an owner, a controller, one action queue and its snapshot refs. Lays the visible tab over the expanded panel's placeholder (the corner preview is a `thumbnail` capture, since a native view would swallow its clicks); every other tab stays attached but hidden at its last size (1280×800 if never shown). Emits `browser:state`. |
| `src/main/browser/cdp.js` | `webContents.debugger` wrapper: attach on demand, per-command timeouts, main-frame navigation tracking (and JavaScript dialog tracking when `guest-dialogs.js` is unavailable). |
| `src/main/browser/guest-dialogs.js` | The only use of a private Electron hook: keeps a tab's alert/confirm out of native UI (see Rules). |
| `src/main/browser/snapshot.js` | Pure: accessibility tree (`Accessibility.getFullAXTree`, plus same-process child frames) → the text outline with `[ref=eN]`. |
| `src/main/browser/actions.js` | Unified CDP actions for both Built-in (`tN`) and Signed-in Chrome (`cN`) tabs: click / scroll / hover / upload / type / press / select / evaluate / console / network / wait_for / dialog / resize / screenshot (with optional `[eN]` ref annotation) / OOPIF snapshots / navigation waits. |
| `src/main/browser/chrome-bridge.js` | Main-process bridge to the open-source Durango Chrome Extension (`extensions/chrome/`) over Native Messaging + local socket (`src/chrome-native-host.cjs`). Manages `cN` tab wrappers, Native Host installation, ownership/sharing safety rules, and idle/thread cleanup. |
| `extensions/chrome/` | Zero-dependency Manifest V3 Chrome extension (`Durango Code Browser Bridge`) with deterministic RSA public key / extension ID, lazy `chrome.debugger` attach, `"Durango"` tab groups, and a popup for Take over / Hand back and "Let agent use this tab". |
| `src/main/browser/policy.js` | Pure: URL policy, ownership rules (including read-only user Chrome tabs), tab limits, ref generations (with OOPIF session tracking). |
| `src/main/browser/security.js` | Partition `persist:durango-browser`, sandboxed guest preferences, permission denial, downloads, `will-frame-navigate` / popup handling. |
| `src/main/browser-tools.js` | The one source of the tools' names, descriptions and JSON schemas; `runBrowserTool`; `browserModeFor`; the agent tips. |
| `src/app/BrowserPanel.tsx`, `src/app/useBrowserTabs.ts`, `src/app/BrowserSettings.tsx` | Panel, tab state hook, settings rows. |

## Routing

- **Claude** (in-process SDK server, `createOrionMcpServer` in
  `claude-driver.js`): zod schemas are generated from `BROWSER_TOOLS`. A
  `PreToolUse` hook stamps a Task subagent's `agent_id` into `_agent` so the
  subagent gets its own tabs (`thread:agent` owner).
- **Every other provider** (bridge shim `src/mcp-bridge-shim.cjs`): the shim's
  `tools/list` asks the app for run-specific tools (`{tool: '__tools'}`), so the
  schemas are not copied into the dependency-free shim. Bridge replies are
  `{id, ok, text, content?}`; the shim returns `content` (MCP blocks, e.g.
  screenshots as `{type:'image', data, mimeType}`) when present, else one text
  block.

Every mode except `off` exposes the built-in `browser_*` tools. The
`browserModeFor` resolver distinguishes `builtin`, `durango-chrome` (Durango
extension for all providers), `chrome` (Claude in Chrome), `external` (Codex
ChatGPT extension or chrome-devtools-mcp), and `dual` (Codex with both Chrome
extensions). Read only restricts agents to built-in tabs and four tools
(`browser_status`, `browser_snapshot`, `browser_console`, `browser_network`).

### Codex with both Chrome extensions

In Settings → Computer Use → Browser use, **Auto** chooses a single extension at
the start of a run, preferring Durango when connected. **Both Chrome extensions**
opts into simultaneous access. In that mode, `browser_status` reports the
Durango connection and whether a private ChatGPT browser host started. Use
`browser_open({ url, target: "chrome" })` for Durango tabs and `cua_repl` with
Chrome for OpenAI tabs. Keep each tab with the extension that opened it.

Only the ChatGPT extension can confirm its connection and handle site access
requests. Durango starts a private Codex app-server for that run and checks
session and turn ownership for each host request. Durango's sharing rules and
OpenAI's site approvals remain independent. If the private host fails to start
or the user disabled `cua_repl`, the Durango bridge remains available.

### Durango Chrome Extension (universal signed-in Chrome)

Every provider can drive the user's signed-in Chrome through the same unified
`browser_*` tools by passing `target: "chrome"` to `browser_open` (or targeting
any `cN` tab ID from `browser_status`):

- **Architecture:** `extensions/chrome/` (MV3 service worker) connects to
  `com.complexia.orion.chrome_bridge` via Chrome Native Messaging →
  `src/chrome-native-host.cjs` (4-byte LE length-prefixed JSON ↔ NDJSON) →
  `src/main/browser/chrome-bridge.js` Unix socket / Windows named pipe.
- **Deterministic ID & Chrome Web Store:** `extensions/chrome/manifest.json`
  pins an RSA-2048 public `key` so unpacked loads always get the deterministic
  extension ID `DURANGO_CHROME_UNPACKED_EXTENSION_ID`. When a Chrome Web Store
  ID is configured in `src/shared/chrome-extension-config.js`, both IDs are
  authorized in Native Messaging `allowed_origins` and the loopback WebSocket
  server. The desktop app automatically installs/refreshes the Native Messaging
  host silently on launch across Chrome, Brave, Edge, Arc, and Chromium. See
  `docs/chrome-web-store-listing.md` and `bun run package:chrome-extension` for
  Chrome Web Store packaging and publishing.
- **Tab isolation & safety:** Agent-opened Chrome tabs (`cN`) live in a blue
  `"Durango"` tab group, respect Take over / Hand back from the extension popup,
  and stay open when their thread finishes a turn, since the user may be
  completing a login or payment there. When 20 agent tabs are open, the
  longest-unused tab of a finished thread (idle 15 minutes or more) closes to
  make room. Existing user Chrome tabs are read-only and never auto-closed; mutating them is refused until the user
  clicks **"Let agent use this tab"** in the extension popup.
- **Debugger lifetime:** `chrome.debugger` detaches from an agent or shared tab
  after 15 minutes without agent use, and from an unshared user tab 30 seconds
  after the last read (`UNSHARED_TAB_DETACH_MS`). Only agent use restarts the
  countdown; page updates such as a changing title do not.
- **Read-only allowlist:** the extension refuses any CDP method outside
  `READ_ONLY_CDP_METHODS` on a tab the agent has no grant for. A new read
  method has to be added there.
- **Upgraded `browser_*` tools:** `browser_scroll`, `browser_hover`,
  `browser_upload`, `browser_console` (last 100 entries), `browser_network`
  (last 100 entries), OOPIF (out-of-process iframe) accessibility snapshots via
  `Target.setAutoAttach`, and annotated screenshots (`browser_snapshot` with
  `screenshot: true, annotate: true` drawing temporary `[eN]` badges).

### Signed-in Chrome first for logins

The user's logins live in their Chrome, never in the built-in browser
(`persist:durango-browser` starts empty). So:

- The prompt routes by task: `builtinBrowserTips(signedInBrowser)` for Claude
  and `codexBrowserEnvironmentNote` for Codex say anything behind a login
  (dashboards, account settings, email) goes to the user's Chrome, and the
  built-in browser is for local dev servers, previews and public pages. Without
  a signed-in Chrome they say to hand the step to the user
  (`request_user_action`) instead of asking them to sign in to the built-in
  browser.
- `browser_open`, `browser_navigate` and `browser_snapshot` append a hint when
  the page looks like a sign-in page (`looksLikeSignIn`: an auth-looking host
  or path, or a password textbox in the snapshot), naming the session's Chrome
  tools (`signInHint`).
- Codex's extension probe is advisory (it reports "not ready" for setups that
  connect at run time), so an unverified extension stays selected when the run
  has the built-in browser; the separate-profile chrome-devtools fallback is
  only used for runs without Durango Code's bridge.

## Rules

- Owners: a thread id, `thread:agent` (Claude Task subagent), or `user`.
  Mutating tools need ownership; status and snapshots work on any tab of the
  caller's thread family (driver thread + spawned subagent threads; the
  renderer sends child → parent links). User tabs need **Let agent use**.
- **Take over** sets the controller to `user`. It reattaches the visible
  page to the front of the window and gives it keyboard focus in the active
  window. **Revoke** does the same for a tab the person shared. Both preserve
  the loaded document. Agent actions then fail with
  "The user is controlling tab tN; wait or ask them." Real keyboard or mouse
  input in a page delays agent actions for 750 ms. Access is checked again
  after every wait in `runOnTab` and right before an action sends input
  (`tab.markAgentInput`), so an action that was queued or waiting when the
  user took over fails the same way instead of running.
- If the user takes over after an agent's mouse press but before its
  release, the button is let go outside the page (`cancelPress`): the pointer
  first moves to `CANCEL_RELEASE_POINT` as a plain hover (no `button` /
  `buttons`), which on Electron 42 drops pointer capture the page took in
  `pointerdown` (`setPointerCapture`; a move reporting the pressed button
  keeps it, and the release would then still click the captured element),
  then the button is released there. The pressed element is not clicked
  (Chromium sends the `mouseup`/`click` to `<html>`, as when a person drags
  off a button), and the click fails with the same "The user is controlling
  tab tN" error.
- A pending JavaScript dialog blocks every action but `browser_dialog`
  (the panel can answer it too). A click that opens one returns as soon as the
  dialog shows (Chromium only acknowledges the input once it is answered).
  When the dialog came from the press (a `mousedown` handler), the press is
  held (`tab.pendingPress`) and released once the dialog is answered, or
  before the tab's next agent action (`settlePendingPress`): on the element,
  completing the click, while the agent still controls the tab; outside the
  page without a click (as above) when the user took over or the page
  navigated meanwhile. Either way the page gets its `mouseup`, so drag state
  kept from `mousedown` ends.
- Frames in different renderer processes (cross-site iframes) can have a
  dialog open at once. They wait in a FIFO queue (`guest-dialogs.js`):
  `tab.dialog` is the first, answering it settles that frame only and shows
  the next (`browser_dialog`'s reply says so), and each dialog has an `id` so
  the panel's answer goes to the dialog it showed. A main-frame navigation
  starting (the URL field, back/forward, reload), a crash and closing the tab
  settle every held dialog with `false`, so no renderer stays blocked.
  Chromium itself cancels dialogs only when a navigation commits, which never
  happens while the page's renderer waits on one.
- JavaScript dialogs never open native UI. Electron 42 has no public API for
  this: its default handler is an internal `-run-dialog` listener on every
  WebContents (`lib/browser/api/web-contents.ts`) that calls
  `dialog.showMessageBox` on the window holding the tab. That sheet shows the
  window, takes key focus (so stray keystrokes answer the page) and stays up
  after the page was answered through CDP. `guest-dialogs.js` replaces that
  listener on built-in browser tabs only (feature-detected: exactly one
  listener, Electron's, which calls `showMessageBox`). It holds Chromium's
  dialog callbacks (queued, see above), so `alert`/`confirm` still block the
  page until the panel or `browser_dialog` answers, and reports the dialog
  shown to the manager; `-cancel-dialogs` (navigation commit, crash) and a
  main-frame navigation starting settle them. `disableDialogs` is not
  used: it would make `confirm()` return `false` at once. If the hook is not
  found the tab falls back to Electron's native dialog, tracked through CDP and
  still answerable from the panel or `browser_dialog`. After an Electron
  upgrade, `test:builtin-browser` fails if the hook is missing or a native
  dialog opens. `prompt()` throws "prompt() is not supported" in Electron's
  renderer before it reaches the browser process.
- Refs keep counting across snapshots of a tab, so a ref from an older
  snapshot or from before a navigation fails with a clear "stale" error
  instead of hitting another element.
- URLs: http(s) and `about:blank` always. In Full access (and on the user's own
  tabs) also `file:` anywhere, top-level `data:` and `javascript:`; otherwise
  `file:` only inside the thread's project and no top-level `data:` /
  `javascript:`. `chrome:`, `devtools:` and other apps' schemes are never
  opened.
- Popups (`window.open`, `target=_blank` links and forms) that pass the URL
  policy are created by Electron (`setWindowOpenHandler` → `createWindow`) and
  adopted as tabs of the opener's owner, so `window.opener`, `postMessage` and
  a form's POST body survive (popup sign-in flows work); `window.close()` in a
  popup closes its tab. Closing the opener leaves the popup open.
- Downloads: with **Ask before downloading files** (Settings → Browser use, on
  by default) a download is held in `<userData>/browser-downloads/.pending` and
  the panel opens with Save / Cancel; Save moves it to
  `<userData>/browser-downloads`, Cancel deletes it. With the setting off it
  saves there directly. A download reserves its file name until it is saved
  or dropped, so two held downloads of `report.txt` get `report.txt` and
  `report (1).txt`, and Save never replaces a file (it takes the next free
  name if one appeared meanwhile). The session's download callbacks are set
  apart from its one-time setup (`setBrowserDownloadHandlers`), so Clear
  browsing data before the first tab does not turn the question off. Downloads are never opened. `browser_status` and the
  result of the action that started it tell the agent what happened.
- Limits: 6 tabs per owner, 20 in all. A deleted thread's tabs close.
- Wake and sleep: tabs are created with `backgroundThrottling: false` so a
  hidden agent tab paints, runs timers and can be captured. Expanding the panel
  wakes the selected page and keeps it awake while visible. After 10 s hidden
  and unused (`TAB_AWAKE_IDLE_MS`), a tab goes back to Chromium's normal background
  throttling and drops CDP focus emulation, which on its own keeps a hidden
  page rendering. Both are needed: re-enabling throttling alone leaves a hidden
  focus-emulated tab running its timers at full rate. Every agent tool call
  (reads included) and every corner-preview `thumbnail` wakes the tab first
  (`wakeTab`).
- Idle close: an agent tab nobody has used for 15 minutes
  (`AGENT_TAB_IDLE_CLOSE_MS`) closes by itself, for agents that forget
  `browser_close` or die while their thread still looks busy (a finished
  thread's tabs already close 15 s after it stops). Tabs the person opened or
  adopted, is driving, has on screen, or that hold a download question or a
  transfer still in progress stay
  and are checked again a period later. A later call naming the closed tab
  says why. `browser_open` reminds the agent to close the new tab.

## Snapshots and embedded frames

The Shadow Engine reads the page in one call. The frame-aware accessibility
path is many times slower on large pages, so it runs only when a frame is
visible. Workers and hidden helper frames (payments, chat, captcha) stay on the
fast path. A frame inside a closed shadow root is out of the engine's reach and
always uses the accessibility path (`attachedFramesAreHidden` in `actions.js`).

## Waiting and navigating long pages

Navigation returns at the load event, or 2 seconds after DOMContentLoaded
(`NAV_LOAD_GRACE_MS`) when a slow image or ad delays it. `wait_until: "load"`
waits for the load event itself. Actions on a page that was already loading do
not wait for it to finish.

`browser_wait_for` and `page.waitFor()` check the current text immediately, then
wake on document changes. The isolated observer can notify a pending text
check even if the cached outline is already dirty. URL changes and updates
without a mutation notification still get a bounded timer fallback.

On a truncated outline or text read, pass the returned `cursor` to
`browser_snapshot` on the same tab with the same mode and filters. The REPL
returns `nextCursor` on `page.snapshot()`, `page.find()` and `page.text()`.
A cursor checks the previously delivered prefix on each read. Restart at
the beginning when that content changes. Paging covers the extracted tree
or text and cannot reveal rows an application has yet to render.

A string query for a row label also returns the row’s controls. In the REPL
a locator can target the control directly. It resolves again at action time
and requires one match unless you choose a position.

```js
const ticket = page.getByRole('row').filter({ hasText: 'Ticket 1299' });
await ticket.getByRole('button', { name: 'Inspect' }).click();
```

## Tests

Run `DURANGO_BROWSER_BENCHMARK_REPORT=/tmp/browser.json bun run test:browser-benchmarks`
from the app directory to save a report for release comparisons. Use a distinct
path per build. Compare medians on the same machine and Chromium version.
The production React fixture runs locally in Electron. It exercises delayed
renders, slow HTTP responses, controlled fields, repeated actions, recycled
table rows and recovery after failed assertions. Each task has seven trials.
Incorrect or stale results fail the suite. Output tokens are estimated at
four characters per token from tool response text and exclude model input
and reasoning. The report records the exact character counts too.

`bun run test:browser-frames` (Electron) covers hidden, visible and closed-root
frames, workers and slow images. `bun run test:chrome-bridge-tabs` covers
debugger lifetime, the tab limit, navigation waits and the extension's own rules.

`bun run test:builtin-browser` (Electron): policy, ownership, refs, snapshot
format, settings migration, the Claude/shim tool sync, and an end-to-end run
of every tool against real tabs in a hidden window, directly and through the
bridge shim (including held downloads after Clear browsing data, two tabs
downloading the same name, Take over while an action waits or between a
click's press and release (with and without `setPointerCapture`), a
`mousedown` that opens an alert (the release follows the answer, completing
the click or, after Take over, letting go outside the page), confirm/alert
answered from `browser_dialog` and the panel with no native dialog, two
cross-process frames confirming at once (answered in order, each gets its own
answer; navigating away settles both) (a control view without the hook shows that
the native-dialog counter works), and a popup that posts back to its opener
and closes plus a `target=_blank` form POST).
