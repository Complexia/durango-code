// Built-in browser: URL policy, ownership, snapshot refs and format, settings
// migration, the tool definitions shared by Claude and the bridge shim, and
// an end-to-end run of the browser_* tools against real WebContentsViews in a
// hidden window, driven through runBrowserTool and through the bridge shim.
//
//   node scripts/run-electron-test.mjs scripts/test-builtin-browser.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, WebContentsView, dialog } from 'electron';
import { z } from 'zod';

import {
  checkBrowserUrl,
  checkTabAccess,
  checkTabLimits,
  createRefState,
  beginRefGeneration,
  invalidateRefs,
  normalizeBrowserUrl,
  resolveRef,
  ownerKeyFor,
  MAX_TABS_PER_OWNER,
  MAX_TABS_TOTAL,
} from '../src/main/browser/policy.js';
import { buildSnapshot, clampSnapshotMaxChars } from '../src/main/browser/snapshot.js';
import { parseKeyCombo } from '../src/main/browser/actions.js';
import {
  BROWSER_TOOLS,
  BROWSER_TOOL_NAMES,
  READ_ONLY_BROWSER_TOOL_NAMES,
  browserModeFor,
  claudeBrowserSetting,
  builtinBrowserTips,
  hasBuiltinBrowser,
  looksLikeSignIn,
  signInHint,
  signedInBrowserFor,
  runBrowserTool,
  setBrowserManager,
  disposeBrowserReplAll,
} from '../src/main/browser-tools.js';
import { createBrowserManager } from '../src/main/browser/manager.js';
import { saveSecretRef } from '../src/main/secret-requests.js';
import { canRouteGuestDialogs } from '../src/main/browser/guest-dialogs.js';
import { moveHeldDownload, reserveDownloadPath } from '../src/main/browser/security.js';
import { claudeSdkOptionsForInput, createOrionMcpServer, CLAUDE_BROWSER_AGENT_ARG, claudeBrowserAgentHooks } from '../src/main/claude-driver.js';
import { commandForModel } from '../src/main/command-for-model.js';
import { codexBrowserOptionsForIntegration } from '../src/main/codex-browser-integration.js';
import { handleMcpBridgeConnection, mcpBridgeSessions } from '../src/main/mcp-bridge.js';
import { BROWSER_READ_TOOL_NAMES, isPreapprovedOrionTool } from '../src/main/thread-reader-routing.js';
import shimSource from '../src/mcp-bridge-shim.cjs?raw';

// BB_DEBUG=<file> traces each tool call there (stdout can be lost on a timeout).
const trace = (...parts) => {
  if (process.env.BB_DEBUG) appendFileSync(process.env.BB_DEBUG, `${parts.join(' ')}\n`);
};
// Electron emits 'ready' only after the main module finishes evaluating, so
// the body must not hold module evaluation with a top-level await.
const testRoot = path.join(os.tmpdir(), `orion-builtin-browser-${process.pid}`);
app.setPath('userData', path.join(testRoot, 'userData'));
// Prevent window.destroy() inside finally from triggering Electron's default
// app.quit() with exit code 0 before the outer catch records process.exitCode.
app.on('window-all-closed', (event) => event.preventDefault());

