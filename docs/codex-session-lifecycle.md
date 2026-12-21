# Codex session ownership

Orion's shared Codex app-server keeps native conversation state between turns.
Closing a run's WebSocket releases that client's lease; recycling the server or
quitting Orion must also stop the native server behind the Codex CLI launcher.

`spawnCodexServerProcess` launches a small supervisor using Orion's Node-capable
Electron binary. An IPC connection ties the supervisor to the owning Orion
process. On shutdown, launcher exit, or loss of that connection, the supervisor
terminates the server's process group and escalates if it remains alive. The
supervisor uses a separate process group so an abrupt owner-group termination
still lets it perform cleanup. Shared servers, direct app-server runs, and
standalone goal operations all use this path. Other provider processes do not.

The supervisor finishes within the existing child-shutdown escalation window.
It does not add a new dependency to Orion's application quit barrier. Only its
own server group is signaled; it never scans for or terminates unrelated Codex
processes.

A failed `thread/resume` keeps the stored session ID and reports the actual
provider error. This includes active-writer conflicts, transport errors, and
missing history. Orion does not automatically create a context-free replacement
conversation. The generic process-exit fallback also excludes Codex.

## Delivery and recovery

The shared server can keep working after the run loses its connection. A
client message ID identifies a receipt but does not deduplicate submissions.
Disable transport replay before issuing a turn, review, queue submission or
goal start. An RPC acknowledgement has a 60-second deadline by default.
A running turn has no duration limit imposed by this deadline.

If delivery is uncertain, look for the exact client ID in the latest turn
on the same server. A missing receipt leaves delivery unconfirmed. Never
reissue the request or restore a rolled-back prompt after an ambiguous retry.
A disconnect before the terminal event is reported even on a clean exit.

## Approved plans

A completed plan item supplies the markdown for **Implement in new thread**.
The implementation starts a separate session in the same workspace with
the source model and access mode. Persistent effort requires fresh opt-in.
Prepare the approved markdown before the first turn. Older servers that
explicitly reject the method receive the markdown inline. The original
session stays in plan mode. Plans saved without the finalized item can
still use **Implement here**.

## Validation

```sh
bun run check:codex-bindings
bun run check:codex-offline
bun run test:codex-native
bun run test:workspace-sync-usage
bun run test:mid-turn-model-picker
node --no-warnings scripts/test-codex-server-process.mjs
node --no-warnings scripts/test-codex-app-server-manager.mjs
node scripts/run-electron-test.mjs scripts/test-codex-driver.mjs
node scripts/run-electron-test.mjs scripts/test-steering.mjs
bun run package
```

The process tests cover a launcher exiting before its SIGTERM-resistant native
child and the owner being killed without running shutdown handlers. Process
group cleanup was validated on macOS; Windows uses `taskkill` and needs
separate platform validation.
