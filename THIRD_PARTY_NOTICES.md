# Third-party notices

Durango Code's own source is covered by [LICENSE](LICENSE). This file lists
third-party work that Durango Code adapts ideas from or installs at run time.

## agent-device

Simulator tools install [agent-device](https://github.com/callstack/agent-device)
on demand (pinned in `src/main/devices/device-tool-versions.json`) into the
app's user data directory when the user lets agents use devices. It is not
bundled with Durango Code.

```
MIT License

Copyright (c) 2026 Callstack

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## libheif (libheif-js)

Durango Code ships [libheif-js](https://github.com/catdad-experiments/libheif-js),
a WebAssembly build of [libheif](https://github.com/strukturag/libheif), to
convert HEIC/HEIF image attachments to JPEG on Windows and Linux. libheif is
licensed under the GNU Lesser General Public License v3.0 (LGPL-3.0); libheif-js
is LGPL-3.0 as well. It ships unmodified as a separate module
(`node_modules/libheif-js` inside the app), which can be replaced with another
build of the same version; its license texts are included there.

## T3 Code

The design of Durango Code's simulator tools (four `device_*` tools, driving
through an agent-device launcher bound to one device, refusing commands that
would replace its connection, and naming a sandbox when localhost is blocked)
follows T3 Code's device support (`apps/server/src/device/`,
`docs/internals/devices.md`). No T3 Code source is copied; where a Durango Code
file follows that design, it says so in a comment.

The Antigravity provider (`src/main/antigravity-driver.js`) follows what T3 Code
documents about Google's `agy acp` runtime (`docs/user/providers-antigravity.md`,
`docs/internals/providers.md`, `apps/server/src/provider/acp/Antigravity*.ts`):
native questions arriving as `interaction_` permission requests, `refusal` as
the quota stop reason, and the release manifest the CLI updates from. The
session-database error check (`src/main/antigravity-turn-outcome.js`, its step
types and error patterns), the subagent files read in
`src/main/antigravity-child-work.js`, steering with a second `session/prompt`,
and the Grok quota endpoint in `src/main/provider-usage-limits.js` follow T3
Code's `AntigravityTurnOutcome.ts`, `AntigravityChildWork.ts` and
`provider-grok/src/server/usageLimits.ts`. Durango Code reads Antigravity plan
limits solely through the official `agy usage --json` CLI probe (it once
followed T3 Code's `antigravityUsageLimits.ts` against Google's internal Cloud
Code quota API using Antigravity's own sign-in, and dropped that approach, as
T3 Code did, because Google's terms don't allow third-party software to use
Antigravity's OAuth credentials directly). The Antigravity mark
(`assets/antigravity-icon.png`) is the image T3 Code ships in
`apps/web/src/components/Icons.tsx`; it is Google's trademark.

```
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
