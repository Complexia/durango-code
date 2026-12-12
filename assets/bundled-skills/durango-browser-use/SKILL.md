---
name: durango-browser-use
description: Use Durango Code's browser tools (`browser_*`, `browser_repl`) reliably and efficiently without getting stuck in fragile DOM-scraping or runaway loops. Use whenever opening, inspecting, or automating web apps, dashboards, email, or complex SPAs through the built-in browser or signed-in Chrome.
---

# Browser use guardrails

Browser automation is slower and more fragile than direct APIs, CLIs, and local files. Use it deliberately, batch multi-step work, and stop early when a web UI pushes back.

## 1. Check faster paths first

Before opening a browser for an investigation or read-only lookup, check whether a direct, structured source can answer the question faster:

- Local repository, git history, config, or recent session logs
- Available MCP tools or CLIs (e.g., email, issue tracker, cloud/database CLI)
- Direct HTTP checks (`curl`) for public pages, headers, or static JS bundles

Use the browser for what only the browser can see or do: signed-in web dashboards with no CLI/API, live rendered UI verification, or interactive web flows.

## 2. Route to the right browser and batch actions

- **Signed-in sites & dashboards:** pass `target: "chrome"` to `browser_open` so you use the user's signed-in Chrome (never ask the user to sign in inside the built-in browser when Chrome is available). Agent Chrome tabs run in a dedicated background Chrome window without hijacking the user's active Chrome tab or stealing window focus.
- **Two Chrome extensions in Codex.** If the user selected Both Chrome extensions, check `browser_status` for the available routes. Prefer Durango when connected. Use `cua_repl` with Chrome for the ChatGPT extension. Its private host and the live Chrome connection are separate. Keep each tab with the tool that created it and respect each tool’s site approvals, denials and user control.
- **Local dev servers & public previews:** use the default `builtin` panel.
- **Prefer Network-First Read & Authenticated API Shortcuts for SPAs & dashboards:** JSON/GraphQL responses (including direct JSON document navigations) are passively captured (with auth/secrets auto-redacted) and scoped to the current page by default (pass `all_pages: true` for history). Before writing DOM-scraping scripts for virtualized tables or admin grids, call `browser_network({ json_only: true })` (or filter with `url_includes`) to see captured endpoints and shapes, then read structured data directly via `browser_network({ request_id, path, offset, limit })` or `await page.network({ jsonOnly: true, includeBody: true })` inside `browser_repl`. For bulk dashboard reads/writes or site-exposed WebMCP/OpenAPI actions, call `browser_api({ action: "discover" })` to inspect observed same-origin API endpoints, WebMCP tools (`navigator.modelContext`), OpenAPI links, and CSRF hints, then run `browser_api({ action: "call", url, method, body, dry_run? })` (or `page.api(...)` in `browser_repl`) to execute authenticated same-origin calls directly with the tab's session cookies instead of clicking row-by-row.
- **Skip redundant snapshots, filter inline, & use `mode: "text"` for reading prose:** `browser_open`, `browser_navigate`, `browser_click`, `browser_drag`, `browser_fill`, `browser_press`, `browser_select`, and `browser_dialog` already return an updated outline (or compact diff) with stable refs. Pass `mode: "text"`, `interactive_only: true`, `query` (supports `|` OR clauses, e.g. `"Population|Elevation"`), or `max_chars` directly on `browser_open`/`browser_navigate` to avoid oversized outlines and follow-up calls. Pass `region: { x, y, width, height }` to `browser_snapshot` (or `page.screenshot({ region })`) to capture a zoomed crop in CSS viewport pixels.
- **Large pages.** Filter by a row or list item label to include its adjacent controls. Long tables can inline static cells while keeping buttons individually targetable. Follow a truncated response with `browser_snapshot({ tab, cursor })` using the returned cursor and the same mode and filters. In the REPL, pass `{cursor: result.nextCursor}` to the same read. Stop when no cursor remains. Restart from the first page if the cursor expires after a change.
- **Disambiguate repeated controls.** Use `{ role: "button", name: "Edit", within: { role: "row", text: "Beta" }, strict: true }` in actions, batch steps or `page.click(...)`. The nearest ancestor of that role must contain the requested text or match the supplied `name`. Tied best matches return candidates by default. Use `strict: true` for a unique match or an explicit zero-based `nth` when the position is known.
- **Target semantically & use speculative `browser_batch` pipelines:** `browser_click`, `browser_type`, `browser_select`, `browser_fill`, `browser_hover`, `browser_scroll`, and `browser_drag` accept semantic `query`/`role`/`name` targets (no prior snapshot ref needed). Across async React/SPA re-renders, prefer semantic targets (e.g., `{ role: "button", name: "Save" }`) and `browser_wait_for({ text_gone: "Loading..." })` / `page.waitFor({ textGone: "Loading..." })` instead of holding onto older snapshot refs. For SPA "Copy JSON" / "Copy CSV" buttons, pass `capture_clipboard: true` to `browser_click` (or use `browser_clipboard` / `page.clipboard()`) to read the page's copied payload via the per-tab sandbox buffer without touching the OS clipboard. Whenever chaining 2+ straightforward steps, pack them into one speculative `browser_batch` call with:
  - Pre-step conditional guards: `if_text` (case-insensitive substring or `|` OR clauses), `if_not_text`, `if_url_includes`, `if_present` (`query` string or `{ role?, name?, query? }`). False guards skip the step cleanly without failing the batch.
  - `optional: true`: soft-skips a step if it fails (ideal for best-effort cookie banner or modal dismissal).
  - Use `expect` to check `text`, `text_gone`, `url_includes`, `present` or `absent`. Assertions retry for 500 ms by default. Set `timeout_ms: 0` for a single check or allow up to 10000 ms for delayed updates. On mismatch, the batch stops with a recovery snapshot.
  - For fast SPA transitions, assert the actual change on a semantic click, e.g. `{ action: "click", role: "link", name: "Completed", expect: { text_gone: "Unfinished task" } }`. A required assertion can take over waiting as soon as the DOM changes. A URL alone can change before the new list appears.
  - With `stop_on_error: false`, independent console and network reads on distinct explicit tabs can run concurrently, as can plain built-in tab snapshots. Results retain step order. Keep the default stop-on-error behavior for dependent workflows.
  - Check `visible`, `enabled`, `checked`, `value` (displayed, unmasked string) or `count` on the action target or an explicit `expect.target`. For example, `{ action: "click", role: "checkbox", within: { role: "listitem", text: "Beta" }, expect: { checked: true } }` or `{ action: "click", name: "Enable", expect: { target: { role: "textbox" }, enabled: true, timeout_ms: 5000 } }`. Use `within` or `nth` for repeated controls.