const main = async () => {
try {
  await fs.mkdir(testRoot, { recursive: true });
  // ---- URL policy ---------------------------------------------------------------
  assert.equal(normalizeBrowserUrl('localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeBrowserUrl('127.0.0.1:8080/x'), 'http://127.0.0.1:8080/x');
  assert.equal(normalizeBrowserUrl('example.com'), 'https://example.com');
  assert.equal(normalizeBrowserUrl(''), 'about:blank');
  assert.equal(normalizeBrowserUrl('/tmp/x.html'), 'file:///tmp/x.html');
  assert.equal(normalizeBrowserUrl('about:blank'), 'about:blank');
  assert.equal(checkBrowserUrl('https://example.com').ok, true);
  assert.equal(checkBrowserUrl('http://localhost:3000').ok, true);
  assert.equal(checkBrowserUrl('about:blank').ok, true);
  assert.equal(checkBrowserUrl('javascript:alert(1)').ok, false);
  assert.equal(checkBrowserUrl('chrome://settings').ok, false);
  assert.equal(checkBrowserUrl('devtools://devtools/bundled/inspector.html').ok, false);
  assert.equal(checkBrowserUrl('vscode://file/x').ok, false);
  assert.equal(checkBrowserUrl('data:text/html,hi').ok, false, 'top-level data: is blocked');
  assert.equal(checkBrowserUrl('data:text/html,hi', { topLevel: false }).ok, true, 'subframe data: is fine');
  assert.equal(checkBrowserUrl('file:///etc/passwd', { projectPath: '/Users/me/app' }).ok, false);
  assert.equal(checkBrowserUrl('file:///Users/me/app/index.html', { projectPath: '/Users/me/app' }).ok, true);
  assert.equal(checkBrowserUrl('file:///Users/me/app-evil/x.html', { projectPath: '/Users/me/app' }).ok, false, 'sibling prefix is outside');
  assert.equal(checkBrowserUrl('file:///Users/me/app/../x.html', { projectPath: '/Users/me/app' }).ok, false);
  assert.equal(checkBrowserUrl('file:///Users/me/app/index.html').ok, false, 'no project: no file:');
  assert.match(checkBrowserUrl('not a url').reason, /not a valid URL/);
  // Full access (or the user's own tabs): file: anywhere, data: and javascript: too.
  const full = { projectPath: '/Users/me/app', fullAccess: true };
  assert.equal(checkBrowserUrl('file:///etc/hosts', full).ok, true);
  assert.equal(checkBrowserUrl('file:///Users/me/other/x.html', { fullAccess: true }).ok, true, 'no project needed');
  assert.equal(checkBrowserUrl('data:text/html,hi', full).ok, true);
  assert.equal(checkBrowserUrl('javascript:void 0', full).ok, true);
  assert.equal(checkBrowserUrl('chrome://settings', full).ok, false, 'chrome: still unavailable');
  assert.equal(checkBrowserUrl('vscode://file/x', full).ok, false, 'no handing off to other apps');

  // file: URL symlink canonicalization prevents escaping the project directory.
  {
    const symProj = path.join(testRoot, 'sym-project');
    const symOutside = path.join(testRoot, 'sym-outside');
    await fs.mkdir(symProj, { recursive: true });
    await fs.mkdir(symOutside, { recursive: true });
    await fs.writeFile(path.join(symProj, 'ok.html'), '<p>ok</p>');
    await fs.writeFile(path.join(symOutside, 'secret.html'), '<p>secret</p>');
    const escapeLink = path.join(symProj, 'escape.html');
    const brokenEscape = path.join(symProj, 'broken-escape.html');
    const internalLink = path.join(symProj, 'internal.html');
    await fs.symlink(path.join(symOutside, 'secret.html'), escapeLink);
    await fs.symlink(path.join(symOutside, 'missing.html'), brokenEscape);
    await fs.symlink(path.join(symProj, 'ok.html'), internalLink);
    assert.equal(
      checkBrowserUrl(`file://${escapeLink}`, { projectPath: symProj }).ok,
      false,
      'symlink inside project pointing outside is blocked'
    );
    assert.equal(
      checkBrowserUrl(`file://${brokenEscape}`, { projectPath: symProj }).ok,
      false,
      'broken symlink inside project pointing outside is blocked'
    );
    assert.equal(
      checkBrowserUrl(`file://${internalLink}`, { projectPath: symProj }).ok,
      true,
      'symlink staying inside project is allowed'
    );
  }

  // ---- Ownership ------------------------------------------------------------------
  const parents = new Map([['child', 'parent'], ['grandchild', 'child']]);
  const agentTab = { id: 't1', ownerKey: 'parent', threadId: 'parent', controller: 'agent' };
  assert.equal(ownerKeyFor({ threadId: 'a' }), 'a');
  assert.equal(ownerKeyFor({ threadId: 'a', agentId: 'x' }), 'a:x');
  assert.equal(checkTabAccess(agentTab, { threadId: 'parent' }, { mutating: true, parents }).ok, true);
  assert.equal(checkTabAccess(agentTab, { threadId: 'child' }, { mutating: false, parents }).ok, true, 'subagent threads read the family');
  assert.equal(checkTabAccess(agentTab, { threadId: 'grandchild' }, { mutating: false, parents }).ok, true);
  assert.match(checkTabAccess(agentTab, { threadId: 'child' }, { mutating: true, parents }).reason, /another agent of this thread/);
  assert.match(checkTabAccess(agentTab, { threadId: 'stranger' }, { mutating: false, parents }).reason, /another Durango Code thread/);
  assert.match(checkTabAccess(agentTab, { threadId: 'parent', agentId: 'sub1' }, { mutating: true, parents }).reason, /another agent of this thread/);
  assert.equal(
    checkTabAccess({ ...agentTab, ownerKey: 'parent:sub1' }, { threadId: 'parent', agentId: 'sub1' }, { mutating: true, parents }).ok,
    true,
    'a Claude Task subagent owns its own tabs'
  );
  assert.equal(
    checkTabAccess({ ...agentTab, controller: 'user' }, { threadId: 'parent' }, { mutating: true, parents }).reason,
    'The user is controlling tab t1; wait or ask them.'
  );
  assert.equal(checkTabAccess({ ...agentTab, controller: 'user' }, { threadId: 'parent' }, { mutating: false, parents }).ok, true, 'reads still work while the user drives');
  const userTab = { id: 't9', ownerKey: 'user', threadId: null, controller: 'user' };
  assert.match(checkTabAccess(userTab, { threadId: 'parent' }, { mutating: false, parents }).reason, /Let agent use/);
  const many = Array.from({ length: MAX_TABS_PER_OWNER }, (_, index) => ({ id: `t${index}`, ownerKey: 'a' }));
  assert.equal(checkTabLimits(many, 'a').ok, false);
  assert.equal(checkTabLimits(many, 'b').ok, true);
  assert.equal(checkTabLimits(Array.from({ length: MAX_TABS_TOTAL }, () => ({ ownerKey: 'x' })), 'user').ok, false);

  // ---- Refs -------------------------------------------------------------------------
  const refs = createRefState();
  assert.match(resolveRef(refs, 'e1').reason, /Take a browser_snapshot first/);
  const allocate = beginRefGeneration(refs);
  assert.equal(allocate(101), 'e1');
  assert.equal(allocate(102), 'e2');
  assert.deepEqual(resolveRef(refs, 'e2'), { ok: true, backendNodeId: 102 });
  assert.deepEqual(resolveRef(refs, '[ref=e1]'), { ok: true, backendNodeId: 101 });
  const allocate2 = beginRefGeneration(refs);
  assert.equal(allocate2(101), 'e3', 'refs keep counting across snapshots');
  assert.match(resolveRef(refs, 'e1').reason, /stale: it came from an older snapshot/);
  assert.match(resolveRef(refs, 'e99').reason, /not in the latest snapshot/);
  assert.match(resolveRef(refs, 'button').reason, /not a snapshot ref/);
  invalidateRefs(refs, 'navigation');
  assert.match(resolveRef(refs, 'e3').reason, /the page navigated since that snapshot/);
  // Stable same-document refs: preserveExisting keeps existing node refs intact while allocating new ones,
  // and post-navigation snapshots still report pre-navigation refs as navigated-stale.
  const allocatePostNav = beginRefGeneration(refs, { preserveExisting: true });
  const postNavRef = allocatePostNav(201);
  assert.equal(postNavRef, 'e4');
  assert.match(resolveRef(refs, 'e3').reason, /the page navigated since that snapshot/, 'navigatedBefore watermark survives subsequent snapshot');
  const allocateSameDoc = beginRefGeneration(refs, { preserveExisting: true });
  assert.equal(allocateSameDoc(201), 'e4', 'same-document node preserves its ref');
  assert.equal(allocateSameDoc(202), 'e5', 'new node gets fresh monotonic ref');
  assert.deepEqual(resolveRef(refs, 'e4'), { ok: true, backendNodeId: 201 });
  assert.deepEqual(resolveRef(refs, 'e5'), { ok: true, backendNodeId: 202 });

  // ---- Snapshot format ----------------------------------------------------------------
  const ax = (nodeId, role, name, extra = {}) => ({
    nodeId: String(nodeId),
    role: { type: 'role', value: role },
    ...(name !== undefined ? { name: { type: 'computedString', value: name } } : {}),
    ...extra,
  });
  const fixture = [
    ax(1, 'RootWebArea', 'Sign in', { childIds: ['2', '3', '4', '5', '6', '9', '11'], backendDOMNodeId: 1 }),
    ax(2, 'heading', 'Welcome back', { parentId: '1', childIds: ['20'], backendDOMNodeId: 2, properties: [{ name: 'level', value: { type: 'integer', value: 1 } }] }),
    ax(20, 'StaticText', 'Welcome back', { parentId: '2' }),
    ax(3, 'generic', '', { parentId: '1', childIds: ['30', '31'], backendDOMNodeId: 3 }),
    ax(30, 'StaticText', 'Use your', { parentId: '3' }),
    ax(31, 'StaticText', 'work email.', { parentId: '3' }),
    ax(4, 'textbox', 'Email', {
      parentId: '1', backendDOMNodeId: 4, value: { type: 'string', value: 'me@x.dev' },
      properties: [{ name: 'focused', value: { type: 'boolean', value: true } }, { name: 'required', value: { type: 'boolean', value: true } }],
    }),
    ax(5, 'textbox', 'Password', { parentId: '1', backendDOMNodeId: 5, value: { type: 'string', value: 'hunter2' } }),
    ax(6, 'generic', '', { parentId: '1', ignored: true, childIds: ['7'] }),
    ax(7, 'checkbox', 'Remember me', { parentId: '6', backendDOMNodeId: 7, properties: [{ name: 'checked', value: { type: 'tristate', value: 'true' } }] }),
    ax(9, 'button', 'Continue', { parentId: '1', childIds: ['10'], backendDOMNodeId: 9, properties: [{ name: 'disabled', value: { type: 'boolean', value: true } }] }),
    ax(10, 'StaticText', 'Continue', { parentId: '9' }),
    ax(11, 'Iframe', '', { parentId: '1', backendDOMNodeId: 11 }),
  ];
  const frameNodes = [
    ax(1, 'RootWebArea', 'Captcha', { childIds: ['2'], backendDOMNodeId: 50 }),
    ax(2, 'link', 'Help', { parentId: '1', backendDOMNodeId: 51 }),
  ];
  const snapshotRefs = createRefState();
  const snapshot = buildSnapshot({
    tabId: 't2',
    url: 'https://x.dev/login',
    title: 'Sign in',
    nodes: fixture,
    frames: new Map([[11, frameNodes]]),
    maskedNodeIds: new Set([5]),
    allocateRef: beginRefGeneration(snapshotRefs),
  });
  assert.equal(
    snapshot.text,
    [
      'Tab t2 · https://x.dev/login · "Sign in"',
      '- heading "Welcome back" [ref=e1] [level=1]',
      '- text "Use your work email."',
      '- textbox "Email" [ref=e2] [focused] [required] [value="me@x.dev"]',
      '- textbox "Password" [ref=e3] [value="••••••"]',
      '- checkbox "Remember me" [ref=e4] [checked]',
      '- button "Continue" [ref=e5] [disabled]',
      '- Iframe [ref=e6]',
      '  - link "Help" [ref=e7]',
    ].join('\n')
  );
  assert.doesNotMatch(snapshot.text, /hunter2/, 'password values are masked');
  assert.deepEqual(resolveRef(snapshotRefs, 'e5'), { ok: true, backendNodeId: 9 });
  // Truncation keeps whole lines and says how many were cut.
  const long = [ax(1, 'RootWebArea', 'Long', { childIds: Array.from({ length: 400 }, (_, i) => String(i + 2)) })];
  for (let index = 0; index < 400; index += 1) long.push(ax(index + 2, 'link', `Link number ${index} with some padding text`, { parentId: '1', backendDOMNodeId: 1000 + index }));
  const truncated = buildSnapshot({ tabId: 't1', url: 'u', title: 't', nodes: long, allocateRef: beginRefGeneration(createRefState()), maxChars: 2000 });
  assert.ok(truncated.text.length <= 2000 + 120);
  assert.ok(truncated.truncatedLines > 300);
  assert.match(truncated.text, /… \d+ more lines \(browser_snapshot cursor="/);
  assert.equal(clampSnapshotMaxChars(10), 400);
  assert.equal(clampSnapshotMaxChars(1e9), 60000);
  assert.equal(clampSnapshotMaxChars(undefined), 20000);

  // ---- Keys ---------------------------------------------------------------------------------
  assert.deepEqual(parseKeyCombo('Enter'), { keyCode: 'Return', modifiers: [], char: '\r' });
  assert.deepEqual(parseKeyCombo('Control+a'), { keyCode: 'a', modifiers: ['control'], char: null });
  assert.deepEqual(parseKeyCombo('Shift+ArrowDown'), { keyCode: 'Down', modifiers: ['shift'], char: null });
  assert.deepEqual(parseKeyCombo('Meta++'), { keyCode: '+', modifiers: ['meta'], char: null });
  assert.throws(() => parseKeyCombo('Hyper+x'), /Unknown modifier/);
  assert.throws(() => parseKeyCombo('Banana'), /Unknown key/);

  // ---- Settings migration / modes -----------------------------------------------------------------
  assert.equal(claudeBrowserSetting({}), 'builtin', 'built-in browser is the default');
  assert.equal(claudeBrowserSetting({ chrome: true }), 'chrome', 'legacy chrome:true keeps Claude in Chrome');
  assert.equal(claudeBrowserSetting({ chrome: false }), 'builtin');
  assert.equal(claudeBrowserSetting({ chrome: true, browser: 'off' }), 'off', 'the new setting wins');
  assert.equal(browserModeFor('claude', { chrome: true }, 'read-only'), 'builtin', 'no Claude in Chrome in Read only, built-in reads stay');
  assert.equal(browserModeFor('codex', { browserUseMode: 'extension' }, 'read-only'), 'builtin', 'no signed-in Chrome for Codex in Read only');
  // Your Chrome adds to the built-in browser instead of replacing it.
  for (const mode of ['builtin', 'chrome', 'external']) assert.equal(hasBuiltinBrowser(mode), true, `${mode} lists browser_* tools`);
  assert.equal(hasBuiltinBrowser('off'), false);
  assert.equal(signedInBrowserFor('builtin'), null);
  assert.match(signedInBrowserFor('chrome'), /mcp__claude-in-chrome__/);
  assert.match(signedInBrowserFor('external'), /environment note/);
  // A sign-in page can still direct the agent to the connected browser.
  assert.match(builtinBrowserTips(signedInBrowserFor('chrome')), /sign-in page[\s\S]*mcp__claude-in-chrome__[\s\S]*Never ask the user to sign in inside the built-in browser/);
  assert.match(builtinBrowserTips(null), /cannot reach the user's signed-in Chrome[\s\S]*request_user_action to sign in to that site in the built-in browser panel \(Take over/);
  assert.match(builtinBrowserTips(null), /sign in yourself if you have the credentials/);
  for (const tips of [builtinBrowserTips(null), builtinBrowserTips(signedInBrowserFor('chrome'))]) {
    assert.doesNotMatch(tips, /do not type|never type|secrets/i, 'no Durango-side limits on what the agent may type');
  }
  assert.doesNotMatch(signInHint(null), /never type/i);
  // Sign-in pages get a hint pointing at the user's Chrome.
  for (const url of [
    'https://dash.cloudflare.com/login',
    'https://dash.cloudflare.com/login?redirect_uri=x',
    'https://accounts.google.com/v3/signin/identifier',
    'https://github.com/login',
    'https://railway.com/login',
    'https://vercel.com/signin',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    'https://example.com/oauth/authorize?client_id=1',
    'https://example.com/users/sign-in',
    'https://github.com/session/new',
  ]) assert.equal(looksLikeSignIn(url), true, url);
  for (const url of [
    'http://localhost:3000/',
    'https://dash.cloudflare.com/abc/workers',
    'https://example.com/blog/login-tips-for-teams',
    'https://example.com/author/jane',
    'https://example.com/',
    'about:blank',
  ]) assert.equal(looksLikeSignIn(url), false, url);
  assert.equal(looksLikeSignIn('http://localhost:3000/', '- textbox "Password" [ref=e4]'), true, 'a password field counts');
  assert.equal(looksLikeSignIn('https://durango.sh/', 'Tab t1 · https://durango.sh/\n  - button "Sign in" [ref=e3]\n  - text "No chats yet"'), true, 'signed out of an app without a login URL');
  assert.equal(looksLikeSignIn('https://example.com/', '  - link "Log in" [ref=e2]'), true);
  assert.equal(looksLikeSignIn('https://example.com/', '  - button "Continue with Google" [ref=e9]'), true);
  assert.equal(looksLikeSignIn('https://example.com/', '  - heading "How to sign in faster"\n  - link "Sign in tips for teams" [ref=e2]'), false, 'only a control named just sign in');
  assert.equal(looksLikeSignIn('https://example.com/', '  - button "Sign out" [ref=e2]'), false, 'signed in');
  assert.match(signInHint(signedInBrowserFor('chrome')), /asks for a sign-in[\s\S]*mcp__claude-in-chrome__[\s\S]*Do not ask the user to sign in here/);
  assert.match(signInHint(null), /request_user_action to sign in to that site in the built-in browser panel[\s\S]*take a new snapshot and continue/);
  assert.doesNotMatch(signInHint(signedInBrowserFor('chrome')), /built-in browser panel \(Take over/, 'with Chrome, no sign-in to the built-in browser');
  assert.equal(browserModeFor('claude', {}, 'read-only'), 'builtin', 'Read only keeps read access to the built-in browser');
  assert.equal(browserModeFor('codex', {}, 'full-access'), 'builtin');
  assert.equal(browserModeFor('codex', { browserUseMode: 'disabled' }, 'full-access'), 'off');
  assert.equal(browserModeFor('codex', { browserUseMode: 'extension' }, 'full-access'), 'external');
  assert.equal(browserModeFor('codex', { browserUseMode: 'mcp' }, 'full-access'), 'external');
  assert.equal(browserModeFor('codex', { browserControl: true, browserAutoConnect: true }, 'full-access'), 'external', 'legacy signed-in Chrome opt-in kept');
  assert.equal(browserModeFor('grok', {}, 'full-access'), 'builtin');
  assert.equal(browserModeFor('kimi', { browser: 'off' }, 'full-access'), 'off');
  assert.equal(
    browserModeFor('codex', codexBrowserOptionsForIntegration({ browserUseMode: 'extension' }, { ready: false }), 'full-access'),
    'external',
    'an unverified Codex extension stays the choice (the probe is advisory; built-in covers login-free pages)'
  );
  assert.equal(
    codexBrowserOptionsForIntegration({ browserUseMode: 'extension' }, { ready: false, builtinAvailable: false }).browserUseMode,
    'mcp',
    'without the bridge an unverified extension keeps the separate-profile fallback'
  );
  const claudeModel = { id: 'claude:x', providerId: 'claude', slug: 'claude-x' };
  const legacyChrome = claudeSdkOptionsForInput(claudeModel, { accessMode: 'workspace-write', providerOptions: { chrome: true } });
  assert.equal(legacyChrome.browser, 'chrome');
  assert.ok('chrome' in legacyChrome.extraArgs, '--chrome only for Claude in Chrome');
  assert.equal(hasBuiltinBrowser(legacyChrome.browser), true, 'Claude in Chrome users keep the built-in browser too');
  assert.ok(legacyChrome.allowedTools.includes('mcp__claude-in-chrome'));
  const builtinClaude = claudeSdkOptionsForInput(claudeModel, { accessMode: 'workspace-write', providerOptions: {} });
  assert.equal(builtinClaude.browser, 'builtin');
  assert.equal('chrome' in builtinClaude.extraArgs, false);
  assert.equal(claudeSdkOptionsForInput(claudeModel, { providerOptions: { browser: 'off', chrome: true } }).browser, 'off');
  assert.ok(commandForModel(claudeModel, { prompt: 'p', projectPath: '/tmp', providerOptions: { chrome: true } }).includes('--chrome'));
  assert.ok(!commandForModel(claudeModel, { prompt: 'p', projectPath: '/tmp', providerOptions: {} }).includes('--chrome'));
  assert.ok(!commandForModel(claudeModel, { prompt: 'p', projectPath: '/tmp', providerOptions: { browser: 'builtin', chrome: true } }).includes('--chrome'));

  // Grok/Kimi/fx approve orion tools by name.
  assert.deepEqual([...BROWSER_READ_TOOL_NAMES], [...READ_ONLY_BROWSER_TOOL_NAMES]);
  assert.equal(isPreapprovedOrionTool('browser_click', 'workspace-write'), true);
  assert.equal(isPreapprovedOrionTool('browser_click', 'read-only'), false);
  assert.equal(isPreapprovedOrionTool('browser_snapshot', 'read-only'), true);

  // ---- One schema source: Claude's zod tools mirror BROWSER_TOOLS ---------------------------
  const registerFor = (session) => {
    const registered = [];
    createOrionMcpServer(
      {
        createSdkMcpServer: (config) => config,
        tool: (name, description, schema, handler, extra) => {
          registered.push({ name, description, schema, handler, extra });
          return { name };
        },
      },
      { z },
      { threadId: 'thread-a', projectPath: testRoot, sender: null, ...session }
    );
    return registered.filter((entry) => entry.name.startsWith('browser_'));
  };
  assert.equal(registerFor({ accessMode: 'full-access' }).length, 0, 'no browser tools unless the session uses the built-in browser');
  assert.deepEqual(
    registerFor({ accessMode: 'full-access', browserMode: 'chrome' }).map((entry) => entry.name),
    BROWSER_TOOL_NAMES,
    'Claude in Chrome sessions also get the built-in browser'
  );
  assert.equal(registerFor({ accessMode: 'full-access', browserMode: 'off' }).length, 0);
  const claudeBrowser = registerFor({ accessMode: 'full-access', browserMode: 'builtin' });
  assert.deepEqual(claudeBrowser.map((entry) => entry.name), BROWSER_TOOL_NAMES);
  for (const definition of BROWSER_TOOLS) {
    const entry = claudeBrowser.find((candidate) => candidate.name === definition.name);
    assert.equal(entry.description, definition.description);
    assert.deepEqual(
      Object.keys(entry.schema).sort(),
      [...Object.keys(definition.inputSchema.properties), CLAUDE_BROWSER_AGENT_ARG].sort(),
      `${definition.name} schema keys`
    );
    const parsed = z.object(entry.schema).safeParse({});
    assert.equal(parsed.success, (definition.inputSchema.required ?? []).length === 0, `${definition.name} required fields`);
    assert.equal(Boolean(entry.extra?.annotations?.readOnlyHint), Boolean(definition.readOnly));
  }
  assert.equal(z.object(claudeBrowser.find((e) => e.name === 'browser_snapshot').schema).safeParse({ max_chars: 10 }).success, false, 'bounds carry over');
  assert.deepEqual(
    registerFor({ accessMode: 'read-only', browserMode: 'builtin' }).map((entry) => entry.name),
    READ_ONLY_BROWSER_TOOL_NAMES
  );
  // The PreToolUse hook stamps a Task subagent's id into _agent.
  const [preToolUse] = claudeBrowserAgentHooks().PreToolUse;
  assert.equal(new RegExp(preToolUse.matcher).test('mcp__orion__browser_click'), true);
  assert.equal(new RegExp(preToolUse.matcher).test('mcp__orion__spawn_subagent'), false);
  assert.deepEqual(await preToolUse.hooks[0]({ tool_input: { ref: 'e1' } }), { continue: true });
  assert.deepEqual(
    (await preToolUse.hooks[0]({ agent_id: 'ag1', tool_input: { ref: 'e1' } })).hookSpecificOutput.updatedInput,
    { ref: 'e1', _agent: 'ag1' }
  );

  // ---- End to end: real tabs in a hidden window ----------------------------------------------------
  await app.whenReady();
  trace('ready');
  const pages = {
    '/': `<!doctype html><title>Form page</title>
      <h1>Hello browser</h1>
      <p id="status">idle</p>
      <form id="f" onsubmit="event.preventDefault(); document.getElementById('status').textContent = 'submitted:' + document.getElementById('email').value;">
        <label>Email <input id="email" name="email"></label>
        <label>Secret <input id="pw" type="password" value="hunter2"></label>
        <label>Plan <select id="plan"><option value="free">Free</option><option value="pro">Pro plan</option></select></label>
        <button type="button" id="b" onclick="document.getElementById('status').textContent = 'clicked'">Press me</button>
        <button type="submit">Send</button>
      </form>
      <button id="alerter" onclick="document.getElementById('status').textContent = confirm('Sure?') ? 'yes' : 'no'">Ask</button>
      <a href="/two">Go to two</a>
      <button id="later" onclick="setTimeout(() => document.getElementById('status').textContent = 'ready later', 300)">Later</button>
      <button id="opener" onclick="window.open('/two')">Popup</button>
      <div style="position:relative;height:40px"><button id="hidden-btn">Under</button><div style="position:absolute;inset:0;background:red">cover</div></div>
      <div id="custom-dd">
        <button type="button" id="tier-trigger" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="tier-list" onclick="const l=document.getElementById('tier-list'); const open=l.style.display==='none'; l.style.display=open?'block':'none'; this.setAttribute('aria-expanded', String(open));">Choose tier</button>
        <div id="tier-list" role="listbox" style="display:none">
          <div role="option" data-value="starter" onclick="document.getElementById('status').textContent='tier:starter'; document.getElementById('tier-list').style.display='none'; document.getElementById('tier-trigger').setAttribute('aria-expanded','false');">Starter Tier</div>
          <div role="option" data-value="scale" onclick="document.getElementById('status').textContent='tier:scale'; document.getElementById('tier-list').style.display='none'; document.getElementById('tier-trigger').setAttribute('aria-expanded','false');">Scale Tier</div>
        </div>
      </div>
      <button type="button" id="spa-modal-btn" onclick="const host=document.getElementById('spa-host'); host.setAttribute('aria-busy','true'); setTimeout(() => { host.removeAttribute('aria-busy'); host.innerHTML='<div role=dialog aria-modal=true><h2>Async Ready</h2><button type=button>Confirm Async</button></div>'; }, 120);">Open Async Modal</button>
      <div id="spa-host"></div>
      <script>document.getElementById('plan').addEventListener('change', (e) => document.getElementById('status').textContent = 'plan:' + e.target.value)</script>`,
    '/two': '<!doctype html><title>Page two</title><h1>Second page</h1>',
    '/boot-telemetry': `<!doctype html><title>Boot Telemetry</title><h1>Booted</h1>
      <script>console.log('boot-console-ready'); fetch('/api/boot-ping');</script>`,
    '/nav-submit': `<!doctype html><title>Submit Form</title>
      <form method="get" action="/nav-done">
        <label>Query <input id="q" name="q"></label>
        <button type="submit">Go</button>
      </form>`,
    '/nav-done': `<!doctype html><title>Submitted Page</title><h1>Submission complete</h1>`,
    '/editable': `<!doctype html><title>Editable</title>
      <div id="ce" role="textbox" aria-label="Notes" contenteditable="true">old draft</div>`,
    // Counts 10ms timer ticks: full rate while a hidden tab is awake, ~1/s once it sleeps.
    '/ticker': '<!doctype html><title>Ticker</title><script>window.ticks = 0; setInterval(() => { ticks += 1; }, 10);</script>',
    // Two frames in different renderer processes with a confirm() each: #fa on
    // the other origin (localhost, an out-of-process frame) and #fb on this one.
    '/frames': `<!doctype html><title>Frames</title>
      <script>window.log = []; addEventListener('message', (event) => log.push(event.data));</script>
      <iframe id="fa" src="FRAME_A_URL"></iframe><iframe id="fb" src="/frame-b"></iframe>`,
    '/frame-a': `<!doctype html><title>Frame A</title><script>
      addEventListener('message', (event) => { if (event.data === 'ask') parent.postMessage('A:' + confirm('Frame A?'), '*'); });
      parent.postMessage('A:ready', '*');</script>`,
    '/frame-b': `<!doctype html><title>Frame B</title><script>window.ask = () => parent.log.push('B:' + confirm('Frame B?'));</script>`,
    // Drag state kept from mousedown (which opens an alert) until mouseup.
    '/drag': `<!doctype html><title>Drag</title><style>body{margin:0}#handle{position:absolute;left:20px;top:20px;width:200px;height:100px}</style>
      <div id="handle">Drag me</div><script>
      window.dragging = false; window.moves = 0; window.seen = [];
      const handle = document.getElementById('handle');
      handle.addEventListener('mousedown', () => { dragging = true; seen.push('mousedown'); alert('Pressed'); });
      document.addEventListener('mouseup', (event) => { dragging = false; seen.push('mouseup:' + (event.target.id || event.target.tagName)); });
      document.addEventListener('click', (event) => seen.push('click:' + (event.target.id || event.target.tagName)));
      document.addEventListener('mousemove', () => { if (dragging) moves += 1; });</script>`,
    '/downloads': '<!doctype html><title>Downloads</title><a id="dl" href="/report.txt">Get report</a>',
    // A sign-in style popup that reports back to its opener and closes, and a form POST into a new tab.
    '/opener': `<!doctype html><title>Opener</title><p id="status">idle</p>
      <button id="pop" onclick="window.popupRef = window.open('/popup-child', 'signin', 'width=500,height=600')">Sign in with popup</button>
      <form method="post" action="/echo" target="_blank"><input name="who" value="durango"><button type="submit">Post to new tab</button></form>
      <script>addEventListener('message', (event) => { document.getElementById('status').textContent = 'got:' + event.data + ':' + (event.source === window.popupRef ? 'from-popup' : 'other'); });</script>`,
    '/popup-child': `<!doctype html><title>Popup child</title><p>Signing in</p>
      <script>window.opener.postMessage(window.opener ? 'signed-in' : 'no-opener', '*'); setTimeout(() => window.close(), 200);</script>`,
    '/wave-a': `<!doctype html><title>Wave A Dashboard</title>
      <h1>Wave A Dashboard</h1>
      <p id="counter">count:0</p>
      <p id="fetch-status">fetch:idle</p>
      <p id="form-result">form:idle</p>
      <button type="button" id="instant-btn" onclick="window.__c=(window.__c||0)+1; document.getElementById('counter').textContent='count:'+window.__c;">Increment Now</button>
      <button type="button" id="fetch-btn" onclick="fetch('/api/delayed-data').then(r=>r.json()).then(d=>{ document.getElementById('fetch-status').textContent='Fetched: '+d.status; });">Load Async Data</button>
      <form id="wa-form" onsubmit="event.preventDefault(); document.getElementById('form-result').textContent='saved:'+document.getElementById('wa-name').value+':'+document.getElementById('wa-plan').value+':'+document.getElementById('wa-agree').checked;">
        <label>Name <input id="wa-name" type="text"></label>
        <label>Tier <select id="wa-plan"><option value="starter">Starter</option><option value="enterprise">Enterprise</option></select></label>
        <label>Agree <input id="wa-agree" type="checkbox"></label>
        <label>Token <input id="wa-secret" type="text"></label>
        <button type="submit" id="wa-submit">Save Profile</button>
      </form>
      <div id="shadow-host"></div>
      <ul id="rows">${Array.from({ length: 20 }, (_, i) => `<li>Static row ${i + 1}</li>`).join('')}</ul>
      <script>
        const host = document.getElementById('shadow-host');
        const sr = host.attachShadow({ mode: 'open' });
        sr.innerHTML = '<button type="button" id="shadow-btn">Shadow Action</button>';
        fetch('/api/orders?token=topsecret999');
      </script>`,
    '/fixes-1-7': `<!doctype html><title>Browser Fixes 1-7</title>
      <style>
        .hover-card { width: 160px; height: 60px; background: #eee; position: relative; }
        .hover-caption { display: none; }
        .hover-card:hover .hover-caption { display: block; }
        #drag-src, #drag-dst { display: inline-block; width: 100px; height: 60px; margin: 12px; border: 1px solid #333; vertical-align: top; }
      </style>
      <a href="#main-content">Skip to main content</a>
      <main id="main-content">
        <h1>Fixes Verification</h1>
        <div class="hover-card" id="hover-card">
          <button type="button" id="hover-trigger">Hover Target</button>
          <div class="hover-caption">Revealed Hover Caption</div>
        </div>
        <input id="zero-combo" role="combobox" aria-label="Zero Ghost" style="width:0;height:0;border:0;padding:0;margin:0;position:absolute;opacity:0;">
        <div id="rs-container" class="react-select-container" style="margin:12px 0;">
          <div class="react-select-control" style="display:flex;gap:8px;align-items:center;">
            <span id="rs-value">Ocean</span>
            <input id="rs-input" role="combobox" aria-label="Favourite Color" aria-expanded="false" aria-controls="rs-listbox" style="width:120px;height:24px;">
          </div>
          <div id="rs-listbox" role="listbox" style="display:none;border:1px solid #999;">
            <div role="option" aria-selected="true">Ocean</div>
            <div role="option" aria-selected="false">Blue</div>
            <div role="option" aria-selected="false">Purple</div>
          </div>
        </div>
        <div>
          <div id="drag-src" role="button" tabindex="0">Drag Source</div>
          <div id="drag-dst" role="region" aria-label="Drop Target">Drop Target</div>
          <p id="drag-status">drag:idle</p>
        </div>
      </main>
      <script>
        const rsInput = document.getElementById('rs-input');
        const rsList = document.getElementById('rs-listbox');
        const rsVal = document.getElementById('rs-value');
        rsInput.addEventListener('click', () => {
          rsList.style.display = 'block';
          rsInput.setAttribute('aria-expanded', 'true');
        });
        // Simulate blur closing menu BEFORE option click registers (react-select edge case!)
        for (const opt of rsList.querySelectorAll('[role="option"]')) {
          opt.addEventListener('mousedown', () => {
            rsList.style.display = 'none';
            rsInput.setAttribute('aria-expanded', 'false');
          });
        }
        // Typing into combobox and pressing Enter commits the matching option!
        rsInput.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            const q = rsInput.value.trim().toLowerCase();
            const match = ['Ocean', 'Blue', 'Purple'].find((c) => c.toLowerCase() === q);
            if (match) {
              rsVal.textContent = match;
              rsInput.value = '';
              rsList.style.display = 'none';
              rsInput.setAttribute('aria-expanded', 'false');
            }
          }
        });
        let dragging = false;
        let moveCount = 0;
        document.getElementById('drag-src').addEventListener('mousedown', () => { dragging = true; moveCount = 0; });
        window.addEventListener('mousemove', (ev) => { if (dragging && ev.buttons === 1) moveCount += 1; });
        document.getElementById('drag-dst').addEventListener('mouseup', () => {
          if (dragging && moveCount >= 2) {
            document.getElementById('drag-status').textContent = 'drag:dropped:' + moveCount;
          }
          dragging = false;
        });
      </script>`,
    '/bridge-capture-fixes': `<!doctype html><title>Bridge Capture Fixes</title>
      <main>
        <h1>Bridge Capture Verification</h1>
        <button type="button" id="btn-post-201">Create Item</button>
        <button type="button" id="btn-del-204">Delete Item</button>
        <p id="api-status">api:idle</p>
        <label for="ml-notes">Multi-line Notes</label>
        <textarea id="ml-notes" aria-label="Multi-line Notes">initial value</textarea>
        <p id="ml-status">ml:0</p>
        <div id="ce-editor" role="textbox" aria-label="Rich Editor" contenteditable="true" style="border:1px solid #888;min-height:40px;">Old rich text</div>
        <button type="button" id="btn-copy-json">Copy JSON</button>
        <button type="button" id="btn-copy-csv">Copy CSV</button>
        <button type="button" id="btn-rerender">Re-render List</button>
        <div id="list-host"><button type="button" id="ephemeral-btn">Ephemeral Action</button></div>
      </main>
      <script>
        const ml = document.getElementById('ml-notes');
        let mlChanges = 0;
        ml._valueTracker = {
          _val: ml.value,
          setValue(v) { this._val = v; },
          getValue() { return this._val; },
        };
        ml.addEventListener('input', () => {
          mlChanges += 1;
          document.getElementById('ml-status').textContent = 'ml:' + mlChanges + ':' + ml.value.split('\\n').length;
        });
        document.getElementById('btn-post-201').addEventListener('click', async () => {
          const res = await fetch('/api/create-item', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Widget' }) });
          const data = await res.json();
          document.getElementById('api-status').textContent = 'created:' + data.id;
        });
        document.getElementById('btn-del-204').addEventListener('click', async () => {
          await fetch('/api/delete-item', { method: 'DELETE' });
          document.getElementById('api-status').textContent = 'deleted:204';
        });
        document.getElementById('btn-copy-json').addEventListener('click', async () => {
          const fakeKey = 'sk_live_' + 'electron_clip_secret';
          await navigator.clipboard.writeText(JSON.stringify({ rows: [{ id: 10, name: 'Nova' }], api_key: fakeKey }));
        });
        document.getElementById('btn-copy-csv').addEventListener('click', () => {
          const ta = document.createElement('textarea');
          ta.value = 'id,name\\n10,Nova\\n11,Orion';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        });
        document.getElementById('btn-rerender').addEventListener('click', () => {
          const host = document.getElementById('list-host');
          host.innerHTML = '<button type="button" id="ephemeral-btn-2">Ephemeral Action</button>';
        });
      </script>`,
  };
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://x').pathname;
    if (pathname === '/api/create-item' && request.method === 'POST') {
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: 'item_201_live', status: 'created', access_token: ['tok', '201', 'val'].join('-') }));
      return;
    }
    if (pathname === '/api/delete-item' && request.method === 'DELETE') {
      response.writeHead(204);
      response.end();
      return;
    }
    if (pathname === '/api/orders') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        items: [
          { id: 1, customer: 'Ada', total: 100 },
          { id: 2, customer: 'Grace', total: 250 },
          { id: 3, customer: 'Linus', total: 400 },
        ],
        authorization: 'Bearer super-leak-token',
        api_key: ['sk', 'live', 'electron', 'secret'].join('_'),
      }));
      return;
    }
    if (pathname === '/api/delayed-data') {
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ready-42' }));
      }, 110);
      return;
    }
    if (request.method === 'POST' && pathname === '/echo') {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(`<!doctype html><title>Echo ${body}</title><h1>Posted</h1>`);
      });
      return;
    }
    if (new URL(request.url, 'http://x').pathname === '/slow.bin') {
      // A download that takes ~4 s: longer than the idle-close test's period.
      // The first KB lets Chromium decide it is a download before the rest arrives.
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="slow.bin"', 'content-length': '2048' });
      response.write(Buffer.alloc(1024, 1));
      setTimeout(() => response.end(Buffer.alloc(1024, 2)), 4000);
      return;
    }
    if (new URL(request.url, 'http://x').pathname === '/api/boot-ping') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (new URL(request.url, 'http://x').pathname === '/report.txt') {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="report.txt"' });
      response.end('report body');
      return;
    }
    const body = pages[new URL(request.url, 'http://x').pathname]?.replace('FRAME_A_URL', `http://localhost:${server.address().port}/frame-a`);
    response.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
    response.end(body ?? 'not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const window = new BrowserWindow({ show: false, width: 1200, height: 800 });
  // Count native message boxes: a page's dialog must never open one (it would
  // show the hidden window, take key focus and outlive the CDP answer).
  const nativeDialogs = [];
  dialog.showMessageBox = (...args) => {
    nativeDialogs.push(args);
    return new Promise(() => {});
  };
  dialog.showMessageBoxSync = (...args) => {
    nativeDialogs.push(args);
    return 0;
  };
  {
    // Control: without the hook, Electron 42 shows a guest's confirm() natively,
    // so the counter above sees native dialogs; with it, nothing native opens.
    const bare = new WebContentsView();
    window.contentView.addChildView(bare);
    assert.equal(
      canRouteGuestDialogs(bare.webContents),
      true,
      "Electron's internal '-run-dialog' handler changed: update src/main/browser/guest-dialogs.js (see docs/builtin-browser.md)"
    );
    await bare.webContents.loadURL('about:blank');
    bare.webContents.debugger.attach('1.3');
    await bare.webContents.debugger.sendCommand('Page.enable');
    const answered = bare.webContents.debugger.sendCommand('Runtime.evaluate', { expression: 'confirm("native?")', returnByValue: true });
    const started = Date.now();
    while (nativeDialogs.length === 0 && Date.now() - started < 3000) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(nativeDialogs.length, 1, 'without the hook a guest confirm() opens a native dialog (the counter works)');
    await bare.webContents.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: true });
    assert.equal((await answered).result.value, true);
    window.contentView.removeChildView(bare);
    bare.webContents.close();
    nativeDialogs.length = 0;
  }
  const events = [];
  const manager = createBrowserManager({ getWindow: () => window, emit: (channel, payload) => events.push({ channel, payload }) });
  setBrowserManager(manager, { screenshotsDirectory: path.join(testRoot, 'shots') });
  // Clear browsing data before any tab exists must not lose the download approval.
  assert.deepEqual(await manager.userActions.clearData(), { ok: true });

  const projectDir = path.join(testRoot, 'project');
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, 'index.html'), '<title>Local file</title><h1>From disk</h1>');
  const caller = { threadId: 'thread-a', projectPath: projectDir, accessMode: 'full-access' };
  const run = async (name, args = {}, who = caller) => {
    trace('→', name, JSON.stringify(args));
    const result = await runBrowserTool(name, args, who);
    trace('←', result.ok, result.text.slice(0, 160).replace(/\n/g, ' ⏎ '));
    return result;
  };
  const refOf = (text, pattern) => {
    const line = text.split('\n').find((candidate) => pattern.test(candidate));
    assert.ok(line, `snapshot has a line matching ${pattern}:\n${text}`);
    return /\[ref=(e\d+)\]/.exec(line)[1];
  };
  const status = async () => (await run('browser_evaluate', { expression: "document.getElementById('status').textContent" })).text;
  const waitUntil = async (check, label, timeoutMs = 5000) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  try {
    assert.match((await run('browser_status')).text, /no tabs you can use/);
    assert.match((await run('browser_click', { ref: 'e1' })).text, /no browser tab yet/);

    const opened = await run('browser_open', { url: `${origin}/` });
    assert.equal(opened.ok, true, opened.text);
    assert.match(opened.text, /Opened tab t1\. Tab t1 loaded .*"Form page"/);
    assert.match(opened.text, /- heading "Hello browser" \[ref=e\d+\] \[level=1\]/, 'browser_open returns inline snapshot with refs');
    assert.ok(events.some((event) => event.payload?.event?.type === 'agent-opened' && event.payload.event.threadId === 'thread-a'));

    let snap = await run('browser_snapshot');
    assert.equal(snap.ok, true, snap.text);
    assert.match(snap.text, /^Tab t1 · http:\/\/127\.0\.0\.1:\d+\/ · "Form page"/);
    assert.match(snap.text, /- heading "Hello browser" \[ref=e\d+\] \[level=1\]/);
    assert.doesNotMatch(snap.text, /hunter2/);

    // Click by ref (returns inline snapshot or compact diff; snapshot: false omits it).
    const clickedPress = await run('browser_click', { ref: refOf(snap.text, /button "Press me"/) });
    assert.equal(clickedPress.ok, true, clickedPress.text);
    assert.match(clickedPress.text, /Tab t1 ·/, 'browser_click returns inline snapshot/diff by default');
    assert.equal(await status(), 'clicked');
    const clickedNoSnap = await run('browser_click', { ref: refOf(snap.text, /button "Press me"/), snapshot: false });
    assert.equal(clickedNoSnap.ok, true);
    assert.doesNotMatch(clickedNoSnap.text, /- heading "Hello browser"/, 'snapshot: false omits inline outline');

    // Type + submit (Enter through sendInputEvent submits the form).
    const typedOnly = await run('browser_type', { ref: refOf(snap.text, /textbox "Email"/), text: 'me@' });
    assert.equal(typedOnly.ok, true, typedOnly.text);
    assert.equal((await run('browser_evaluate', { expression: "document.getElementById('email').value" })).text, 'me@');
    const typed = await run('browser_type', { ref: refOf(snap.text, /textbox "Email"/), text: 'x.dev', submit: true });
    assert.equal(typed.ok, true, typed.text);
    assert.equal(await status(), 'submitted:me@x.dev');
    const retyped = await run('browser_type', { ref: refOf(snap.text, /textbox "Email"/), text: 'new@x.dev', clear: true });
    assert.equal(retyped.ok, true, retyped.text);
    assert.equal((await run('browser_evaluate', { expression: "document.getElementById('email').value" })).text, 'new@x.dev');
    assert.match((await run('browser_type', { ref: refOf(snap.text, /button "Press me"/), text: 'x' })).text, /does not take text/);

    // A secret ref (request_secret, delivery "ref") types the secret itself;
    // neither the reply nor a later snapshot shows it to the model.
    const secretRef = saveSecretRef('sekrit@x.dev', 'thread-a');
    const typedSecret = await run('browser_type', { ref: refOf(snap.text, /textbox "Email"/), text: secretRef, clear: true });
    assert.equal(typedSecret.ok, true, typedSecret.text);
    assert.match(typedSecret.text, /^Typed the secret into e\d+/);
    const fieldValue = await run('browser_evaluate', { expression: "document.getElementById('email').value === 'sekrit@x.dev'" });
    assert.equal(fieldValue.text, 'true', 'the page got the value');
    assert.equal((await run('browser_evaluate', { expression: `${secretRef} === 'sekrit@x.dev'` })).text, 'true', 'browser_evaluate gets a string literal');
    assert.equal((await run('browser_evaluate', { expression: "document.getElementById('email').value" })).text, '[secret]', 'results are scrubbed');
    snap = await run('browser_snapshot');
    assert.doesNotMatch(snap.text, /sekrit/);
    const pinRef = saveSecretRef('77', 'thread-a');
    assert.equal((await run('browser_evaluate', { expression: `'pin is ' + ${pinRef}` })).text, 'pin is [secret]', 'a short secret is scrubbed from the call that used it');
    const quotedRef = saveSecretRef('q"uo\\te', 'thread-a');
    assert.equal((await run('browser_evaluate', { expression: `({ v: ${quotedRef} })` })).text.includes('uo'), false, 'a JSON-escaped secret is scrubbed');
    const otherThread = await run('browser_type', { ref: refOf(snap.text, /textbox "Email"/), text: secretRef }, { ...caller, threadId: 'thread-b' });
    assert.equal(otherThread.ok, false);
    assert.match(otherThread.text, /another thread/);

    // Select by label.
    const selected = await run('browser_select', { ref: refOf(snap.text, /combobox "Plan"/), values: ['Pro plan'] });
    assert.equal(selected.ok, true, selected.text);
    assert.equal(await status(), 'plan:pro');
    assert.match((await run('browser_select', { ref: refOf(snap.text, /combobox "Plan"/), values: ['Enterprise'] })).text, /No option .* matches/);

    // browser_fill: fills textbox + <select> + secret ref in one call and submits!
    {
      const fillSecretRef = saveSecretRef('batch-secret@x.dev', 'thread-a');
      const filled = await run('browser_fill', {
        fields: [
          { ref: refOf(snap.text, /textbox "Email"/), value: fillSecretRef },
          { ref: refOf(snap.text, /combobox "Plan"/), values: ['Free'] },
        ],
        submit: true,
      });
      assert.equal(filled.ok, true, filled.text);
      assert.match(filled.text, /Filled 2 fields in tab t1/);
      assert.match(filled.text, /=the secret/);
      assert.doesNotMatch(filled.text, /batch-secret@x\.dev/, 'secret ref scrubbed from browser_fill reply and inline snapshot');
      assert.match(filled.text, /Tab t1 ·/, 'browser_fill returns inline snapshot/diff');
      assert.match(filled.text, /submitted:\[secret\]/, 'inline snapshot/diff reflects submitted form with scrubbed secret');
      assert.equal(
        (await run('browser_evaluate', { expression: "document.getElementById('email').value === 'batch-secret@x.dev'" })).text,
        'true',
        'browser_fill wrote resolved secret to input'
      );
    }

    // Custom ARIA combobox/listbox selection via browser_select (1 call!) + filtered snapshot + SPA settle
    {
      const filteredSnap = await run('browser_snapshot', { interactive_only: true, query: 'Choose tier' });
      assert.equal(filteredSnap.ok, true, filteredSnap.text);
      assert.match(filteredSnap.text, /combobox .*Choose tier/);
      const tierRef = refOf(filteredSnap.text, /combobox .*Choose tier/);
      const picked = await run('browser_select', { ref: tierRef, values: ['Scale Tier'] });
      assert.equal(picked.ok, true, picked.text);
      assert.equal(await status(), 'tier:scale', 'browser_select picked custom ARIA listbox option');

      // SPA DOM-mutation settle: async modal rendered at 120ms is already in click's inline snapshot!
      snap = await run('browser_snapshot');
      const modalClick = await run('browser_click', { ref: refOf(snap.text, /button "Open Async Modal"/) });
      assert.equal(modalClick.ok, true, modalClick.text);
      assert.match(modalClick.text, /Async Ready/, 'SPA settle waited for async modal before inline snapshot');
      assert.match(modalClick.text, /button "Confirm Async"/);
      // Clear the modal so subsequent tests see clean page state
      await run('browser_evaluate', { expression: "document.getElementById('spa-host').innerHTML = ''; 1" });
      snap = await run('browser_snapshot');
    }

    // A covered element is refused with what covers it.
    const covered = await run('browser_click', { ref: refOf(snap.text, /button "Under"/) });
    assert.equal(covered.ok, false);
    assert.match(covered.text, /is covered by div/);

    // Evaluate: JSON results, thrown errors.
    assert.equal((await run('browser_evaluate', { expression: '({ a: 1 })' })).text, '{\n  "a": 1\n}');
    assert.equal((await run('browser_evaluate', { expression: 'Promise.resolve(42)' })).text, '42');
    assert.match((await run('browser_evaluate', { expression: 'throw new Error("boom")' })).text, /boom/);

    // wait_for
    await run('browser_click', { ref: refOf(snap.text, /button "Later"/) });
    const waited = await run('browser_wait_for', { text: 'ready later', timeout_ms: 3000 });
    assert.equal(waited.ok, true, waited.text);
    assert.equal((await run('browser_wait_for', { text: 'never shows', timeout_ms: 300 })).ok, false);

    // JavaScript dialogs block the page and agent actions until answered, and
    // never open native UI (the window stays hidden, nothing takes key focus).
    assert.equal(manager.findTab('t1').guestDialogs.installed, true, 'guest dialogs are routed away from native UI');
    const clickedAsk = await run('browser_click', { ref: refOf(snap.text, /button "Ask"/) });
    assert.match(clickedAsk.text, /A confirm dialog is open: "Sure\?"\. Answer it with browser_dialog/, 'the click returns once the dialog shows');
    assert.equal(manager.findTab('t1').dialog?.type, 'confirm', 'the confirm dialog is tracked');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(manager.findTab('t1').dialog?.type, 'confirm', 'nothing answers the dialog by itself');
    assert.match((await run('browser_snapshot')).text, /A confirm dialog is open: "Sure\?"/);
    assert.match((await run('browser_click', { x: 5, y: 5 })).text, /Answer it with browser_dialog/);
    assert.equal((await run('browser_dialog', { accept: false })).ok, true);
    assert.equal(await status(), 'no');
    // Accepting returns true to the page.
    await run('browser_click', { ref: refOf(snap.text, /button "Ask"/) });
    assert.equal((await run('browser_dialog', { accept: true })).ok, true);
    assert.equal(await status(), 'yes');
    // alert() answered from the panel; the script resumes only then.
    await run('browser_evaluate', { expression: "setTimeout(() => { alert('Heads up'); document.getElementById('status').textContent = 'after-alert'; }, 0); 1" });
    {
      const started = Date.now();
      while (!manager.findTab('t1').dialog && Date.now() - started < 3000) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(
      { type: manager.findTab('t1').dialog?.type, message: manager.findTab('t1').dialog?.message },
      { type: 'alert', message: 'Heads up' }
    );
    assert.ok(events.some((event) => event.payload?.event?.type === 'dialog-opened' && event.payload.event.tabId === 't1'));
    assert.deepEqual(await manager.userActions.answerDialog({ tabId: 't1', accept: true }), { ok: true });
    assert.equal(manager.findTab('t1').dialog, null);
    assert.equal(await status(), 'after-alert');

    // Two frames (different renderer processes) with a confirm() open at once:
    // they queue, the first stays shown until answered, each gets its own answer.
    {
      const tab = manager.findTab('t1');
      const parentLog = async () => JSON.parse((await run('browser_evaluate', { expression: 'JSON.stringify(log)' })).text);
      const openBoth = async () => {
        await run('browser_evaluate', { expression: "document.getElementById('fa').contentWindow.postMessage('ask', '*'); 1" });
        await waitUntil(() => tab.dialog?.message === 'Frame A?', 'frame A\'s confirm');
        // Straight through CDP: agent actions wait while a dialog is open.
        await tab.cdp.send('Runtime.evaluate', { expression: "setTimeout(() => document.getElementById('fb').contentWindow.ask(), 0); 1" });
        await waitUntil(() => tab.guestDialogs.count === 2, 'frame B\'s confirm queued behind frame A\'s');
      };
      assert.equal((await run('browser_navigate', { url: `${origin}/frames` })).ok, true);
      await waitUntil(async () => (await parentLog()).includes('A:ready'), 'frame A to load');
      assert.notEqual(
        tab.view.webContents.mainFrame.frames.find((frame) => frame.url.includes('/frame-a'))?.osProcessId,
        tab.view.webContents.mainFrame.osProcessId,
        'frame A runs in another renderer process'
      );
      await openBoth();
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(tab.dialog?.message, 'Frame A?', 'the first dialog stays shown');
      const firstId = tab.dialog.id;
      const answeredA = await run('browser_dialog', { accept: true });
      assert.match(answeredA.text, /^Accepted the confirm dialog "Frame A\?" .*Another confirm dialog is open now: "Frame B\?"/);
      assert.equal(tab.dialog?.message, 'Frame B?', 'the next dialog is shown');
      assert.equal(tab.dialog?.url, `${origin}/frame-b`);
      assert.deepEqual(await manager.userActions.answerDialog({ tabId: 't1', dialogId: firstId, accept: true }), { ok: false }, 'a stale panel answer is ignored');
      assert.deepEqual(await manager.userActions.answerDialog({ tabId: 't1', dialogId: tab.dialog.id, accept: false }), { ok: true });
      assert.equal(tab.dialog, null);
      await waitUntil(async () => (await parentLog()).length === 3, 'both answers');
      assert.deepEqual((await parentLog()).slice(1).sort(), ['A:true', 'B:false'], 'each frame got its own answer');
      // Navigating away settles every held dialog (both renderers resume).
      await openBoth();
      tab.view.webContents.loadURL(`${origin}/two`).catch(() => {});
      await waitUntil(() => !tab.dialog && tab.guestDialogs.count === 0, 'navigation to cancel both dialogs');
      await waitUntil(() => tab.view.webContents.getTitle() === 'Page two', 'the navigation to finish');
      assert.equal((await run('browser_evaluate', { expression: '1 + 1' })).text, '2');
    }

    // A mousedown that opens an alert: the click returns with the press held,
    // and answering the alert releases it (the page's drag state ends).
    {
      const tab = manager.findTab('t1');
      const page = async () => JSON.parse((await run('browser_evaluate', { expression: 'JSON.stringify({ seen, dragging, moves })' })).text);
      // Mouse moves after the release don't drag (moves counts mousemoves
      // while dragging; letting go outside the page moves the pointer out first).
      const moveMouse = async () => {
        await run('browser_evaluate', { expression: 'moves = 0' });
        for (const [x, y] of [[300, 300], [320, 310], [340, 330]]) {
          await tab.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
        }
      };
      // The agent still controls the tab: the release completes its click.
      assert.equal((await run('browser_navigate', { url: `${origin}/drag` })).ok, true);
      const pressed = await run('browser_click', { x: 100, y: 60 });
      assert.match(pressed.text, /A alert dialog is open: "Pressed"/);
      assert.ok(tab.pendingPress, 'the press is held while the alert is open');
      assert.equal((await run('browser_dialog', { accept: true })).ok, true);
      assert.equal(tab.pendingPress, null);
      await moveMouse();
      assert.deepEqual(await page(), { seen: ['mousedown', 'mouseup:handle', 'click:handle'], dragging: false, moves: 0 });
      // The user took over while the alert was open: let go without a click.
      assert.equal((await run('browser_navigate', { url: `${origin}/drag` })).ok, true);
      await run('browser_click', { x: 100, y: 60 });
      assert.ok(tab.pendingPress);
      manager.userActions.takeControl({ tabId: 't1' });
      assert.deepEqual(await manager.userActions.answerDialog({ tabId: 't1', accept: true }), { ok: true });
      manager.userActions.releaseControl({ tabId: 't1' });
      await moveMouse();
      assert.deepEqual(await page(), { seen: ['mousedown', 'mouseup:HTML', 'click:HTML'], dragging: false, moves: 0 });
      // The next agent click works.
      await run('browser_click', { x: 100, y: 60 });
      assert.equal((await run('browser_dialog', { accept: true })).ok, true);
      assert.deepEqual((await page()).seen.slice(-3), ['mousedown', 'mouseup:handle', 'click:handle']);
    }
    assert.equal((await run('browser_navigate', { url: `${origin}/` })).ok, true);
    assert.equal(nativeDialogs.length, 0, 'no native dialog opened for the page');
    assert.equal(window.isVisible(), false, 'the hidden window stayed hidden');

    // Ownership: another thread cannot use this tab; the user taking over pauses the agent.
    const stranger = { threadId: 'thread-b', accessMode: 'full-access' };
    assert.match((await run('browser_click', { tab: 't1', x: 1, y: 1 }, stranger)).text, /another Durango Code thread/);
    assert.match((await run('browser_status', {}, stranger)).text, /no tabs you can use/);
    manager.userActions.setThreadParents({ 'thread-a-child': 'thread-a' });
    assert.match((await run('browser_snapshot', { tab: 't1' }, { threadId: 'thread-a-child' })).text, /Tab t1/, 'subagent threads can read');
    assert.match((await run('browser_click', { tab: 't1', x: 1, y: 1 }, { threadId: 'thread-a-child' })).text, /another agent of this thread/);
    manager.userActions.takeControl({ tabId: 't1' });
    assert.equal((await run('browser_click', { x: 1, y: 1 })).text, 'The user is controlling tab t1; wait or ask them.');
    assert.match((await run('browser_status')).text, /the user is controlling it/);
    manager.userActions.releaseControl({ tabId: 't1' });

    // Read only: status and snapshots only.
    const readOnly = { ...caller, accessMode: 'read-only' };
    assert.equal((await run('browser_snapshot', {}, readOnly)).ok, true);
    assert.match((await run('browser_click', { x: 1, y: 1 }, readOnly)).text, /not available in Read only/);
    assert.match((await run('browser_open', { url: origin }, readOnly)).text, /not available in Read only/);

    // Screenshots come back as an image and a file.
    const shot = await run('browser_snapshot', { screenshot: true });
    assert.equal(shot.ok, true, shot.text);
    assert.equal(shot.images?.length, 1, shot.text);
    assert.equal(shot.images[0].mimeType, 'image/jpeg');
    const shotPath = /saved to (.+\.jpg)/.exec(shot.text)[1];
    assert.ok((await fs.stat(shotPath)).size > 1000);

    // Navigation invalidates refs.
    const before = await run('browser_snapshot');
    const linkRef = refOf(before.text, /link "Go to two"/);
    assert.equal((await run('browser_click', { ref: linkRef })).ok, true);
    assert.match((await run('browser_wait_for', { url_includes: '/two' })).text, /Condition met/);
    assert.match((await run('browser_click', { ref: linkRef })).text, /stale: the page navigated/);
    const back = await run('browser_navigate', { action: 'back' });
    assert.match(back.text, /"Form page"/);
    // Workspace-write keeps the file:/javascript: limits; Full access lifts them.
    const limited = { ...caller, accessMode: 'workspace-write' };
    assert.match((await run('browser_navigate', { url: 'javascript:alert(1)' }, limited)).text, /blocked/);
    assert.match((await run('browser_navigate', { url: 'file:///etc/hosts' }, limited)).text, /only allowed inside the project/);
    const hostsFile = await run('browser_navigate', { url: 'file:///etc/hosts' });
    assert.doesNotMatch(hostsFile.text, /only allowed inside the project|blocked/, hostsFile.text);
    assert.equal((await run('browser_navigate', { url: 'data:text/html,<title>Inline</title>' })).text.includes('"Inline"'), true, 'top-level data: in Full access');
    await run('browser_navigate', { url: `${origin}/` });
    const local = await run('browser_navigate', { url: path.join(projectDir, 'index.html') });
    assert.match(local.text, /"Local file"/, local.text);

    // Downloads: held for the user's Save by default, straight through when the setting is off.
    {
      const waitFor = async (check, label) => {
        for (let i = 0; i < 100; i += 1) {
          const value = await check();
          if (value) return value;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error(`timed out waiting for ${label}: ${JSON.stringify(manager.state().tabs.map((entry) => ({ id: entry.id, url: entry.url, pending: entry.pendingDownload, last: entry.lastDownload })))}`);
      };
      await run('browser_navigate', { url: `${origin}/downloads` });
      const dlRef = refOf((await run('browser_snapshot')).text, /link "Get report"/);
      await run('browser_click', { ref: dlRef });
      const pending = await waitFor(() => manager.state().tabs.find((entry) => entry.pendingDownload)?.pendingDownload, 'a pending download');
      assert.equal(pending.filename, 'report.txt');
      assert.match((await run('browser_status')).text, /download of report\.txt waiting for the user to approve it/);
      assert.ok(events.some((entry) => entry.payload?.event?.type === 'download-requested'), 'the panel is told to ask');
      const pendingTab = manager.state().tabs.find((entry) => entry.pendingDownload);
      assert.deepEqual(await manager.userActions.answerDownload({ tabId: pendingTab.id, id: pending.id, accept: true }), { ok: true });
      const saved = await waitFor(() => manager.state().tabs.find((entry) => entry.id === pendingTab.id)?.lastDownload, 'the saved download');
      assert.equal(saved.state, 'completed');
      assert.equal(await fs.readFile(saved.path, 'utf8'), 'report body');
      assert.match((await run('browser_status')).text, /last download saved to /);
      // Cancel discards it.
      await run('browser_click', { ref: dlRef });
      const second = await waitFor(() => manager.state().tabs.find((entry) => entry.pendingDownload)?.pendingDownload, 'a second pending download');
      await manager.userActions.answerDownload({ tabId: pendingTab.id, id: second.id, accept: false });
      assert.equal((await waitFor(() => manager.state().tabs.find((entry) => entry.id === pendingTab.id)?.lastDownload?.state === 'cancelled' && 'cancelled', 'cancel')), 'cancelled');
      // Setting off: saved without asking.
      manager.userActions.setOptions({ askBeforeDownload: false });
      await run('browser_click', { ref: dlRef });
      const direct = await waitFor(() => {
        const entry = manager.state().tabs.find((candidate) => candidate.id === pendingTab.id);
        return entry?.lastDownload?.state === 'completed' && entry.lastDownload.path !== saved.path && entry.lastDownload;
      }, 'a direct download');
      assert.equal(manager.state().tabs.some((entry) => entry.pendingDownload), false, 'no question when the setting is off');
      assert.equal(await fs.readFile(direct.path, 'utf8'), 'report body');
      manager.userActions.setOptions({ askBeforeDownload: true });
      await run('browser_navigate', { url: `${origin}/` });
    }

    // Resize presets.
    assert.match((await run('browser_resize', { preset: 'mobile' })).text, /390×844 as a mobile device/);
    assert.equal((await run('browser_evaluate', { expression: 'screen.width' })).text, '390');
    assert.match((await run('browser_resize', { preset: 'reset' })).text, /panel's size/);

    // browser_open reuses the tab; new_tab opens another; popups become tabs.
    assert.match((await run('browser_open', { url: `${origin}/` })).text, /reused your tab t1/);
    const second = await run('browser_open', { url: `${origin}/two`, new_tab: true });
    assert.match(second.text, /Opened tab t2/);
    assert.match((await run('browser_status')).text, /t1 ·[\s\S]*t2 ·/);
    const snap2 = await run('browser_snapshot', { tab: 't1' });
    const popupClick = await run('browser_click', { tab: 't1', ref: refOf(snap2.text, /button "Popup"/) });
    assert.equal(popupClick.ok, true, popupClick.text);
    const popupDeadline = Date.now() + 3000;
    while (!manager.findTab('t3') && Date.now() < popupDeadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(manager.findTab('t3')?.ownerKey, 'thread-a', 'popups belong to the opener');
    assert.match(popupClick.text, /Opened new tab t3\b/, 'browser_click reports newly opened popup tab directly');

    // A Claude Task subagent gets its own tabs.
    const sub = { ...caller, agentId: 'ag1' };
    assert.match((await run('browser_snapshot', {}, sub)).text, /Tab t\d/, 'reads fall back to the thread family');
    assert.match((await run('browser_click', { tab: 't1', x: 1, y: 1 }, sub)).text, /another agent of this thread/);
    const subOpened = await run('browser_open', { url: `${origin}/two` }, sub);
    assert.match(subOpened.text, /Opened tab t4/);
    assert.equal(manager.findTab('t4').ownerKey, 'thread-a:ag1');
    // Close extra test tabs so Chromium's hidden-view FrameEvictionManager
    // keeps t1's compositor surface warm for the shim screenshot check below.
    await run('browser_close', { tab: 't4' }, sub);
    await run('browser_close', { tab: 't3' });
    await run('browser_close', { tab: 't2' });

    // User tabs: hidden from browser_status by default (include_user_tabs: true lists them),
    // need "Let agent use", are NOT hijacked by browser_open reuse, and can be revoked back.
    const userTab = await manager.userActions.create({ url: `${origin}/two` });
    assert.match((await run('browser_snapshot', { tab: userTab.tabId })).text, /Let agent use/);
    {
      const statusDefault = await run('browser_status');
      assert.equal(statusDefault.ok, true);
      assert.match(statusDefault.text, /1 personal user tab hidden — pass include_user_tabs: true/);
      assert.doesNotMatch(statusDefault.text, new RegExp(`- ${userTab.tabId} ·`), 'unshared user tab is omitted by default');
      const statusAll = await run('browser_status', { include_user_tabs: true });
      assert.equal(statusAll.ok, true);
      assert.match(statusAll.text, new RegExp(`- ${userTab.tabId} · .*opened by the user`));
    }
    manager.userActions.adopt({ tabId: userTab.tabId, threadId: 'thread-a' });
    assert.equal((await run('browser_snapshot', { tab: userTab.tabId })).ok, true);
    // browser_open without new_tab must NOT hijack an adopted user-opened tab.
    {
      const beforeUrl = manager.findTab(userTab.tabId).view.webContents.getURL();
      const openedSeparate = await run('browser_open', { url: `${origin}/` });
      assert.equal(openedSeparate.ok, true, openedSeparate.text);
      assert.match(openedSeparate.text, /Opened tab t\d+/);
      assert.doesNotMatch(openedSeparate.text, new RegExp(`reused your tab ${userTab.tabId}`), 'browser_open does not reuse adopted user tab');
      assert.equal(manager.findTab(userTab.tabId).view.webContents.getURL(), beforeUrl, 'adopted user tab URL stays untouched');
      const sepId = /Opened tab (t\d+)/.exec(openedSeparate.text)[1];
      await run('browser_close', { tab: sepId });
    }
    // Revoke returns the adopted user tab to private user-only ownership, and re-adopt works again.
    assert.deepEqual(manager.userActions.revoke({ tabId: userTab.tabId }), { ok: true });
    assert.equal(manager.findTab(userTab.tabId).ownerKey, 'user');
    assert.equal(manager.findTab(userTab.tabId).controller, 'user');
    assert.match((await run('browser_snapshot', { tab: userTab.tabId })).text, /Let agent use/);
    assert.deepEqual(manager.userActions.revoke({ tabId: userTab.tabId }), { ok: false }, 'revoke on already-private tab returns false');
    manager.userActions.adopt({ tabId: userTab.tabId, threadId: 'thread-a' });
    assert.equal((await run('browser_snapshot', { tab: userTab.tabId })).ok, true);

    // Built-in parity: active flag in browser_status, boot-time console/network capture on
    // browser_open, submit navigation settling + navEpoch, contentEditable clear:true,
    // CDP detach cleanup, and thumbnail CDP fallback.
    {
      const parityCaller = { threadId: 'thread-parity', projectPath: projectDir, accessMode: 'full-access' };

      // 1) Boot-time console + network captured on fresh browser_open because CDP attaches before loadURL.
      const bootOpen = await run('browser_open', { url: `${origin}/boot-telemetry` }, parityCaller);
      assert.equal(bootOpen.ok, true, bootOpen.text);
      const parityTabId = /Opened tab (t\d+)/.exec(bootOpen.text)[1];
      const parityTab = manager.findTab(parityTabId);
      assert.ok(parityTab.navEpoch > 0, 'navEpoch increments on initial navigation');
      await waitUntil(async () => {
        const netRes = await run('browser_network', { tab: parityTabId }, parityCaller);
        return netRes.text.includes('/api/boot-ping');
      }, 'boot-time network request captured');
      const bootConsole = await run('browser_console', { tab: parityTabId }, parityCaller);
      assert.match(bootConsole.text, /boot-console-ready/, 'boot-time console.log captured on browser_open');

      // 2) Corner-preview thumbnail falls back to CDP (with target-width clip scaling) when
      // capturePage returns empty or throws, and always releases awakeUses.
      {
        const origCapture = parityTab.view.webContents.capturePage.bind(parityTab.view.webContents);
        const origCdpSend = parityTab.cdp.send;
        const cdpCalls = [];
        parityTab.view.webContents.capturePage = async () => ({ isEmpty: () => true });
        parityTab.cdp.send = async (method, params, ...rest) => {
          cdpCalls.push({ method, params });
          if (method === 'Page.captureScreenshot') {
            return { data: Buffer.from('fake-jpeg').toString('base64') };
          }
          return origCdpSend(method, params, ...rest);
        };
        try {
          const thumbRes = await manager.userActions.thumbnail({ tabId: parityTabId, width: 320 });
          assert.equal(thumbRes.ok, true, 'thumbnail fell back to CDP Page.captureScreenshot');
          assert.match(thumbRes.dataUrl ?? '', /^data:image\/jpeg;base64,/);
          const shotCall = cdpCalls.find((c) => c.method === 'Page.captureScreenshot');
          assert.ok(shotCall?.params?.clip && shotCall.params.clip.scale <= 0.5, 'thumbnail CDP fallback requests downscaled clip');
          assert.equal(parityTab.awakeUses, 0, 'thumbnail released wakeTab hold');
        } finally {
          parityTab.view.webContents.capturePage = origCapture;
          parityTab.cdp.send = origCdpSend;
        }
      }

      // 3) Active/visible built-in tab is flagged in browser_status.
      manager.userActions.setBounds({ x: 0, y: 0, width: 800, height: 600 });
      manager.userActions.setVisible(true);
      manager.userActions.select({ tabId: parityTabId });
      const activeStatus = await run('browser_status', {}, parityCaller);
      assert.match(activeStatus.text, new RegExp(`- ${parityTabId} · .* · active`), 'visible built-in tab flagged active');
      // Take over must recover the live native view even if its attachment
      // no longer matches the panel's cached visibility. Keep this test
      // window hidden and observe the focus request without activating it.
      {
        const view = parityTab.view;
        const wc = view.webContents;
        const originalFocus = wc.focus;
        const originalIsFocused = window.isFocused;
        let focusRequests = 0;
        wc.focus = () => { focusRequests += 1; };
        window.isFocused = () => true;
        try {
          await wc.executeJavaScript('window.__draft = "keep me"');
          window.contentView.removeChildView(view);
          assert.deepEqual(manager.userActions.takeControl({ tabId: parityTabId }), { ok: true });
          assert.equal(window.contentView.children.at(-1), view, 'the page is back on top for native input');
          assert.equal(view.getVisible(), true);
          assert.deepEqual(view.getBounds(), { x: 0, y: 0, width: 800, height: 600 });
          assert.equal(focusRequests, 1, 'Take over transfers keyboard focus to the page');
          assert.equal(await wc.executeJavaScript('window.__draft'), 'keep me', 'handoff preserves the document');
          manager.userActions.setBounds({ x: 0, y: 0, width: 800, height: 600 });
          assert.equal(focusRequests, 1, 'layout updates leave toolbar focus alone');
          manager.userActions.releaseControl({ tabId: parityTabId });
          manager.userActions.setVisible(false);
          manager.userActions.takeControl({ tabId: parityTabId });
          assert.equal(focusRequests, 1, 'a hidden tab cannot take focus');
          assert.equal(view.getVisible(), false);
          manager.userActions.releaseControl({ tabId: parityTabId });
        } finally {
          window.isFocused = originalIsFocused;
          wc.focus = originalFocus;
        }
      }

      // 4) Submit/Enter navigation settling updates navEpoch and returns destination page inline.
      const formNav = await run('browser_navigate', { tab: parityTabId, url: `${origin}/nav-submit` }, parityCaller);
      assert.equal(formNav.ok, true, formNav.text);
      const qRef = refOf(formNav.text, /textbox "Query"/);
      const epochBeforeSubmit = parityTab.navEpoch;
      const submitted = await run('browser_type', { tab: parityTabId, ref: qRef, text: 'hello', submit: true }, parityCaller);
      assert.equal(submitted.ok, true, submitted.text);
      assert.ok(parityTab.navEpoch > epochBeforeSubmit, 'navEpoch incremented on submit navigation');
      assert.match(submitted.text, /"Submitted Page"/, 'submit settled on destination title');
      assert.match(submitted.text, /heading "Submission complete"/, 'submit inline snapshot shows destination page');

      // 5) contentEditable clear: true replaces previous content cleanly.
      const ceNav = await run('browser_navigate', { tab: parityTabId, url: `${origin}/editable` }, parityCaller);
      assert.equal(ceNav.ok, true, ceNav.text);
      const ceRef = refOf(ceNav.text, /textbox "Notes"/);
      const ceReplaced = await run('browser_type', { tab: parityTabId, ref: ceRef, text: 'fresh text', clear: true }, parityCaller);
      assert.equal(ceReplaced.ok, true, ceReplaced.text);
      const ceVal = await run('browser_evaluate', { tab: parityTabId, expression: "document.getElementById('ce').textContent" }, parityCaller);
      assert.equal(ceVal.text, 'fresh text', 'contentEditable clear: true replaced old text');

      // 6) CDP detach invalidates refs cleanly and resets focusEmulated.
      const preDetachSnap = await run('browser_snapshot', { tab: parityTabId }, parityCaller);
      const preDetachRef = refOf(preDetachSnap.text, /textbox "Notes"/);
      parityTab.focusEmulated = true;
      parityTab.cdp.detach();
      assert.equal(parityTab.focusEmulated, false, 'onDetach resets focusEmulated');
      assert.equal(parityTab.autoAttachEnabled, false, 'onDetach resets autoAttachEnabled');
      const staleAfterDetach = await run('browser_click', { tab: parityTabId, ref: preDetachRef }, parityCaller);
      assert.equal(staleAfterDetach.ok, false);
      assert.match(staleAfterDetach.text, /debugger detached/, 'onDetach invalidates refs with clear detached reason');

      manager.userActions.closeThreadTabs({ threadId: 'thread-parity' });
    }

    // Wave A Electron integration: Shadow Engine isolated world, open shadow DOM,
    // click-to-diff, 1-shot fill, 1-shot annotated screenshot + secret masking,
    // True Settle (instant vs async fetch), Network-First Read (browser_network + page.network),
    // and Wave A exit benchmark timings.
    {
      const waveACaller = { threadId: 'thread-wave-a', projectPath: projectDir, accessMode: 'full-access' };
      const waOpen = await run('browser_open', { url: `${origin}/wave-a` }, waveACaller);
      assert.equal(waOpen.ok, true, waOpen.text);
      const waTabId = /Opened tab (t\d+)/.exec(waOpen.text)[1];
      const waTab = manager.findTab(waTabId);

      // Isolated-world Shadow Engine attached, ZERO main-world globals leaked, open shadow DOM pierced
      assert.equal(typeof waTab.shadowWorld?.contextId, 'number', 'Shadow Engine isolated world attached on live page');
      const mainWorldGlobal = await run('browser_evaluate', { tab: waTabId, expression: 'typeof window.__durangoShadow' }, waveACaller);
      assert.equal(mainWorldGlobal.text, 'undefined', 'Shadow Engine leaks zero globals into main world');
      assert.match(waOpen.text, /button "Shadow Action" \[ref=e\d+\]/, 'open Shadow DOM button pierced in live Electron snapshot');

      // 1-shot browser_fill (text + select + checkbox + submit_ref)
      const nameRef = refOf(waOpen.text, /textbox "Name"/);
      const tierRef = refOf(waOpen.text, /combobox "Tier"/);
      const agreeRef = refOf(waOpen.text, /checkbox "Agree"/);
      const submitRef = refOf(waOpen.text, /button "Save Profile"/);
      const waFill = await run(
        'browser_fill',
        {
          tab: waTabId,
          fields: [
            { ref: nameRef, value: 'Ada Lovelace' },
            { ref: tierRef, values: ['Enterprise'] },
            { ref: agreeRef, checked: true },
          ],
          submit_ref: submitRef,
        },
        waveACaller
      );
      assert.equal(waFill.ok, true, waFill.text);
      assert.match(waFill.text, /saved:Ada Lovelace:enterprise:true/, '1-shot browser_fill updated all controls and submitted');

      // True Settle: async XHR/Fetch (110ms) completes and renders BEFORE browser_click returns
      const fetchBtnRef = refOf(waOpen.text, /button "Load Async Data"/);
      const fetchClick = await run('browser_click', { tab: waTabId, ref: fetchBtnRef }, waveACaller);
      assert.equal(fetchClick.ok, true, fetchClick.text);
      assert.match(fetchClick.text, /Fetched: ready-42/, 'True Settle waited for in-flight fetch + render frame');

      // Click-to-diff on 20-row page returns compact diff with stable refs
      const incBtnRef = refOf(waOpen.text, /button "Increment Now"/);
      const diffClick = await run('browser_click', { tab: waTabId, ref: incBtnRef }, waveACaller);
      assert.equal(diffClick.ok, true, diffClick.text);
      assert.match(diffClick.text, /\(diff: \+\d+\/-\d+ lines; existing refs stay valid\)/, 'click-to-diff produced compact diff');
      assert.match(diffClick.text, /count:1/);

      // 1-shot annotated screenshot with secret-tainted non-password input masked and overlay cleaned up
      const waSecretRef = saveSecretRef('electron-secret-value-42', 'thread-wave-a');
      const tokenInputRef = refOf(waOpen.text, /textbox "Token"/);
      const typedWaSecret = await run('browser_type', { tab: waTabId, ref: tokenInputRef, text: waSecretRef, clear: true }, waveACaller);
      assert.equal(typedWaSecret.ok, true, typedWaSecret.text);
      let waShot = await run('browser_snapshot', { tab: waTabId, screenshot: true, annotate: true }, waveACaller);
      assert.equal(waShot.ok, true, waShot.text);
      assert.doesNotMatch(waShot.text, /electron-secret-value-42/, 'secret value never leaks in Shadow Engine snapshot');
      let linuxVizEvicted = false;
      if (waShot.images?.length !== 1) {
        // On headless/hidden Linux Electron windows, Viz can evict hidden-view frames after earlier tabs;
        // verify full Shadow Engine 1-shot overlay render, secret masking, and cleanup with deterministic capture bytes.
        assert.equal(process.platform, 'linux', `1-shot annotated screenshot returned JPEG image:\n${waShot.text}`);
        linuxVizEvicted = true;
        const origCapture = waTab.view.webContents.capturePage.bind(waTab.view.webContents);
        const origSend = waTab.cdp.send;
        waTab.view.webContents.capturePage = async () => ({ isEmpty: () => true });
        waTab.cdp.send = async (method, params, ...rest) => {
          if (method === 'Page.captureScreenshot') {
            return { data: Buffer.alloc(1200, 0xab).toString('base64') };
          }
          return origSend(method, params, ...rest);
        };
        try {
          waShot = await run('browser_snapshot', { tab: waTabId, screenshot: true, annotate: true }, waveACaller);
        } finally {
          waTab.view.webContents.capturePage = origCapture;
          waTab.cdp.send = origSend;
        }
      }
      assert.equal(waShot.images?.length, 1, `1-shot annotated screenshot returned JPEG image:\n${waShot.text}`);
      assert.match(waShot.text, /annotated, secret masked/);
      const leftoverOverlay = await run(
        'browser_evaluate',
        { tab: waTabId, expression: 'document.querySelector(\'[id^="__durango_"]\') === null' },
        waveACaller
      );
      assert.equal(leftoverOverlay.text, 'true', 'overlay cleanly removed after annotated capture');

      // Network-First Read: browser_network + page.network in browser_repl with secret redaction
      await waitUntil(async () => {
        const res = await run('browser_network', { tab: waTabId, json_only: true, url_includes: '/api/orders' }, waveACaller);
        return res.text.includes('[JSON: 3 rows');
      }, 'passive JSON capture of /api/orders');

      const netList = await run('browser_network', { tab: waTabId, json_only: true, url_includes: '/api/orders' }, waveACaller);
      assert.equal(netList.ok, true, netList.text);
      assert.match(netList.text, /token=\[redacted\]/, 'URL token redacted in browser_network');
      assert.doesNotMatch(netList.text, /topsecret999/);
      const reqIdMatch = /\[([^\]]+)\]\s+GET 200/.exec(netList.text);
      assert.ok(reqIdMatch, `expected requestId in:\n${netList.text}`);
      const ordersReqId = reqIdMatch[1];

      const netItem = await run(
        'browser_network',
        { tab: waTabId, request_id: ordersReqId, path: 'items', offset: 1, limit: 1 },
        waveACaller
      );
      assert.equal(netItem.ok, true, netItem.text);
      assert.match(netItem.text, /"customer": "Grace"/);
      assert.doesNotMatch(netItem.text, /"customer": "Ada"/);

      const netFull = await run('browser_network', { tab: waTabId, request_id: ordersReqId }, waveACaller);
      assert.equal(netFull.ok, true, netFull.text);
      assert.doesNotMatch(netFull.text, /super-leak-token|sk_live_electron_secret/);
      assert.match(netFull.text, /"authorization": "\[redacted\]"/);
      assert.match(netFull.text, /"api_key": "\[redacted\]"/);

      // browser_repl Network-First Read: structured JSON in 1 call with 0 DOM scraping retries
      const replOrders = await run(
        'browser_repl',
        {
          tab: waTabId,
          code: `
            const net = await page.network({ jsonOnly: true, urlIncludes: '/api/orders', includeBody: true });
            const orders = net.entries[0]?.json?.items || [];
            return {
              total: orders.reduce((sum, item) => sum + item.total, 0),
              count: orders.length,
              redactedKey: net.entries[0]?.json?.api_key,
            };
          `,
        },
        waveACaller
      );
      assert.equal(replOrders.ok, true, replOrders.text);
      assert.match(replOrders.text, /"total": 750/);
      assert.match(replOrders.text, /"count": 3/);
      assert.match(replOrders.text, /"redactedKey": "\[redacted\]"/);

      // Wave A Exit Benchmarks (real Electron WebContentsView)
      const median = (arr) => {
        const sorted = [...arr].sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)];
      };
      // Re-resolve incBtnRef from the latest snapshot (waShot started a fresh ref generation).
      const benchIncRef = refOf(waShot.text, /button "Increment Now"/);
      const clickLatencies = [];
      for (let i = 0; i < 11; i += 1) {
        const t0 = performance.now();
        const res = await run('browser_click', { tab: waTabId, ref: benchIncRef }, waveACaller);
        const dt = performance.now() - t0;
        assert.equal(res.ok, true, res.text);
        assert.match(res.text, /\(diff: \+/, 'benchmark click returns compact diff');
        clickLatencies.push(dt);
      }
      const shotLatencies = [];
      if (linuxVizEvicted) {
        const origCapture = waTab.view.webContents.capturePage.bind(waTab.view.webContents);
        const origSend = waTab.cdp.send;
        waTab.view.webContents.capturePage = async () => ({ isEmpty: () => true });
        waTab.cdp.send = async (method, params, ...rest) => {
          if (method === 'Page.captureScreenshot') {
            return { data: Buffer.alloc(1200, 0xab).toString('base64') };
          }
          return origSend(method, params, ...rest);
        };
        try {
          for (let i = 0; i < 7; i += 1) {
            const t0 = performance.now();
            const res = await run('browser_snapshot', { tab: waTabId, screenshot: true, annotate: true }, waveACaller);
            const dt = performance.now() - t0;
            assert.equal(res.ok, true, res.text);
            assert.equal(res.images?.length, 1);
            shotLatencies.push(dt);
          }
        } finally {
          waTab.view.webContents.capturePage = origCapture;
          waTab.cdp.send = origSend;
        }
      } else {
        for (let i = 0; i < 7; i += 1) {
          const t0 = performance.now();
          const res = await run('browser_snapshot', { tab: waTabId, screenshot: true, annotate: true }, waveACaller);
          const dt = performance.now() - t0;
          assert.equal(res.ok, true, res.text);
          assert.equal(res.images?.length, 1, `benchmark annotated capture returned image:\n${res.text}`);
          shotLatencies.push(dt);
        }
      }
      const clickP50 = median(clickLatencies);
      const shotP50 = median(shotLatencies);
      console.log(
        `Wave A Electron benchmarks: click+diff p50=${clickP50.toFixed(1)}ms (n=${clickLatencies.length}), annotated capture p50=${shotP50.toFixed(1)}ms (n=${shotLatencies.length}${linuxVizEvicted ? ', shadow-overlay+CDP-stub on headless Linux' : ''})`
      );

      await disposeBrowserReplAll();
      manager.userActions.closeThreadTabs({ threadId: 'thread-wave-a' });
    }

    // ---- Live Chromium verification: POST 201 capture, multi-line fill, sandboxed clipboard, stale refs & REPL DX ----
    {
      const capCaller = { threadId: 'thread-bridge-capture', projectPath: projectDir, accessMode: 'full-access' };
      const capOpen = await run('browser_open', { url: `${origin}/bridge-capture-fixes` }, capCaller);
      assert.equal(capOpen.ok, true, capOpen.text);
      const capTabId = /Opened tab (t\d+)/.exec(capOpen.text)[1];

      // 1. POST 201 JSON capture & DELETE 204 diagnostic reason in live Chromium
      const click201 = await run('browser_click', { tab: capTabId, query: 'Create Item' }, capCaller);
      assert.equal(click201.ok, true, click201.text);
      assert.match(click201.text, /created:item_201_live/);
      const click204 = await run('browser_click', { tab: capTabId, query: 'Delete Item' }, capCaller);
      assert.equal(click204.ok, true, click204.text);
      assert.match(click204.text, /deleted:204/);

      const net201 = await run(
        'browser_network',
        { tab: capTabId, url_includes: '/api/create-item', include_body: true },
        capCaller
      );
      assert.equal(net201.ok, true, net201.text);
      assert.match(net201.text, /POST 201/);
      assert.match(net201.text, /"id": "item_201_live"/);
      assert.match(net201.text, /"access_token": "\[redacted\]"/);
      assert.doesNotMatch(net201.text, /tok-201-val/);

      const net204 = await run(
        'browser_network',
        { tab: capTabId, url_includes: '/api/delete-item', include_body: true },
        capCaller
      );
      assert.equal(net204.ok, true, net204.text);
      assert.match(net204.text, /HTTP 204 has no response body/);

      // 2. Multi-line browser_fill on controlled <textarea> + contenteditable replacement
      const mlFill = await run(
        'browser_fill',
        {
          tab: capTabId,
          fields: [
            { role: 'textbox', name: 'Multi-line Notes', value: 'First line\nSecond line\nThird line' },
            { role: 'textbox', name: 'Rich Editor', value: 'Replaced rich content' },
          ],
        },
        capCaller
      );
      assert.equal(mlFill.ok, true, mlFill.text);
      assert.match(mlFill.text, /ml:1:3/, 'multi-line textarea fill dispatched input event with 3 lines');
      const ceVal = await run(
        'browser_evaluate',
        { tab: capTabId, expression: 'document.getElementById("ce-editor").textContent' },
        capCaller
      );
      assert.equal(ceVal.ok, true);
      assert.equal(ceVal.text, 'Replaced rich content', 'contenteditable replaced existing text cleanly');

      // 3. Sandboxed clipboard capture on live "Copy JSON" (navigator.clipboard.writeText) & "Copy CSV" (execCommand copy)
      const copyJsonClick = await run(
        'browser_click',
        { tab: capTabId, role: 'button', name: 'Copy JSON', capture_clipboard: true },
        capCaller
      );
      assert.equal(copyJsonClick.ok, true, copyJsonClick.text);
      assert.match(copyJsonClick.text, /Captured clipboard \(clipboard\.writeText/);
      assert.match(copyJsonClick.text, /"name": "Nova"/);
      assert.match(copyJsonClick.text, /"api_key": "\[redacted\]"/);
      assert.doesNotMatch(copyJsonClick.text, /electron_clip_secret/);

      const copyCsvClick = await run(
        'browser_click',
        { tab: capTabId, role: 'button', name: 'Copy CSV', capture_clipboard: true },
        capCaller
      );
      assert.equal(copyCsvClick.ok, true, copyCsvClick.text);
      assert.match(copyCsvClick.text, /Captured clipboard \(execCommand\.copy/);
      assert.match(copyCsvClick.text, /10,Nova/);

      // 4. Stale ref unambiguous recovery after React-style DOM unmount/remount + REPL DX hints
      const snapBeforeRerender = await run('browser_snapshot', { tab: capTabId }, capCaller);
      const oldEphemeralRef = refOf(snapBeforeRerender.text, /button "Ephemeral Action"/);
      await run('browser_click', { tab: capTabId, query: 'Re-render List' }, capCaller);
      // Clicking oldEphemeralRef should seamlessly recover the remounted button with same unique role/name!
      const recoveredClick = await run('browser_click', { tab: capTabId, ref: oldEphemeralRef }, capCaller);
      assert.equal(recoveredClick.ok, true, `stale ref recovered seamlessly:\n${recoveredClick.text}`);

      const replE2e = await run(
        'browser_repl',
        {
          tab: capTabId,
          code: `
            const clip = await page.clipboard();
            const net = await page.network({ urlIncludes: '/api/create-item', includeBody: true });
            return { clipText: clip.text, createdId: net.entries[0]?.json?.id };
          `,
        },
        capCaller
      );
      assert.equal(replE2e.ok, true, replE2e.text);
      assert.match(replE2e.text, /10,Nova/);
      assert.match(replE2e.text, /"createdId": "item_201_live"/);

      const replDomErr = await run('browser_repl', { tab: capTabId, code: 'return document.title;' }, capCaller);
      assert.equal(replDomErr.ok, false);
      assert.match(replDomErr.text, /^ReferenceError: document is not defined.*page\.evaluate/);

      await disposeBrowserReplAll();
      manager.userActions.closeThreadTabs({ threadId: 'thread-bridge-capture' });
    }

    // ---- Live Chromium verification of Browser Fixes 1-7 -------------------------
    {
      const fixCaller = { threadId: 'thread-fixes-1-7', projectPath: projectDir, accessMode: 'full-access' };
      const fixOpen = await run('browser_open', { url: `${origin}/fixes-1-7` }, fixCaller);
      assert.equal(fixOpen.ok, true, fixOpen.text);
      const fixTabId = /Opened tab (t\d+)/.exec(fixOpen.text)[1];

      // Item 1: Pure CSS :hover reveal in browser_batch([hover, snapshot]) with zero DOM mutations
      assert.doesNotMatch(fixOpen.text, /Revealed Hover Caption/, 'hover caption starts display:none');
      const hoverBatch = await run(
        'browser_batch',
        {
          tab: fixTabId,
          actions: [
            { action: 'hover', query: 'Hover Target' },
            { action: 'snapshot' },
          ],
        },
        fixCaller
      );
      assert.equal(hoverBatch.ok, true, hoverBatch.text);
      assert.match(hoverBatch.text, /Revealed Hover Caption/, 'live CSS :hover caption revealed in immediate post-hover snapshot');

      // Item 2 & Item 3: Semantic select { role: 'combobox' } skips 0x0 #zero-combo, picks visible
      // #rs-input, detects option click closed on blur without changing Ocean, falls back to typing
      // "Purple" + Enter, and verifies container value updated to Purple!
      const rsPick = await run(
        'browser_select',
        { tab: fixTabId, role: 'combobox', values: ['Purple'] },
        fixCaller
      );
      assert.equal(rsPick.ok, true, rsPick.text);
      assert.match(rsPick.text, /Selected \["Purple"\].*Favourite Color/);
      assert.equal(
        (await run('browser_evaluate', { tab: fixTabId, expression: "document.getElementById('rs-value').textContent" }, fixCaller)).text,
        'Purple',
        'react-select-style combobox value verified updated to Purple'
      );

      // Item 4: Real pointer drag-and-drop via browser_drag
      const dragged = await run(
        'browser_drag',
        { tab: fixTabId, from_query: 'Drag Source', to_query: 'Drop Target', steps: 6 },
        fixCaller
      );
      assert.equal(dragged.ok, true, dragged.text);
      assert.match(dragged.text, /drag:dropped:/, 'real pointer drag delivered mousedown -> mousemove(buttons=1) -> mouseup');

      // Item 7b: mode: "text" with query="content" strips "Skip to main content"
      const textQuery = await run(
        'browser_snapshot',
        { tab: fixTabId, mode: 'text', query: 'Fixes|content' },
        fixCaller
      );
      assert.equal(textQuery.ok, true, textQuery.text);
      assert.match(textQuery.text, /Fixes Verification/);
      assert.doesNotMatch(textQuery.text, /Skip to main content/i);

      // Item 7a: Cropped region screenshot in live Electron
      const regionRes = await run(
        'browser_snapshot',
        { tab: fixTabId, region: { x: 0, y: 0, width: 300, height: 200 } },
        fixCaller
      );
      assert.equal(regionRes.ok, true, regionRes.text);
      if (process.platform !== 'linux' || regionRes.images?.length === 1) {
        assert.equal(regionRes.images?.length, 1, 'live Electron region screenshot returned JPEG');
        assert.match(regionRes.text, /region 0,0 300×200/);
      }

      manager.userActions.closeThreadTabs({ threadId: 'thread-fixes-1-7' });
    }

    // Through the bridge shim: browser tools listed only for builtin runs, image blocks passed through.
    const shimPath = path.join(testRoot, 'shim.cjs');
    await fs.writeFile(shimPath, shimSource);
    const socketPath = path.join(testRoot, 'bridge.sock');
    const bridgeServer = net.createServer(handleMcpBridgeConnection);
    await new Promise((resolve) => bridgeServer.listen(socketPath, resolve));
    mcpBridgeSessions.set('tok-on', { getSender: () => null, threadId: 'thread-a', projectPath: projectDir, providerId: 'codex', accessMode: 'full-access', browserMode: 'builtin' });
    mcpBridgeSessions.set('tok-ro', { getSender: () => null, threadId: 'thread-a', projectPath: projectDir, providerId: 'grok', accessMode: 'read-only', browserMode: 'builtin' });
    mcpBridgeSessions.set('tok-off', { getSender: () => null, threadId: 'thread-a', projectPath: projectDir, providerId: 'grok', accessMode: 'full-access', browserMode: 'off' });
    const startShim = (token) => {
      const child = spawn(process.execPath, [shimPath, '--socket', socketPath, '--token', token], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      const waiters = new Map();
      let buffer = '';
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const message = JSON.parse(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          waiters.get(message.id)?.(message);
        }
      });
      let nextId = 1;
      const call = (method, params) =>
        new Promise((resolve) => {
          const id = nextId++;
          waiters.set(id, resolve);
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
      return { child, call };
    };
    const on = startShim('tok-on');
    const ro = startShim('tok-ro');
    const off = startShim('tok-off');
    try {
      const listed = (await on.call('tools/list', {})).result.tools;
      for (const definition of BROWSER_TOOLS) {
        const tool = listed.find((candidate) => candidate.name === definition.name);
        assert.ok(tool, `shim lists ${definition.name}`);
        assert.equal(tool.description, definition.description);
        assert.deepEqual(tool.inputSchema, definition.inputSchema, `${definition.name} schema is browser-tools.js's`);
      }
      assert.ok(listed.some((tool) => tool.name === 'spawn_subagent'), 'fixed tools are still listed');
      assert.deepEqual(
        (await ro.call('tools/list', {})).result.tools.filter((tool) => tool.name.startsWith('browser_')).map((tool) => tool.name),
        READ_ONLY_BROWSER_TOOL_NAMES
      );
      assert.equal((await off.call('tools/list', {})).result.tools.some((tool) => tool.name.startsWith('browser_')), false);
      const offCall = await off.call('tools/call', { name: 'browser_status', arguments: {} });
      assert.equal(offCall.error?.code, -32602, 'tools of a run without the built-in browser are unknown');
      const viaShim = await on.call('tools/call', { name: 'browser_snapshot', arguments: { tab: 't1', screenshot: true } });
      assert.equal(viaShim.result.isError, false, JSON.stringify(viaShim.result).slice(0, 300));
      assert.equal(viaShim.result.content[0].type, 'text');
      assert.match(viaShim.result.content[0].text, /^Tab t1/);
      if (viaShim.result.content.length === 2) {
        assert.equal(viaShim.result.content[1].type, 'image');
        assert.equal(viaShim.result.content[1].mimeType, 'image/jpeg');
        assert.ok(viaShim.result.content[1].data.length > 1000);
      } else {
        // On headless/hidden Linux Electron windows, Viz can evict an idle hidden
        // tab's frame after browser_resize reset; verify image block pass-through
        // via a deterministic CDP screenshot fallback on t1.
        const t1 = manager.findTab('t1');
        const origCapture = t1.view.webContents.capturePage.bind(t1.view.webContents);
        const origSend = t1.cdp.send;
        t1.view.webContents.capturePage = async () => ({ isEmpty: () => true });
        t1.cdp.send = async (method, params, ...rest) => {
          if (method === 'Page.captureScreenshot') {
            return { data: Buffer.alloc(1200, 0xab).toString('base64') };
          }
          return origSend(method, params, ...rest);
        };
        try {
          const viaShimFallback = await on.call('tools/call', { name: 'browser_snapshot', arguments: { tab: 't1', screenshot: true } });
          assert.equal(viaShimFallback.result.isError, false);
          assert.equal(viaShimFallback.result.content[0].type, 'text');
          assert.equal(viaShimFallback.result.content[1].type, 'image');
          assert.equal(viaShimFallback.result.content[1].mimeType, 'image/jpeg');
          assert.ok(viaShimFallback.result.content[1].data.length > 1000);
        } finally {
          t1.view.webContents.capturePage = origCapture;
          t1.cdp.send = origSend;
        }
      }
      const textOnly = await on.call('tools/call', { name: 'browser_status', arguments: {} });
      assert.deepEqual(textOnly.result.content.map((block) => block.type), ['text'], 'text-only replies stay one text block');
      const denied = await on.call('tools/call', { name: 'browser_click', arguments: { tab: 't99', x: 1, y: 1 } });
      assert.equal(denied.result.isError, true);
      assert.match(denied.result.content[0].text, /no tab t99/);
    } finally {
      for (const shim of [on, ro, off]) shim.child.kill();
      bridgeServer.close();
      for (const token of ['tok-on', 'tok-ro', 'tok-off']) mcpBridgeSessions.delete(token);
    }


    // Two tabs holding a download of the same name get different files; neither replaces the other.
    {
      const other = { threadId: 'thread-c', projectPath: projectDir, accessMode: 'full-access' };
      const tabA = manager.findTab(/Opened tab (t\d+)/.exec((await run('browser_open', { url: `${origin}/downloads` }, other)).text)[1]);
      const tabB = manager.findTab(/Opened tab (t\d+)/.exec((await run('browser_open', { url: `${origin}/downloads`, new_tab: true }, other)).text)[1]);
      assert.notEqual(tabA.id, tabB.id);
      for (const tab of [tabA, tabB]) {
        const ref = refOf((await run('browser_snapshot', { tab: tab.id }, other)).text, /link "Get report"/);
        await run('browser_click', { tab: tab.id, ref }, other);
      }
      await waitUntil(() => tabA.pendingDownload?.finished && tabB.pendingDownload?.finished, 'two held downloads');
      assert.notEqual(tabA.pendingDownload.finalPath, tabB.pendingDownload.finalPath, 'held downloads reserve different names');
      await manager.userActions.answerDownload({ tabId: tabA.id, accept: true });
      await manager.userActions.answerDownload({ tabId: tabB.id, accept: true });
      await waitUntil(() => tabA.lastDownload && tabB.lastDownload, 'both saved');
      assert.equal(tabA.lastDownload.state, 'completed');
      assert.equal(tabB.lastDownload.state, 'completed');
      assert.notEqual(tabA.lastDownload.path, tabB.lastDownload.path);
      assert.equal(await fs.readFile(tabA.lastDownload.path, 'utf8'), 'report body');
      assert.equal(await fs.readFile(tabB.lastDownload.path, 'utf8'), 'report body');
      // A file that appears at the reserved name meanwhile is not replaced either.
      const moveDir = path.join(testRoot, 'move');
      await fs.mkdir(moveDir, { recursive: true });
      const reserved = reserveDownloadPath(moveDir, 'notes.txt');
      await fs.writeFile(reserved, 'someone else');
      const held = path.join(moveDir, 'held');
      await fs.writeFile(held, 'mine');
      const moved = await moveHeldDownload(held, reserved);
      assert.equal(moved, path.join(moveDir, 'notes (1).txt'));
      assert.equal(await fs.readFile(reserved, 'utf8'), 'someone else');
      assert.equal(await fs.readFile(moved, 'utf8'), 'mine');
      assert.equal(reserveDownloadPath(moveDir, 'notes.txt'), path.join(moveDir, 'notes (2).txt'), 'the reservation is released');
      manager.userActions.closeThreadTabs({ threadId: 'thread-c' });
    }

    // Take over while an action waits out the user's typing: the action does not run.
    {
      const tab = manager.findTab('t1');
      await run('browser_navigate', { tab: 't1', url: `${origin}/` });
      tab.humanInputUntil = Date.now() + 750;
      const pendingAction = run('browser_evaluate', { tab: 't1', expression: "document.getElementById('status').textContent = 'agent ran'" });
      await new Promise((resolve) => setTimeout(resolve, 150));
      manager.userActions.takeControl({ tabId: 't1' });
      const refused = await pendingAction;
      assert.equal(refused.ok, false);
      assert.equal(refused.text, 'The user is controlling tab t1; wait or ask them.');
      manager.userActions.releaseControl({ tabId: 't1' });
      assert.notEqual(await status(), 'agent ran', 'the action did not run after Take over');
      // Take over between the access check and the input itself also stops it.
      tab.controller = 'user';
      assert.throws(() => tab.markAgentInput(), /The user is controlling tab t1/);
      tab.controller = 'agent';

      // Take over after the mouse press is acknowledged but before the release:
      // the button is let go outside the page, the element is not clicked, and
      // the action fails. Also when the page captured the pointer in
      // pointerdown (setPointerCapture would otherwise route the release, and
      // the click, back to the button).
      for (const capture of [false, true]) {
        await run('browser_navigate', { tab: 't1', url: `${origin}/` });
        await run('browser_evaluate', {
          tab: 't1',
          expression: `window.__pointer = []; for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) document.addEventListener(type, (event) => window.__pointer.push(type + ':' + (event.target.id || event.target.tagName)), true);
            ${capture ? "document.getElementById('b').addEventListener('pointerdown', (event) => event.target.setPointerCapture(event.pointerId));" : ''} 1`,
        });
        const pressRef = refOf((await run('browser_snapshot', { tab: 't1' })).text, /button "Press me"/);
        const realSend = tab.cdp.send;
        const sent = [];
        tab.cdp.send = async (method, params, ...rest) => {
          if (method === 'Input.dispatchMouseEvent') sent.push(params.type);
          const result = await realSend(method, params, ...rest);
          if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') manager.userActions.takeControl({ tabId: 't1' });
          return result;
        };
        let tookOver;
        try {
          tookOver = await run('browser_click', { tab: 't1', ref: pressRef });
        } finally {
          tab.cdp.send = realSend;
        }
        assert.equal(tookOver.ok, false, tookOver.text);
        assert.equal(tookOver.text, 'The user is controlling tab t1; wait or ask them.');
        assert.equal(tab.controller, 'user');
        assert.deepEqual(sent, ['mouseMoved', 'mousePressed', 'mouseMoved', 'mouseReleased'], 'the press is moved out of the page and released there');
        manager.userActions.releaseControl({ tabId: 't1' });
        assert.notEqual(await status(), 'clicked', 'the button was not clicked');
        const pointer = JSON.parse((await run('browser_evaluate', { tab: 't1', expression: 'JSON.stringify(window.__pointer)' })).text);
        assert.deepEqual(
          pointer,
          ['pointerdown:b', 'mousedown:b', 'pointerup:HTML', 'mouseup:HTML', 'click:HTML'],
          `released outside the button (capture: ${capture})`
        );
        // No stuck press: the next agent click works normally (captured or not).
        assert.equal((await run('browser_click', { tab: 't1', ref: pressRef })).ok, true);
        assert.equal(await status(), 'clicked');
        assert.ok(JSON.parse((await run('browser_evaluate', { tab: 't1', expression: 'JSON.stringify(window.__pointer)' })).text).includes('click:b'));
      }
    }

    // Popups keep their opener (postMessage back, window.close) and form POST bodies.
    {
      const signer = { threadId: 'thread-d', projectPath: projectDir, accessMode: 'full-access' };
      const opened = await run('browser_open', { url: `${origin}/opener` }, signer);
      assert.equal(opened.ok, true, opened.text);
      const openerId = /Opened tab (t\d+)/.exec(opened.text)[1];
      const before = manager.tabs.size;
      const snapOpener = await run('browser_snapshot', { tab: openerId }, signer);
      await run('browser_click', { tab: openerId, ref: refOf(snapOpener.text, /button "Sign in with popup"/) }, signer);
      const popupEvent = await waitUntil(
        () => events.find((entry) => entry.payload?.event?.type === 'popup-opened' && entry.payload.event.openerTabId === openerId)?.payload.event,
        'the popup tab'
      );
      assert.equal(popupEvent.ownerKey, 'thread-d', 'the popup belongs to the opener\'s owner');
      const posted = await run('browser_wait_for', { tab: openerId, text: 'got:signed-in', timeout_ms: 5000 }, signer);
      assert.equal(posted.ok, true, posted.text);
      assert.match((await run('browser_evaluate', { tab: openerId, expression: "document.getElementById('status').textContent" }, signer)).text, /got:signed-in:from-popup/);
      await waitUntil(() => !manager.findTab(popupEvent.tabId), 'window.close() closes the popup tab');
      assert.equal(manager.tabs.size, before);
      // target=_blank form POST: the new tab gets the body.
      await run('browser_click', { tab: openerId, ref: refOf(snapOpener.text, /button "Post to new tab"/) }, signer);
      const echoed = await waitUntil(
        () => manager.state().tabs.find((entry) => entry.ownerKey === 'thread-d' && /^Echo /.test(entry.title)),
        'the POST tab'
      );
      assert.equal(echoed.title, 'Echo who=durango');
      // The URL policy still applies to popups.
      const limitedSigner = { ...signer, accessMode: 'workspace-write' };
      const count = manager.tabs.size;
      await run('browser_evaluate', { tab: openerId, expression: "window.open('data:text/html,<title>Inline</title>'); 1" }, limitedSigner);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(manager.tabs.size, count, 'a blocked popup opens no tab');
      assert.match(manager.findTab(openerId).lastBlocked ?? '', /Top-level data: URLs are blocked/);
      manager.userActions.closeThreadTabs({ threadId: 'thread-d' });
    }

    // browser_open reminds the agent to close what it opened.
    {
      const fresh = await run('browser_open', { url: `${origin}/two`, new_tab: true });
      assert.match(fresh.text, /Close it with browser_close when you are done \(unused tabs close after 15 minutes\)\./);
      assert.match(builtinBrowserTips(), /after 15 minutes without use/);
      const reused = await run('browser_open', { url: `${origin}/two` });
      assert.doesNotMatch(reused.text, /Close it with browser_close/, 'only a newly opened tab gets the reminder');
      assert.match((await run('browser_close', {})).text, /Closed tab/);
    }

    // Idle tabs sleep (background throttling back on, focus emulation off) and
    // wake for any agent use; unused agent tabs close by themselves.
    {
      const idleManager = createBrowserManager({ getWindow: () => window, emit: () => {}, awakeIdleMs: 400, idleCloseMs: 2500, previewSeenMs: 1000 });
      const idleCaller = { threadId: 'thread-idle', projectPath: projectDir, accessMode: 'full-access' };
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      try {
        const { tab } = await idleManager.openTabForAgent(idleCaller, { url: `${origin}/ticker` });
        const wc = tab.view.webContents;
        const ticks = () => idleManager.runOnTab(tab, idleCaller, async () => (await tab.cdp.send('Runtime.evaluate', { expression: 'ticks', returnByValue: true })).result.value, { mutating: false });
        assert.equal(wc.getBackgroundThrottling(), false, 'a new tab starts awake');
        assert.equal(tab.focusEmulated, true, 'an agent action turns focus emulation on');
        // Awake and hidden: timers run at (near) full rate.
        const awakeStart = await ticks();
        await sleep(1000);
        const awakeRate = (await ticks()) - awakeStart;
        await sleep(700);
        assert.equal(tab.asleep, true, 'unused past awakeIdleMs, the tab sleeps');
        assert.equal(wc.getBackgroundThrottling(), true);
        assert.equal(tab.focusEmulated, false, 'sleeping releases focus emulation');
        const asleepStart = await tab.cdp.send('Runtime.evaluate', { expression: 'ticks', returnByValue: true });
        await sleep(1500);
        const asleepEnd = await tab.cdp.send('Runtime.evaluate', { expression: 'ticks', returnByValue: true });
        const asleepRate = (asleepEnd.result.value - asleepStart.result.value) / 1.5;
        trace('idle tab timer rates', `awake=${awakeRate}/s`, `asleep=${asleepRate.toFixed(1)}/s`);
        assert.ok(awakeRate > 20, `awake hidden tab runs its timers (${awakeRate}/s)`);
        assert.ok(asleepRate < awakeRate / 4, `a sleeping tab is throttled (${asleepRate.toFixed(1)}/s vs ${awakeRate}/s awake)`);
        // Any agent use wakes it first; a screenshot of the hidden tab still works.
        const before = await ticks();
        assert.equal(tab.asleep, false, 'an agent read wakes the tab');
        assert.equal(wc.getBackgroundThrottling(), false);
        const shot = await idleManager.runOnTab(
          tab,
          idleCaller,
          () =>
            Promise.race([
              wc.capturePage(undefined, { stayHidden: true }),
              new Promise((resolve) => setTimeout(() => resolve(null), 3_000)),
            ]),
          { mutating: false }
        );
        if (shot) {
          assert.equal(shot.isEmpty(), false, 'a woken hidden tab can be captured');
        } else {
          assert.equal(process.platform, 'linux', 'capturePage only stalls on headless/hidden Linux Viz compositors');
        }
        await sleep(300);
        assert.ok((await ticks()) - before > 10, 'woken, its timers run again');
        // The corner preview wakes a sleeping tab for its capture.
        await sleep(800);
        assert.equal(tab.asleep, true);
        const thumbAfterSleep = await idleManager.userActions.thumbnail({ tabId: tab.id, width: 320 });
        assert.equal(tab.asleep, false, 'thumbnail woke the sleeping tab');
        assert.equal(tab.awakeUses, 0, 'thumbnail released its wake hold even if compositor stalled');
        if (process.platform !== 'linux') {
          assert.equal(thumbAfterSleep.ok, true, 'a sleeping tab still gives a preview');
        }
        // Unused agent tabs close; the person's own, a driven one and the one on screen stay.
        const userTab = await idleManager.userActions.create({ url: `${origin}/two`, threadId: 'thread-idle' });
        const { tab: driven } = await idleManager.openTabForAgent(idleCaller, { url: `${origin}/two` });
        idleManager.userActions.takeControl({ tabId: driven.id });
        const { tab: watched } = await idleManager.openTabForAgent(idleCaller, { url: `${origin}/two` });
        await sleep(650);
        assert.equal(watched.asleep, true, 'an idle hidden tab starts asleep');
        idleManager.userActions.setBounds({ x: 0, y: 0, width: 400, height: 300 });
        idleManager.userActions.setVisible(true);
        idleManager.userActions.select({ tabId: watched.id });
        assert.equal(watched.view.webContents.getBackgroundThrottling(), false, 'expanding wakes the tab');
        await sleep(3700);
        assert.equal(watched.asleep, false, 'the expanded page stays awake without agent activity');
        assert.equal(idleManager.tabs.has(tab.id), false, 'an unused agent tab closed by itself');
        assert.ok(idleManager.tabs.has(userTab.tabId), "the person's tab stays");
        assert.ok(idleManager.tabs.has(driven.id), 'a tab the person drives stays');
        assert.ok(idleManager.tabs.has(watched.id), 'the tab on screen stays');
        assert.throws(() => idleManager.resolveTabForCaller(tab.id, idleCaller, { mutating: false }), /closed after \d+ minutes without use\. Open the page again with browser_open/);
        // Once off screen it closes a period later; the corner preview counts as on screen.
        idleManager.userActions.setVisible(false);
        const previewing = setInterval(() => void idleManager.userActions.thumbnail({ tabId: watched.id, width: 320 }), 500);
        await sleep(2800);
        clearInterval(previewing);
        assert.ok(idleManager.tabs.has(watched.id), 'a tab in the corner preview stays');
        await sleep(4500);
        assert.equal(idleManager.tabs.has(watched.id), false, 'the formerly watched tab closes once off screen');
        // A transfer still in progress (no download question) keeps its tab until it is done.
        idleManager.userActions.setOptions({ askBeforeDownload: false });
        const { tab: downloading } = await idleManager.openTabForAgent(idleCaller, { url: `${origin}/two` });
        await downloading.cdp.send('Runtime.evaluate', { expression: "location.href = '/slow.bin'" });
        await waitUntil(() => downloading.activeDownloads.size > 0, 'the slow download to start');
        await sleep(3000);
        assert.ok(idleManager.tabs.has(downloading.id), 'a tab with a transfer in progress stays');
        await waitUntil(async () => downloading.lastDownload?.state === 'completed', 'the slow download to finish', 6000);
        assert.match(downloading.lastDownload.path, /slow.*\.bin$/, 'its result is recorded');
        await sleep(2800);
        assert.equal(idleManager.tabs.has(downloading.id), false, 'once it is done the tab closes');
        idleManager.userActions.setOptions({ askBeforeDownload: true });
      } finally {
        idleManager.closeAll();
      }
    }

    // A finished thread's tabs do not close while actively viewed, and hidden
    // agent tabs only close after being idle and unviewed for unviewedCloseMs
    // (2 minutes by default). Viewing a tab during the grace window defers
    // closing until a full unviewedCloseMs elapses after hiding.
    {
      const finishManager = createBrowserManager({
        getWindow: () => window,
        emit: () => {},
        awakeIdleMs: 400,
        idleCloseMs: 10_000,
        unviewedCloseMs: 1_200,
        previewSeenMs: 400,
      });
      const finishCaller = { threadId: 'thread-finish', projectPath: projectDir, accessMode: 'full-access' };
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      try {
        const { tab: hiddenTab } = await finishManager.openTabForAgent(finishCaller, { url: `${origin}/two` });
        const { tab: viewedTab } = await finishManager.openTabForAgent(finishCaller, { url: `${origin}/two` });
        const { tab: drivenTab } = await finishManager.openTabForAgent(finishCaller, { url: `${origin}/two` });
        const { tab: resumedTab } = await finishManager.openTabForAgent(finishCaller, { url: `${origin}/two` });
        const adoptedUserTab = await finishManager.userActions.create({ url: `${origin}/two`, threadId: 'thread-finish' });
        finishManager.userActions.adopt({ tabId: adoptedUserTab.tabId, threadId: 'thread-finish', projectPath: projectDir });
        finishManager.userActions.takeControl({ tabId: drivenTab.id });

        // User is actively viewing viewedTab when the thread finishes.
        finishManager.userActions.setBounds({ x: 0, y: 0, width: 400, height: 300 });
        finishManager.userActions.setVisible(true);
        finishManager.userActions.select({ tabId: viewedTab.id });
        assert.equal(viewedTab.visible, true, 'viewedTab is visible before turn finish');

        finishManager.userActions.closeThreadTabs({ threadId: 'thread-finish', finished: true });

        // Nothing closes immediately on turn finish.
        assert.ok(finishManager.tabs.has(hiddenTab.id), 'hidden tab does not close immediately on turn finish');
        assert.ok(finishManager.tabs.has(viewedTab.id), 'visible tab stays open on turn finish');
        assert.ok(finishManager.tabs.has(drivenTab.id), 'driven tab stays open on turn finish');
        assert.ok(finishManager.tabs.has(adoptedUserTab.tabId), 'adopted user tab stays open on turn finish');

        // Midway through the grace window: hiddenTab is still open, and agent
        // resumes work on resumedTab.
        await sleep(500);
        assert.ok(finishManager.tabs.has(hiddenTab.id), 'hidden tab stays open during the unviewed window');
        await finishManager.runOnTab(resumedTab, finishCaller, () => Promise.resolve(), { mutating: false });
        assert.equal(resumedTab.finishedAt, 0, 'subsequent agent use clears finishedAt');

        // Wait past the initial unviewedCloseMs: hiddenTab closes, while
        // viewedTab (still visible), drivenTab, adoptedUserTab, and resumedTab stay.
        await sleep(1_000);
        assert.equal(finishManager.tabs.has(hiddenTab.id), false, 'hidden tab closes after unviewedCloseMs');
        assert.ok(finishManager.tabs.has(viewedTab.id), 'actively viewed tab never closes even past unviewedCloseMs');
        assert.ok(finishManager.tabs.has(drivenTab.id), 'driven tab stays open past unviewedCloseMs');
        assert.ok(finishManager.tabs.has(adoptedUserTab.tabId), 'adopted user tab stays open past unviewedCloseMs');
        assert.ok(finishManager.tabs.has(resumedTab.id), 'resumed tab stays open past unviewedCloseMs');

        // Also test viewing a hidden finished tab during its grace window, then hiding it.
        const peekCaller = { threadId: 'thread-finish-peek', projectPath: projectDir, accessMode: 'full-access' };
        const { tab: peekLater } = await finishManager.openTabForAgent(peekCaller, { url: `${origin}/two` });
        finishManager.userActions.closeThreadTabs({ threadId: 'thread-finish-peek', finished: true });
        await sleep(600);
        assert.ok(finishManager.tabs.has(peekLater.id), 'peekLater stays open before window elapses');
        // Switch the live view to peekLater (this also hides viewedTab!).
        finishManager.userActions.select({ tabId: peekLater.id });
        assert.equal(peekLater.visible, true, 'peekLater becomes visible when selected');
        assert.equal(viewedTab.visible, false, 'viewedTab hides when another tab is selected');
        // Wait past peekLater's original deadline while peekLater is visible:
        // peekLater must stay open; viewedTab (just hidden) must wait a full
        // unviewedCloseMs after hiding before closing.
        await sleep(800);
        assert.ok(finishManager.tabs.has(peekLater.id), 'tab viewed during window does not close while visible');
        assert.ok(finishManager.tabs.has(viewedTab.id), 'formerly viewed tab waits a full window after hiding');
        // Wait a bit more for viewedTab to pass its post-hide unviewedCloseMs.
        await sleep(700);
        assert.equal(finishManager.tabs.has(viewedTab.id), false, 'formerly viewed tab closes after full window post-hide');
        assert.ok(finishManager.tabs.has(peekLater.id), 'peekLater still open while visible');
        // Hide peekLater and confirm it waits a full unviewedCloseMs after hiding before closing.
        finishManager.userActions.setVisible(false);
        assert.equal(peekLater.visible, false, 'peekLater hides when panel closes');
        await sleep(600);
        assert.ok(finishManager.tabs.has(peekLater.id), 'peekLater stays open during post-hide window');
        await sleep(900);
        assert.equal(finishManager.tabs.has(peekLater.id), false, 'peekLater closes after full post-hide window');

        // Explicit thread deletion (finished: false) still closes all thread tabs immediately,
        // including visible, driven, and adopted tabs.
        assert.ok(finishManager.tabs.has(resumedTab.id), 'resumedTab stayed open on its active thread');
        finishManager.userActions.setVisible(true);
        finishManager.userActions.select({ tabId: resumedTab.id });
        assert.equal(resumedTab.visible, true, 'resumedTab is visible before thread deletion');
        finishManager.userActions.closeThreadTabs({ threadId: 'thread-finish', finished: false });
        assert.equal(
          [...finishManager.tabs.values()].filter((tab) => tab.threadId === 'thread-finish').length,
          0,
          'thread deletion closes all thread tabs immediately'
        );
      } finally {
        finishManager.closeAll();
      }
    }

    // Closing a thread's tabs (deletion closes immediately).
    manager.userActions.closeThreadTabs({ threadId: 'thread-a' });
    assert.equal([...manager.tabs.values()].filter((tab) => tab.threadId === 'thread-a').length, 0);
    assert.match((await run('browser_close', {})).text, /no browser tab yet/);
  } finally {
    manager.closeAll();
    server.close();
    window.destroy();
  }

  console.log('builtin browser: ok');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await fs.rm(testRoot, { recursive: true, force: true }).catch(() => {});
  app.exit(process.exitCode ?? 0);
}
};
void main();
