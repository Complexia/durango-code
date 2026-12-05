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
- **Local dev servers & public previews:** use the default `builtin` panel.
- **Prefer Network-First Read for data-heavy SPAs & dashboards:** JSON/GraphQL responses (including direct JSON document navigations) are passively captured (with auth/secrets auto-redacted) and scoped to the current page by default (pass `all_pages: true` for history). Before writing DOM-scraping scripts for virtualized tables or admin grids, call `browser_network({ json_only: true })` (or filter with `url_includes`) to see captured endpoints and shapes, then read structured data directly via `browser_network({ request_id, path, offset, limit })` or `await page.network({ jsonOnly: true, includeBody: true })` inside `browser_repl`.
- **Skip redundant snapshots, filter inline, & use `mode: "text"` for reading prose:** `browser_open`, `browser_navigate`, `browser_click`, `browser_drag`, `browser_fill`, `browser_press`, `browser_select`, and `browser_dialog` already return an updated outline (or compact diff) with stable refs. Pass `mode: "text"`, `interactive_only: true`, `query` (supports `|` OR clauses, e.g. `"Population|Elevation"`), or `max_chars` directly on `browser_open`/`browser_navigate` to avoid oversized outlines and follow-up calls. Pass `region: { x, y, width, height }` to `browser_snapshot` (or `page.screenshot({ region })`) to capture a zoomed crop in CSS viewport pixels.
- **Target semantically & batch multi-step work proactively:** `browser_click`, `browser_type`, `browser_select`, `browser_fill`, `browser_hover`, `browser_scroll`, and `browser_drag` accept semantic `query`/`role`/`name` targets (no prior snapshot ref needed). Whenever chaining 2+ straightforward steps (e.g. `open`/`navigate` + semantic `click`/`type`/`select`/`drag` + `wait_for` + `snapshot` with `mode: "text"`), pack them into one `browser_batch` call instead of serial turns. Use `browser_fill` for forms (with `submit_ref` or `submit_query`), and `browser_repl` when you need JS loops or branching logic.
- **`browser_repl` quick contract:**
  - `page.snapshot(...)` and `page.find(query)` return `{ text, refs }` (an object, not a raw string). Read `snap.text` or iterate `snap.refs` (`{ ref, role, name, line }`). Use `page.text({ query?, maxChars? })` for clean readable prose, `page.screenshot({ region?, annotate? })` for full or cropped screenshots, and `page.drag(from, to, { steps? })` for native mouse drag-and-drop.
  - `page.network({ jsonOnly?, urlIncludes?, method?, requestId?, path?, query?, limit?, offset?, includeBody?, failedOnly?, allPages?, clear? })` returns `{ text, entries, mode, totalCount, matchedCount, json?, body? }` with parsed, redacted JSON bodies on `entry.json` / `entry.body` (and top-level `res.json` when inspecting a single request).
  - `page.evaluate(fnOrExpr, arg?)` accepts either a JS expression string or a function `() => ...`.
  - Use `page.sleep(ms)` / `sleep(ms)` / `setTimeout` for short waits, and `page.waitFor(...)` for page state.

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
- **Close tabs when done:** Call `browser_close` on tabs you opened and share the relevant URL in your reply.
