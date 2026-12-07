# Chrome Web Store Publishing Guide & Listing Draft

This document contains everything needed to package and publish **Durango Code Browser Bridge** (`extensions/chrome/`) to the Chrome Web Store (starting as **Unlisted**, switchable to **Public** later) without breaking existing unpacked installations.

---

## 1. Reproducible Packaging Step

Run from `code/`:

```bash
bun run package:chrome-extension
# or with Node directly:
node scripts/package-chrome-extension.mjs
```

This creates a deterministic, bit-for-bit reproducible store zip at:

```text
code/dist/durango-chrome-extension-v<version>.zip
```

(For the current manifest version `1.2.4`, that is `code/dist/durango-chrome-extension-v1.2.4.zip`.)

What the packager does automatically:
- Includes only runtime extension files (`manifest.json`, `background.js`, `popup.html`, `popup.js`, `popup.css`, `icon-16.png`, `icon-48.png`, `icon-128.png`).
- Validates MV3 schema, version format, icon/script references, and description length (<= 132 chars).
- **Strips `"key"` from the packaged `manifest.json`** (see Section 2 below).
- Uses fixed DOS timestamps and sorted entries so repeated builds produce identical SHA-256 digests on macOS, Linux, and Windows.

---

## 2. How the Chrome Web Store Extension ID Relates to `manifest.json`'s `"key"`

- **Unpacked / Developer Mode installs** use the RSA-2048 public `"key"` pinned in `extensions/chrome/manifest.json`, which always produces the deterministic extension ID:
  - `eniemklcapmpgpcfhakjkaphfnbhamol` (`DURANGO_CHROME_UNPACKED_EXTENSION_ID`).
- **First-time Chrome Web Store uploads cannot supply a custom `"key"`:** Google rejects a new-item zip containing `"key"`, generates its own signing key pair on Google's servers, and assigns a **new** 32-character Chrome Web Store extension ID.
- **How Durango Code handles both seamlessly:**
  1. `scripts/package-chrome-extension.mjs` strips `"key"` from the store zip while leaving `extensions/chrome/manifest.json` intact for local unpacked loads.
  2. `src/shared/chrome-extension-config.js` holds `DURANGO_CHROME_WEB_STORE_EXTENSION_ID` (initially `''`) alongside `DURANGO_CHROME_UNPACKED_EXTENSION_ID`.
  3. Once you upload the zip to the Chrome Web Store Developer Dashboard and receive the Web Store ID, paste that 32-character ID into `DURANGO_CHROME_WEB_STORE_EXTENSION_ID` in `code/src/shared/chrome-extension-config.js`.
  4. Immediately after setting that one constant:
     - Durango Code's auto-installed Native Messaging host manifest (`com.complexia.orion.chrome_bridge`) authorizes **both** the Chrome Web Store ID and the legacy unpacked ID in `allowed_origins`.
     - Durango Code's loopback WebSocket bridge (`src/main/browser/ws-transport.js`) accepts **both** IDs.
     - Settings → Computer Use → Browser use automatically replaces the Load-unpacked instructions with a one-click **Add from Chrome Web Store** button (while keeping an unpacked fallback link).
     - Existing users who loaded the unpacked extension keep working without interruption.
  5. *(Optional later cleanup)*: After publishing, you can open **Package → View public key** in the Chrome Web Store Developer Dashboard and copy that public key into `extensions/chrome/manifest.json` so future unpacked loads also use the Web Store ID. Keep `DURANGO_CHROME_UNPACKED_EXTENSION_ID` in `allowed_origins` for transition compatibility.

---

## 3. Store Listing Draft

### Title (<= 45 characters)
`Durango Code Browser Bridge` *(27 characters)*

### Summary / Short Description (<= 132 characters)
`Connects your signed-in Chrome to Durango Code agents with tab isolation and one-click take over.` *(97 characters)*