- **Fast goal-level execution (`browser_run`), Turbo Mode & Parallel Ghost Tabs (`browser_parallel`):**
  - Pass `turbo: true` to `browser_open` / `browser_navigate` for non-visual fast loads (strips trackers/fonts/media/images, disables CSS animations, settles at primary landmark).
  - Use `browser_parallel({ urls, mode?: "all"|"race", authenticated?, query? })` to inspect up to 10 pages concurrently in invisible Turbo tabs (or `mode: "race"` to speculatively fork competing routes and return the first match). Authenticated session-cloned Ghost Tabs require the user to opt in the target domain under Settings → Browser → Ghost Tab Domains.
  - Use `browser_run({ goal, url?, target?, playbook?, params?, save_playbook?, read_only? })` for multi-step UI workflows during a heavy coding thread: it first tries **0-LLM deterministic replay** of any matching saved playbook (with surgical single-step auto-healing if a button changed), otherwise runs the low-latency Browser Motor Cortex (2–6 speculative steps per fast LLM turn) and immediately escalates on CAPTCHA, 2FA, login walls, or user Take Over. Pass `save_playbook: true` to compile clean non-secret trajectories into reusable playbooks.
  - Use `browser_playbook({ action: "routes", query })` to jump straight to curated deep-link URLs for GitHub, Stripe, Cloudflare, Railway, Vercel, Linear, AWS, and App Store Connect instead of clicking through nested nav menus, and `list` / `get` / `run` / `delete` to manage saved playbooks.
