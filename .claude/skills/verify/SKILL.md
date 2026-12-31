---
name: verify
description: Verify Durango Code desktop changes in an isolated Electron development profile using Chrome DevTools Protocol.
---

# Verify Durango Code

Run relevant checks from the desktop package. Use `bun run typecheck` for TypeScript and `bun run test:changed` for affected tests. For a main-process syntax check use `node --input-type=module --check < src/main.js`.

## Launch a separate instance

When runtime verification is needed, run the following in the workspace's desktop package. Use a unique temporary profile for each run. Creating the empty threads directory prevents the dev launcher from seeding the profile with the installed app's store and transcripts.

```bash
profile=$(mktemp -d) || exit 1
mkdir "$profile/orion-threads" || exit 1
ORION_DEV_USER_DATA="$profile" ./node_modules/.bin/electron-forge start -- \
  --remote-debugging-port=0 >"$profile/forge.log" 2>&1 &
forge_pid=$!
printf 'Profile %s, Forge PID %s\n' "$profile" "$forge_pid"
```

Use the loopback port from the `DevTools listening on` line in that run's log. If startup fails, inspect the log. Never attach to an unrelated listening port. The profile isolates app state. Local tools, credentials and external services may still be available, so use fixtures for interactions that would send messages or change live data.

## Verify and close

- Inspect `http://127.0.0.1:<port>/json` and connect to the app page's `webSocketDebuggerUrl`. Use CDP input events for interactions, `Runtime.evaluate` for state and `Page.captureScreenshot` for visual checks.
- Wait for the expected UI change. Check visible content, focus and error toasts. Restart the dev instance after main-process edits.
- Stop the run with `kill "$forge_pid"`. The app and its helpers quit with Forge, usually within a few seconds and at most about ten. Wait until the app is gone before relaunching, or the new build exits because the old one still holds the profile. If cleanup is needed, identify the exact process from this launch. Avoid broad process matches.
- Preserve evidence outside the scratch profile before removing only that run's temporary files.