### Detailed Description
```text
Durango Code Browser Bridge connects your signed-in Chromium browser (Chrome, Brave, Edge, Arc, or Chromium) to the Durango Code desktop app running locally on your computer.

Use your existing signed-in sessions for dashboards, docs, email, and developer consoles without re-logging into a separate browser—while keeping full visibility and control over what agents can touch.

Key features:
• Isolated "Durango" tab group: Agent-opened tabs are placed in a dedicated blue "Durango" tab group so they stay clearly separated from your personal tabs.
• Personal tabs stay read-only by default: Existing tabs are never modified unless you explicitly click "Let agent use this tab" in the extension popup.
• One-click Take over & Hand back: Pause an agent on any tab at any time, take over directly, and hand control back when you're ready.
• Flow recording (Playbooks): Optionally record repetitive browser flows from the popup and save them locally in Durango Code.
• 100% local communication: Connects strictly to your local Durango Code desktop app over Chrome Native Messaging and an authenticated loopback WebSocket (127.0.0.1). No external servers, no telemetry, and no third-party data sharing.

Requirements:
• Requires the Durango Code desktop application (open source, MIT licensed) installed and running locally on macOS, Windows, or Linux.
```

### Category & Language
- **Category:** Developer Tools
- **Language:** English

### Visual Assets Needed in Dashboard
- **Store icon (128×128 PNG):** Ready at `code/extensions/chrome/icon-128.png`.
- **Screenshots (1280×800 or 640×400 PNG/JPEG, at least 1 required):** Capture 1–2 clean screenshots showing:
  1. The extension popup displaying "Connected to Durango Code", active tab controls ("Let agent use this tab" / "Take over"), and an isolated blue "Durango" tab group.
  2. Durango Code Settings → Browser use showing the connected checklist.
- **Small promo tile (440×280 PNG, optional for unlisted; recommended before switching to Public).**

### Support & Links
- **Official website / Homepage URL:** `https://durango.sh` (or the public GitHub repository URL `https://github.com/Complexia/durango-code`)
- **Support URL:** `https://github.com/Complexia/durango-code/issues`
- **Privacy Policy URL:** Host the Privacy Policy from Section 6 at a public URL (e.g., `https://durango.sh/privacy` or a dedicated privacy page in the public repo).

---

## 4. Single Purpose Description (Privacy Practices Tab)

```text
Connects a user's local Chromium browser to the local Durango Code desktop application so coding agents can inspect and automate isolated agent tabs (or tabs explicitly shared by the user) with one-click user takeover.
```

---

## 5. Permission Justifications (Privacy Practices Tab)

Copy each justification into the corresponding permission field in the Chrome Web Store Developer Dashboard.

### `debugger`
```text
Required to inspect and automate isolated agent tabs (or tabs explicitly shared by the user) on behalf of the local Durango Code desktop application via Chrome DevTools Protocol (CDP).

Why content scripts are insufficient:
- Agents need full accessibility trees (Accessibility.getFullAXTree) across cross-origin iframes (Target.setAutoAttach) to locate interactive elements reliably without injecting persistent scripts into every site.
- Agents need trusted browser-level input dispatch (Input.dispatchMouseEvent, Input.dispatchKeyEvent), file input selection (DOM.setFileInputFiles), JavaScript dialog handling (Page.handleJavaScriptDialog), full-page/region screenshots (Page.captureScreenshot), and console/network debugging telemetry (Runtime/Log/Network domains) for developer workflows.

User control and strict scoping:
- The extension attaches chrome.debugger lazily and ONLY to tabs created by Durango Code agents (grouped in the "Durango" tab group) or tabs the user explicitly shares via the "Let agent use this tab" / "Record Flow" popup buttons.
- Personal unshared tabs are never attached to automatically.
- Chrome displays its native debugging infobar whenever attached, and the user can click "Take over" or "Stop sharing" in the popup (or Chrome's Cancel button) to detach immediately.
- Debugger sessions also detach automatically on idle timeout or when Durango Code disconnects.
- All CDP traffic stays strictly local between the browser and the user's running Durango Code desktop app; no data is ever sent to remote servers.
```

