# Desktop performance and recovery

## Working with larger projects

- **Split view** opens up to six panes by default. In Settings → Split View, turn on **Large split views** for up to nine. Turning it off preserves existing and saved views. Every visible pane keeps its transcript in memory.
- **File search** uses Git's list of tracked and unignored files when available, up to 200,000 entries or 64 MiB of Git output. The picker indicates partial results. Use the explorer to navigate directly when a file is missing.
- **Editor** opens text up to 4 MiB for editing. Larger files get a read-only preview of the first 128 KiB. Binary files and unsupported encodings get a hex preview of up to 4 KiB. Up to 250 local files have active watchers. Saving checks the disk version even on tabs without a watcher.
- **Search** shows 50 results per page. Search and thread mentions can match unloaded conversations. Use Find in an open thread to search tool output and expand matching steps.
- **Memory** keeps up to 20 recently opened inactive transcripts within an estimated 64 MiB budget. Visible, running, held and unsaved transcripts are exempt. The budget applies only to this cache.

## Recovering work

**Keep drafts** backs up dirty buffers in the local app profile. It leaves the original files alone. Drafts contain the original and edited text, including any sensitive content. They reopen on the next launch. Save or discard changes to clear the corresponding drafts. When a file changes externally, compare both versions before choosing whether to reload or overwrite.

If storage is unavailable, keep the window open. Restore disk access or free space and use **Retry**. The separate thread recovery file needs writable storage too. A conflicting conversation can come back as a recovered copy. Large saves still transfer a full changed transcript to the main process.

## Disk use

The built-in browser's web cache is limited to 250 MB, and its compiled scripts are cleared once they pass 150 MB. Browser screenshots are kept for a week. The backup made when threads moved to their current storage is removed after 30 days. Threads, attachments, cookies and site data are never removed automatically.

## Errors and crashes

Warnings, errors and process crashes are recorded in `logs/` inside the app's data folder, in two files of up to 2 MB. Saved secrets and common key formats are removed first. Crash dumps stay in `Crashpad/` next to it. Nothing is uploaded. Settings → General → About → Diagnostics saves a readable copy without the crash dumps.

## Remote work

- Updated peers support batches of 32 attachments. Legacy peers support 16. Mirrored previews have a 100 MiB limit and linked text has a 16 MiB limit.
- A remote thread snapshot can be up to 64 MiB. Each connection allows two simultaneous pulls. Unchanged leading 4 MiB chunks can be reused for 30 seconds within a shared 64 MiB cache.
- Handover checks for missing work and reports incomplete transfers. Update both desktops for checked automatic handover. If a Git restore fails, inspect the destination for partially applied files before retrying. A handover can transfer up to five workspaces.

## Local tuning and diagnostics

Set these environment variables before launching the app. Values outside the supported range use the default.

| Variable | Default | Effect |
| --- | --- | --- |
| `DURANGO_BOT_LANES` | 3 | Concurrent bot replies, from 1 to 8. Higher values can increase provider usage. |
| `DURANGO_TERMINAL_REPLAY_CHARS` | 400000 | Characters kept per terminal for reattachment, from 32000 to 4000000. |
| `DURANGO_PERF` | off | Set to `1` for 30-second main-process telemetry: RSS and heap/external/ArrayBuffer MiB, event loop p99 and max delay (20 ms resolution), boot milestones, top IPC channels and subprocess spawns (command basename only), and stalls ≥50 ms. |

For renderer timings, set `localStorage.setItem('durango.performance', '1')` in the desktop developer console and reload. Inspect the Performance timeline or run the following in the console.

```js
window.__durangoPerf?.summary()
performance.getEntriesByType('measure').filter(entry => entry.name.startsWith('durango.'))
```

The measurements cover navigation to the hydrated frame, local turn preparation to dispatch and first text, grouping visible runs, Find, markdown parsing, chunk flushes, scroll anchor capture, thread saves (with estimated payload bytes), and Chromium long tasks (`longtask`). Turn timings start after transcript loading. Each series keeps a bounded ring of 100 samples and contains no prompts, CLI arguments, or file paths. Use `localStorage.removeItem('durango.performance')` and reload to turn it off.