- **Forms & complex loops:** Use `browser_fill` for multi-field forms (with `submit_ref` or `submit_query`), and `browser_repl` when you need JS loops or branching logic.
- **`browser_repl` quick contract:**
  - `browser_repl` runs in an isolated sandbox outside the page DOM—wrap any `document` / `window` access in `await page.evaluate(() => ...)`.
  - Chain role locators in one call, e.g. `await page.getByRole('row').filter({hasText:'Ticket 1299'}).getByRole('button',{name:'Inspect'}).click()`. Each action resolves the current control in the original tab. Names are exact and case-insensitive. Use one parent scope with a text substring and `.first()` or `.nth(i)` only when you know which match to pick. Actions include `.click()`, `.fill(value)`, `.check()`, `.uncheck()`, `.selectOption(values)`, `.hover()` and `.scrollIntoView()`.
  - Wait for the visible outcome with `await page.waitFor({text:'Saved', textGone:'Saving'})`. The browser checks immediately and listens for changes while the condition is pending.
  - `page.snapshot(...)` and `page.find(query)` return `{ text, refs }` (an object, not a raw string). Read `snap.text` or iterate `snap.refs` (`{ ref, role, name, line }`). Use `page.text({ query?, maxChars? })` for clean readable prose, `page.screenshot({ region?, annotate? })` for full or cropped screenshots, and `page.drag(from, to, { steps? })` for native mouse drag-and-drop.
  - `page.network({ jsonOnly?, urlIncludes?, method?, requestId?, path?, query?, limit?, offset?, includeBody?, failedOnly?, allPages?, clear? })` returns `{ text, entries, mode, totalCount, matchedCount, json?, textBody?, body?, bodyUnavailableReason? }` with parsed, redacted JSON/text bodies (including POST/PUT/PATCH 200/201 responses) on `entry.json` / `entry.textBody` / `entry.body` (and top-level `res.json` / `res.body` when inspecting a single request).
  - `page.click(target, { captureClipboard: true })` and `page.clipboard({ action?, clear?, path?, offset?, limit? })` capture SPA "Copy JSON" / "Copy CSV" output into the per-tab sandbox buffer (`clip.text`, `clip.json`).
  - `page.evaluate(fnOrExpr, arg?)` accepts either a JS expression string or a function `() => ...`.
  - Use `page.sleep(ms)` / `sleep(ms)` / `setTimeout` for short waits, and `page.waitFor({ text?, textGone?, urlIncludes? })` for async page transitions.

## 3. Timebox investigations and break out of UI loops

Complex third-party SPAs (admin tables, virtualized grids, multi-state sort headers, icon-only pagination, nested modals) break brittle DOM scripts easily.

- **Report once you have the core answer:** If you have already checked the code, deploy state, and live app/bundle and have a solid explanation (or ranked hypotheses), **stop and report what you verified**. Offer deep admin-UI digging as an optional follow-up rather than spending 10+ minutes scraping a web table to chase 100% certainty.
- **Hard circuit breaker (2–3 strike rule):** If 2–3 consecutive browser calls fail, time out, return empty/unexpected DOM rows, or lose filter/sort/page state on the same UI step:
  1. Stop retrying blind `browser_evaluate` scripts.
  2. Take at most **one** `browser_snapshot` (with `screenshot: true` if visual state is ambiguous) to verify what is actually on screen.
  3. If the UI is still fighting you, stop and report what you have confirmed so far, what blocked the remaining check, and the next concrete option.
- **Never treat DOM-scraping glitches as production bugs:** Empty results, mismatched table columns, or reset pagination from custom JS queries are usually UI/selector artifacts—not evidence of a real data anomaly. Confirm visually or stop before spiraling into a false contradiction.

## 4. Delegate heavy flows and clean up

- **Delegate long UI flows:** When running on a high-effort reasoning model or inside a long coding thread, delegate multi-step browser navigation or dashboard exploration to a fast subagent (`spawn_subagent` with low/fast effort) so reasoning latency does not compound across dozens of clicks.
- **Close tabs when done:** Call `browser_close` on tabs you opened once the task is complete and share the relevant URL in your reply; leave Chrome tabs open when waiting for the user to finish a CAPTCHA, login, form, or confirmation.