### `tabs`
```text
Required to create, navigate, focus, and close isolated agent tabs, display open agent tabs and the active tab in the extension popup, track tab lifecycle/navigation events, and capture visible tab screenshots (chrome.tabs.captureVisibleTab) for agent-controlled tabs. Existing user tabs are never modified unless explicitly shared by the user.
```

### `tabGroups`
```text
Required to organize all agent-created tabs into a visually distinct blue "Durango" tab group so users can immediately distinguish agent-controlled tabs from their own tabs.
```

### `activeTab`
```text
Required so that when the user clicks the extension toolbar icon and explicitly chooses "Let agent use this tab", "Take over", or "Record Flow", the extension can identify and act on the currently active tab without requesting broad host permissions.
```

### `alarms`
```text
Required to run a lightweight periodic keep-alive alarm (every 30 seconds) so the Manifest V3 service worker can detect when the local Durango Code desktop app starts or restarts and re-establish the local Native Messaging bridge automatically.
```

### `storage`
```text
Required to store a randomly generated local profile identifier in chrome.storage.local (to safely distinguish browser profiles across reconnects) and to preserve transient agent-tab ownership, sharing state, and active flow-recording state in chrome.storage.session across Manifest V3 service worker restarts. Nothing is synced to cloud storage or sent externally.
```

### `nativeMessaging`
```text
Required to communicate with the local Durango Code desktop application via Chrome's Native Messaging host (com.complexia.orion.chrome_bridge). The extension has no cloud backend; Native Messaging is its sole bootstrap channel to the user's local desktop app (and exchanges an ephemeral token for a loopback-only 127.0.0.1 WebSocket used for large screenshots and accessibility trees that exceed Native Messaging's 1 MiB message cap).
```

### Host Permissions & Remote Code
- **Host permissions:** None (`manifest.json` requests no `<all_urls>` or domain host permissions).
- **Are you using remote code?** Select **No, I am not using Remote code**. All executable JavaScript (`background.js`, `popup.js`) is bundled locally inside the extension package.

---

## 6. Privacy & Data-Use Statement

### Chrome Web Store Data Usage Questionnaire
- **Does the extension collect or transmit user data to developer or third-party servers?** **No.**
  - Note for reviewers: While the extension locally reads page content, tab titles/URLs, screenshots, console logs, and network responses on agent-owned or user-shared tabs so the user's **local** Durango Code desktop application can assist them, **all processing happens strictly on the user's local machine** via Native Messaging and a loopback-only (`127.0.0.1`) authenticated WebSocket. The extension itself makes zero outbound network requests to any external server, collects zero analytics or telemetry, and shares zero data with the developer or third parties.
  - *(When checking CWS "What user data do you plan to collect?" boxes: because the extension processes website content and browsing activity locally when explicitly directed by the user through their local desktop app, be transparent in the Privacy Policy and reviewer notes that this data stays on-device between the browser and the local desktop app and is never collected by the developer.)*
- **Certifications (check all 3 Limited Use declarations):**
  - I do not sell or transfer user data to third parties, outside of the approved use cases.
  - I do not use or transfer user data for purposes that are unrelated to the item's single purpose.
  - I do not use or transfer user data to determine creditworthiness or for lending purposes.

### Privacy Policy Draft (ready to publish at your Privacy Policy URL)

```markdown
# Privacy Policy — Durango Code Browser Bridge

Effective date: [Insert Date]

Durango Code Browser Bridge is a local companion Chrome extension for the Durango Code desktop application.

## 1. Local-Only Architecture
Durango Code Browser Bridge communicates exclusively with the Durango Code desktop application running on your own computer via Chrome Native Messaging (`com.complexia.orion.chrome_bridge`) and an authenticated loopback-only (`127.0.0.1`) WebSocket. The extension makes no external network requests, operates no backend servers, and includes no analytics, tracking, or telemetry.

## 2. Data Accessed Locally
When connected to your local Durango Code desktop app, the extension accesses only what is needed to fulfill browser actions you initiate:
- **Tab metadata (titles, URLs, tab/window IDs):** Used to manage isolated agent tabs in the "Durango" tab group and display status in the extension popup.
- **Page content, accessibility trees, screenshots, console logs, and network responses:** Accessed via `chrome.debugger` only on tabs created by Durango Code agents or tabs you explicitly share using "Let agent use this tab" or "Record Flow". Sensitive form values such as passwords are excluded from saved playbooks.
- **Local extension state (`chrome.storage`):** Stores a random local profile identifier and transient tab-ownership state on your device so state survives service worker restarts.

## 3. Data Sharing & Retention
- **No developer collection:** We do not collect, transmit, store, sell, or share any browsing history, page content, credentials, cookies, or personal information on external servers.
- **User control:** Any data sent from the extension goes solely to the Durango Code desktop app running locally on your machine, where it is subject to the AI model provider you choose to use in Durango Code.
- **Immediate revoke:** You can stop agent access to any tab at any time via "Take over" or "Stop sharing" in the extension popup, or uninstall the extension to remove all local extension storage immediately.

## 4. Contact
Questions or privacy requests: [Insert support email / GitHub Issues URL]
```

---

## 7. Reviewer Notes (Optional Test Instructions Field in Dashboard)

Paste this into the reviewer notes when submitting so manual `debugger` review goes smoothly:

```text
Durango Code Browser Bridge is an open-source (MIT) local companion extension for the Durango Code desktop application.

1. Without the desktop app running: clicking the toolbar icon shows "Durango Code not running" with a Reconnect button. No debugger is attached to any tab and no network requests are made.
2. With Durango Code desktop installed (which automatically registers the `com.complexia.orion.chrome_bridge` Native Messaging host on launch): the extension connects locally over Native Messaging + authenticated 127.0.0.1 WebSocket and shows "Connected to Durango Code".
3. Agent-opened tabs appear in a blue "Durango" tab group and support 1-click "Take over" / "Hand back" from the popup. Existing user tabs remain read-only until the user explicitly clicks "Let agent use this tab".
4. Source code is publicly inspectable at https://github.com/Complexia/durango-code (directory: extensions/chrome/).
```

---

## 8. Step-by-Step Publishing Checklist (For the Maintainer)

1. **Build the store zip:**
   ```bash
   cd code && bun run package:chrome-extension
   ```
   Upload file: `code/dist/durango-chrome-extension-v1.2.4.zip` (note: `"key"` is already stripped).
2. **Register/sign in** to the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole/) (one-time $5 Google developer registration fee if not already registered).
3. Click **+ New item** and upload `code/dist/durango-chrome-extension-v1.2.4.zip`.
4. **Copy the new Extension ID** shown in the dashboard URL / Package tab (32 lowercase letters `a`–`p`).
5. Fill out **Store Listing** (Section 3 above), upload `code/extensions/chrome/icon-128.png` and 1–2 screenshots (1280×800), and fill out **Privacy practices** (Sections 4–6 above) plus reviewer notes (Section 7).
6. In **Distribution**, set **Visibility → Unlisted** (anyone with the direct link from Durango Code can install in 1 click; not shown in public store search) and click **Submit for review**. *(Expect a few days for manual review because of the `debugger` permission.)*
7. **Wire the Extension ID into Durango Code:**
   - Open `code/src/shared/chrome-extension-config.js` and set:
     ```js
     export const DURANGO_CHROME_WEB_STORE_EXTENSION_ID = '<paste-32-char-id-here>';
     ```
   - Ship the desktop update. Durango Code will automatically refresh users' Native Messaging host `allowed_origins` on launch to accept both the new Web Store ID and the existing unpacked ID, and Settings → Browser use will automatically display the **Add from Chrome Web Store** button.
