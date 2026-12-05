// Renderer security hardening checks: CSP (prod, Vite dev HMR across IPv4/IPv6/
// HTTPS/LAN, header scoping) and exhaustive shell.openExternal source audit.
// Plain Node: no Electron needed.
//
//   node --no-warnings scripts/test-renderer-security.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ATTACHMENT_RESPONSE_CSP,
  ATTACHMENT_SVG_RESPONSE_CSP,
  RENDERER_CSP_DEV,
  RENDERER_CSP_PROD,
  buildRendererCsp,
  rendererCspResponseHeaders,
  rewriteIndexHtmlCsp,
} from '../src/renderer-csp.js';
import { createAttachmentProtocolHandler } from '../src/main/attachment-protocol.js';
import { DEFAULT_DEV_WEB_URL, DEFAULT_PACKAGED_WEB_URL, resolveDurangoWebUrl } from '../src/main/web-origin.js';
import { rendererDevCspPlugin } from '../vite.renderer.config.mjs';
import {
  MCP_APP_FRAME_PROTOCOL,
  buildMcpAppCsp,
  sanitizeCspDomain,
  sanitizeMcpAppCsp,
} from '../src/mcp-app-csp.js';
import {
  clearMcpAppFrames,
  clearMcpAppResourceHandles,
  createMcpAppFrame,
  handleMcpAppFrameRequest,
  issueMcpAppResourceHandle,
  revokeMcpAppFrame,
} from '../src/main/mcp-apps.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const codeRoot = path.resolve(here, '..');

// --- 1. Renderer CSP (index.html + Vite dev plugin + main.js headers) --------

const indexHtml = await fs.readFile(path.join(codeRoot, 'index.html'), 'utf8');
const extractMetaCsp = (html) => {
  const match = html.match(
    /<meta\b[^>]*\bhttp-equiv\s*=\s*"Content-Security-Policy"[^>]*\bcontent\s*=\s*"([^"]+)"[^>]*\/?>/i
  );
  return match?.[1] ?? null;
};

const prodMetaCsp = extractMetaCsp(indexHtml);
assert.ok(prodMetaCsp, 'code/index.html declares a Content-Security-Policy meta tag');
assert.equal(prodMetaCsp, RENDERER_CSP_PROD, 'index.html meta CSP matches RENDERER_CSP_PROD verbatim');

// Production CSP directives.
assert.match(RENDERER_CSP_PROD, /default-src 'self'/);
assert.doesNotMatch(RENDERER_CSP_PROD, /unsafe-eval/, 'prod CSP never allows eval');
assert.doesNotMatch(RENDERER_CSP_PROD, /frame-ancestors/, 'meta CSP omits frame-ancestors (HTTP-only)');
assert.match(RENDERER_CSP_PROD, /style-src 'self' 'unsafe-inline'/);
assert.doesNotMatch(RENDERER_CSP_PROD, /style-src[^;]*https?:/, 'remote stylesheets are blocked');
assert.match(RENDERER_CSP_PROD, /img-src[^;]*orion-attachment:/);
assert.match(RENDERER_CSP_PROD, /img-src[^;]*orion-source-attachment:/);
assert.match(RENDERER_CSP_PROD, /img-src[^;]*data:/);
assert.match(RENDERER_CSP_PROD, /img-src[^;]*blob:/);
assert.match(RENDERER_CSP_PROD, /img-src[^;]*https:/);
assert.doesNotMatch(RENDERER_CSP_PROD, /img-src[^;]*\bhttp:/, 'prod img-src blocks cleartext http:');
assert.match(RENDERER_CSP_PROD, /media-src[^;]*orion-attachment:/);
assert.match(RENDERER_CSP_PROD, /media-src[^;]*blob:/);
assert.match(RENDERER_CSP_PROD, /media-src[^;]*https:/);
assert.doesNotMatch(RENDERER_CSP_PROD, /media-src[^;]*\bhttp:/, 'prod media-src blocks cleartext http:');
assert.match(RENDERER_CSP_PROD, /worker-src 'self' blob:/);
assert.match(RENDERER_CSP_PROD, /frame-src 'self' orion-attachment:/);
assert.match(RENDERER_CSP_PROD, /object-src 'none'/);
assert.match(RENDERER_CSP_PROD, /base-uri 'self'/);
assert.match(RENDERER_CSP_PROD, /form-action 'none'/);
assert.doesNotMatch(RENDERER_CSP_PROD, /connect-src[^;]*https?:/, 'prod renderer cannot fetch remote origins directly');
assert.doesNotMatch(RENDERER_CSP_PROD, /connect-src[^;]*wss?:/, 'prod renderer cannot open WebSockets');

// Dev-mode CSP fallback covers IPv4, IPv6, HTTP, and HTTPS localhost/loopback.
for (const expectedOrigin of [
  'http://localhost:*',
  'https://localhost:*',
  'http://127.0.0.1:*',
  'http://[::1]:*',
  'ws://localhost:*',
  'wss://localhost:*',
  'ws://127.0.0.1:*',
  'ws://[::1]:*',
]) {
  assert.ok(RENDERER_CSP_DEV.includes(expectedOrigin), `RENDERER_CSP_DEV includes ${expectedOrigin}`);
}
assert.doesNotMatch(RENDERER_CSP_DEV, /unsafe-eval/);

// Exercise the actual Vite transformIndexHtml plugin against real code/index.html.
const devPlugin = rendererDevCspPlugin();
assert.equal(
  extractMetaCsp(devPlugin.transformIndexHtml(indexHtml, {})),
  RENDERER_CSP_PROD,
  'prod build leaves index.html CSP untouched'
);
assert.equal(
  extractMetaCsp(devPlugin.transformIndexHtml(indexHtml, { server: {} })),
  RENDERER_CSP_DEV,
  'dev serve without resolvedUrls falls back to RENDERER_CSP_DEV'
);
const ipv6DevHtml = devPlugin.transformIndexHtml(indexHtml, {
  server: { resolvedUrls: { local: ['http://[::1]:5173/'], network: [] } },
});
assert.match(extractMetaCsp(ipv6DevHtml) ?? '', /connect-src[^;]*http:\/\/\[::1\]:5173 ws:\/\/\[::1\]:5173/);
const httpsLanDevHtml = devPlugin.transformIndexHtml(indexHtml, {
  server: { resolvedUrls: { local: ['https://localhost:5173/'], network: ['https://192.168.1.10:5173/'] } },
});
const httpsLanCsp = extractMetaCsp(httpsLanDevHtml) ?? '';
assert.match(httpsLanCsp, /connect-src[^;]*https:\/\/localhost:5173 wss:\/\/localhost:5173/);
assert.match(httpsLanCsp, /connect-src[^;]*https:\/\/192\.168\.1\.10:5173 wss:\/\/192\.168\.1\.10:5173/);

const devFromUrl = buildRendererCsp({ devServerUrl: 'http://localhost:5173', includeFrameAncestors: true });
assert.match(devFromUrl, /connect-src[^;]*http:\/\/localhost:5173/);
assert.match(devFromUrl, /connect-src[^;]*ws:\/\/localhost:5173/);
assert.match(devFromUrl, /connect-src[^;]*ws:\/\/127\.0\.0\.1:\*/);
assert.match(devFromUrl, /connect-src[^;]*ws:\/\/\[::1\]:\*/);
assert.match(devFromUrl, /img-src[^;]*http:\/\/localhost:\*/);
assert.match(devFromUrl, /media-src[^;]*http:\/\/127\.0\.0\.1:\*/);
assert.match(devFromUrl, /frame-ancestors 'none'/);

// HTTP dev header and Vite <meta> CSP share loopback origins even when dev hostnames differ.
const devHeader = rendererCspResponseHeaders(
  { resourceType: 'mainFrame', webContentsId: 1, responseHeaders: {} },
  { isMainWindow: (id) => id === 1, devServerUrl: 'http://localhost:5173' }
);
assert.match(devHeader['Content-Security-Policy'][0], /connect-src[^;]*ws:\/\/127\.0\.0\.1:\*/);
assert.match(devHeader['Content-Security-Policy'][0], /connect-src[^;]*ws:\/\/\[::1\]:\*/);

// rewriteIndexHtmlCsp uses a function replacer so "$" sequences in CSP are never interpreted.
const dollarRewritten = rewriteIndexHtmlCsp(indexHtml, "default-src 'self' $& $1");
assert.equal(extractMetaCsp(dollarRewritten), "default-src 'self' $& $1");

// Header injection applies ONLY to main-frame responses of tracked main windows and fails closed.
const mainHeaders = rendererCspResponseHeaders(
  {
    resourceType: 'mainFrame',
    webContentsId: 1,
    responseHeaders: { 'content-security-policy': ['old'], 'X-Test': ['1'] },
  },
  { isMainWindow: (id) => id === 1, devServerUrl: null }
);
assert.ok(mainHeaders);
assert.equal(mainHeaders['content-security-policy'], undefined, 'replaces case-variant CSP headers');
assert.deepEqual(mainHeaders['X-Test'], ['1']);
assert.equal(
  mainHeaders['Content-Security-Policy'][0],
  buildRendererCsp({ includeFrameAncestors: true })
);

assert.equal(
  rendererCspResponseHeaders({ resourceType: 'mainFrame', webContentsId: 1, responseHeaders: {} }),
  null,
  'fails closed when isMainWindow predicate is omitted'
);
assert.equal(
  rendererCspResponseHeaders(
    { resourceType: 'subFrame', webContentsId: 1, responseHeaders: {} },
    { isMainWindow: (id) => id === 1 }
  ),
  null,
  'never overwrites CSP on subframes (srcdoc visuals/themes, PDF iframes)'
);
assert.equal(
  rendererCspResponseHeaders(
    { resourceType: 'mainFrame', webContentsId: 99, responseHeaders: {} },
    { isMainWindow: (id) => id === 1 }
  ),
  null,
  'never applies renderer CSP to built-in browser WebContentsViews'
);

// --- 2. Exhaustive shell.openExternal source audit --------------------------

// Exhaustive audit: every shell.openExternal( call across code/src/ must be
// guarded by externalWebUrl, openExternalWebUrl, or the explicit macOS
// x-apple.systempreferences: allowlist.
const walkFiles = async (dir) => {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walkFiles(full)));
    else if (/\.(?:js|mjs|cjs|ts|tsx)$/.test(entry.name)) files.push(full);
  }
  return files;
};

const srcFiles = await walkFiles(path.join(codeRoot, 'src'));
let totalOpenExternalCalls = 0;
for (const file of srcFiles) {
  const rel = path.relative(codeRoot, file);
  const content = await fs.readFile(file, 'utf8');
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].includes('shell.openExternal(')) continue;
    totalOpenExternalCalls += 1;
    const context = lines.slice(Math.max(0, i - 6), i + 1).join('\n');
    const isGuarded =
      /openExternalWebUrl\(/.test(context) ||
      /externalWebUrl\(/.test(context) ||
      /externalUrl\(/.test(context) ||
      /startsWith\('x-apple\.systempreferences:'\)/.test(context);
    assert.ok(
      isGuarded,
      `Unvalidated shell.openExternal call at ${rel}:${i + 1}:\n${context}`
    );
  }
}
assert.ok(totalOpenExternalCalls >= 10, `expected to audit all shell.openExternal sites (found ${totalOpenExternalCalls})`);

const mainSource = await fs.readFile(path.join(codeRoot, 'src/main.js'), 'utf8');
assert.match(mainSource, /attachMainWindowCsp\(mainWindow\)/);

// --- 4. MCP Apps v2 isolated origin CSP, token gating & main CSP integrity ---

// Main renderer CSP is NOT weakened: only frame-src adds durango-mcp-app:;
// script-src, style-src, connect-src, img-src, media-src stay strict.
assert.match(RENDERER_CSP_PROD, /frame-src 'self' orion-attachment: durango-mcp-app:/);
assert.match(RENDERER_CSP_PROD, /script-src 'self' 'unsafe-inline';/);
assert.doesNotMatch(RENDERER_CSP_PROD, /script-src[^;]*https?:/);
assert.doesNotMatch(RENDERER_CSP_PROD, /script-src[^;]*durango-mcp-app:/);
assert.doesNotMatch(RENDERER_CSP_PROD, /connect-src[^;]*durango-mcp-app:/);
assert.doesNotMatch(RENDERER_CSP_PROD, /img-src[^;]*durango-mcp-app:/);
assert.match(mainSource, /scheme:\s*MCP_APP_FRAME_PROTOCOL/);
assert.match(mainSource, /protocol\.handle\(MCP_APP_FRAME_PROTOCOL,\s*\(request\)\s*=>\s*handleMcpAppFrameRequest\(request\)\)/);

// Invalid / malicious _meta.ui.csp entries are rejected fail-closed.
for (const malicious of [
  '*',
  'https://*',
  'https://*.com',
  'https://*.localhost',
  'https://*.127.0.0.1',
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'file:///etc/passwd',
  'http://127.0.0.1',
  'http://127.0.0.1:8418',
  'http://localhost:3000',
  'https://127.0.0.1',
  'https://localhost',
  'https://sub.localhost',
  'https://service.local',
  'https://169.254.169.254',
  'https://10.0.0.1',
  'https://172.16.0.5',
  'https://192.168.1.10',
  'https://[::1]',
  'https://2130706433',
  'https://0x7f000001',
  'http://cdn.example.com',
  'ws://127.0.0.1:9222',
  'ws://live.example.com',
  'https://ok.example\r\nX-Injected: 1',
  'https://ok.example\nContent-Security-Policy: *',
  "https://ok.example; script-src 'unsafe-eval'",
  "'unsafe-eval'",
  "'self'",
  'https://user:pass@cdn.example.com',
  'orion-attachment://local',
  'durango-mcp-app://view/mcpv_abc',
]) {
  assert.equal(
    sanitizeCspDomain(malicious, { allowWebSocket: true }),
    null,
    `sanitizeCspDomain must reject malicious entry: ${JSON.stringify(malicious)}`
  );
}

const sanitizedCsp = sanitizeMcpAppCsp({
  resourceDomains: ['https://cdn.example.com/assets', 'http://127.0.0.1', '*', 'javascript:alert(1)'],
  connectDomains: ['https://api.example.com/v1', 'wss://rt.example.com', 'https://169.254.169.254', "https://bad.test\r\nX: 1"],
  frameDomains: ['https://embed.example.com', 'file:///etc/passwd'],
  baseUriDomains: ['https://base.example.com', 'data:text/html'],
});
assert.deepEqual(sanitizedCsp, {
  resourceDomains: ['https://cdn.example.com'],
  connectDomains: ['https://api.example.com', 'wss://rt.example.com'],
  frameDomains: ['https://embed.example.com'],
  baseUriDomains: ['https://base.example.com'],
});

const builtIsolatedCsp = buildMcpAppCsp(sanitizedCsp);
assert.match(builtIsolatedCsp, /script-src 'unsafe-inline' https:\/\/cdn\.example\.com;/);
assert.match(builtIsolatedCsp, /connect-src https:\/\/api\.example\.com wss:\/\/rt\.example\.com;/);
assert.match(builtIsolatedCsp, /frame-src https:\/\/embed\.example\.com;/);
assert.match(builtIsolatedCsp, /base-uri https:\/\/base\.example\.com;/);
assert.match(builtIsolatedCsp, /object-src 'none'/);
assert.match(builtIsolatedCsp, /form-action 'none'/);
assert.doesNotMatch(builtIsolatedCsp, /unsafe-eval|127\.0\.0\.1|169\.254|javascript:|file:|[\r\n]/);

// Unauthenticated, malformed, expired, and unknown view tokens fail closed (403/404/405).
clearMcpAppFrames();
clearMcpAppResourceHandles();

const unknownResp = handleMcpAppFrameRequest(
  new Request(`${MCP_APP_FRAME_PROTOCOL}://view/mcpv_unknown_token_1234567890`)
);
assert.equal(unknownResp.status, 404);
assert.equal(unknownResp.headers.get('content-security-policy'), "default-src 'none'");

const badPathResp = handleMcpAppFrameRequest(new Request(`${MCP_APP_FRAME_PROTOCOL}://view/../../etc/passwd`));
assert.equal(badPathResp.status, 403);

const queryResp = handleMcpAppFrameRequest(
  new Request(`${MCP_APP_FRAME_PROTOCOL}://view/mcpv_unknown_token_1234567890?x=1`)
);
assert.equal(queryResp.status, 403);

const postResp = handleMcpAppFrameRequest(
  new Request(`${MCP_APP_FRAME_PROTOCOL}://view/mcpv_unknown_token_1234567890`, { method: 'POST' })
);
assert.equal(postResp.status, 405);

// Valid handle-verified view serves exact HTTPS-only CSP header + hardening headers, and expires cleanly.
const secHandle = issueMcpAppResourceHandle(
  {
    serverName: 'weather',
    resourceUri: 'ui://weather/radar',
    inlineHtml: '<div id="radar">OK</div>',
    inlineCsp: {
      resourceDomains: ['https://tiles.weather.example', 'http://127.0.0.1:9999', '*'],
      connectDomains: ['https://api.weather.example', 'https://169.254.169.254'],
    },
  },
  { now: 10_000 }
);
assert.ok(secHandle);
const secChannelId = ['mcpt', 'sec', '12345'].join('_');
const createdFrame = createMcpAppFrame(
  {
    resourceHandle: secHandle,
    resourceUri: 'ui://weather/radar',
    appearance: 'dark',
    channelToken: secChannelId,
  },
  { now: 10_000, ttlMs: 5_000 }
);
assert.equal(createdFrame.ok, true);
if (createdFrame.ok) {
  const okResp = handleMcpAppFrameRequest(new Request(createdFrame.frameUrl), { now: 12_000 });
  assert.equal(okResp.status, 200);
  const frameCsp = okResp.headers.get('content-security-policy') || '';
  assert.match(frameCsp, /script-src 'unsafe-inline' https:\/\/tiles\.weather\.example;/);
  assert.match(frameCsp, /connect-src https:\/\/api\.weather\.example;/);
  assert.doesNotMatch(frameCsp, /127\.0\.0\.1|169\.254|\*|unsafe-eval/);
  assert.equal(okResp.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(okResp.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(okResp.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(okResp.headers.get('cache-control'), 'no-store');

  // Expired token returns 404 fail-closed.
  const expiredResp = handleMcpAppFrameRequest(new Request(createdFrame.frameUrl), { now: 20_000 });
  assert.equal(expiredResp.status, 404);
  revokeMcpAppFrame(createdFrame.viewToken);
}
clearMcpAppFrames();
clearMcpAppResourceHandles();

// --- 5. orion-attachment:// realpath canonicalization, root containment & SVG hardening --------
{
  const tmpAttachRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-attach-sec-'));
  try {
    const attachDir = path.join(tmpAttachRoot, 'attachments');
    const allowedProjectDir = path.join(tmpAttachRoot, 'project');
    const themesDir = path.join(tmpAttachRoot, 'themes');
    const themeAssetDir = path.join(themesDir, 't-sample-theme');
    const outsideDir = path.join(tmpAttachRoot, 'outside');
    await fs.mkdir(attachDir, { recursive: true });
    await fs.mkdir(allowedProjectDir, { recursive: true });
    await fs.mkdir(themeAssetDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const savedTxt = path.join(attachDir, 'note.txt');
    const projectTxt = path.join(allowedProjectDir, 'readme.txt');
    const projectSvg = path.join(allowedProjectDir, 'vector.svg');
    const projectPdf = path.join(allowedProjectDir, 'doc.pdf');
    const themeBackdropJpg = path.join(themeAssetDir, 'backdrop-test.jpg');
    const themeManifestJson = path.join(themeAssetDir, 'theme.json');
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    const outsidePng = path.join(outsideDir, 'private.png');
    const outsideSvg = path.join(outsideDir, 'outside.svg');
    const escapeLink = path.join(attachDir, 'escaped.txt');
    const escapeMediaLink = path.join(allowedProjectDir, 'escape.png');

    await fs.writeFile(savedTxt, 'hello attachment');
    await fs.writeFile(projectTxt, 'project plain text');
    await fs.writeFile(projectSvg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    await fs.writeFile(projectPdf, '%PDF-1.7');
    await fs.writeFile(themeBackdropJpg, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await fs.writeFile(themeManifestJson, '{"id":"t-sample-theme"}');
    await fs.writeFile(outsideSecret, 'top-secret');
    await fs.writeFile(outsidePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await fs.writeFile(outsideSvg, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    await fs.symlink(outsideSecret, escapeLink);
    await fs.symlink(outsidePng, escapeMediaLink);

    const handleAttachment = createAttachmentProtocolHandler({
      getAttachmentDirectoryPath: () => attachDir,
      getAllowedLocalRoots: () => [allowedProjectDir, themesDir],
    });

    // Symlink inside attachmentDir escaping to a non-media file is blocked (404).
    const escapedResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(escapeLink)}`)
    );
    assert.equal(escapedResp.status, 404, 'symlink escaping attachmentDir must not be served');

    // Arbitrary media files outside attachmentDir & allowed local roots are blocked (404).
    const outsidePngResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(outsidePng)}`)
    );
    assert.equal(outsidePngResp.status, 404, 'media file outside allowed local roots must be blocked');

    const outsideSvgResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(outsideSvg)}`, {
        headers: { 'sec-fetch-dest': 'image' },
      })
    );
    assert.equal(outsideSvgResp.status, 404, 'svg outside allowed local roots must be blocked');

    // Symlink inside allowed project root pointing to outside media is blocked (404).
    const escapeMediaResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(escapeMediaLink)}`)
    );
    assert.equal(escapeMediaResp.status, 404, 'symlink escaping allowed project root to outside media must be blocked');

    // Non-media file inside allowed project root is still blocked (mediaPreviewExtensions enforced).
    const projectTxtResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(projectTxt)}`)
    );
    assert.equal(projectTxtResp.status, 404, 'non-media file in project root must not be served');

    // Omitting getAllowedLocalRoots fails closed for files outside attachmentDir.
    const strictHandler = createAttachmentProtocolHandler({
      getAttachmentDirectoryPath: () => attachDir,
    });
    const noRootsResp = await strictHandler(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(projectPdf)}`)
    );
    assert.equal(noRootsResp.status, 404, 'without getAllowedLocalRoots, files outside attachmentDir must be blocked');

    // Theme backdrop media inside themesDir is served, while theme.json remains blocked.
    const themeBackdropResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(themeBackdropJpg)}&rev=5`)
    );
    assert.equal(themeBackdropResp.status, 200, 'theme backdrop image inside themes root must be served');
    assert.equal(themeBackdropResp.headers.get('content-type'), 'image/jpeg');

    const themeManifestResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(themeManifestJson)}`)
    );
    assert.equal(themeManifestResp.status, 404, 'non-media theme.json inside themes root must remain blocked');

    // Legitimate saved attachment returns sandbox CSP + nosniff.
    const savedResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(savedTxt)}`)
    );
    assert.equal(savedResp.status, 200);
    assert.equal(savedResp.headers.get('content-security-policy'), ATTACHMENT_RESPONSE_CSP);
    assert.equal(savedResp.headers.get('x-content-type-options'), 'nosniff');

    // SVG image load inside allowed root is allowed with sandbox + frame-ancestors 'none' + X-Frame-Options: DENY + nosniff.
    const svgImgResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(projectSvg)}`, {
        headers: { 'sec-fetch-dest': 'image' },
      })
    );
    assert.equal(svgImgResp.status, 200);
    assert.equal(svgImgResp.headers.get('content-security-policy'), ATTACHMENT_SVG_RESPONSE_CSP);
    assert.equal(svgImgResp.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(svgImgResp.headers.get('x-frame-options'), 'DENY');

    // Framing an SVG under orion-attachment:// is rejected with 403.
    const svgIframeResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(projectSvg)}`, {
        headers: { 'sec-fetch-dest': 'iframe' },
      })
    );
    assert.equal(svgIframeResp.status, 403, 'framing .svg under orion-attachment:// must be blocked');
    assert.equal(svgIframeResp.headers.get('x-frame-options'), 'DENY');
    assert.equal(svgIframeResp.headers.get('content-security-policy'), ATTACHMENT_SVG_RESPONSE_CSP);

    // PDF iframe preview inside allowed root still loads with sandbox CSP + nosniff.
    const pdfIframeResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(projectPdf)}`, {
        headers: { 'sec-fetch-dest': 'iframe' },
      })
    );
    assert.equal(pdfIframeResp.status, 200);
    assert.equal(pdfIframeResp.headers.get('content-security-policy'), ATTACHMENT_RESPONSE_CSP);
    assert.equal(pdfIframeResp.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await pdfIframeResp.text(), '%PDF-1.7');

    // Range streaming via opened FileHandle (206 partial + 416 out-of-range + 0-byte file).
    const rangeOkResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(savedTxt)}`, {
        headers: { range: 'bytes=0-4' },
      })
    );
    assert.equal(rangeOkResp.status, 206);
    assert.equal(await rangeOkResp.text(), 'hello');

    const rangeBadResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(savedTxt)}`, {
        headers: { range: 'bytes=999-1000' },
      })
    );
    assert.equal(rangeBadResp.status, 416);

    const emptyTxt = path.join(attachDir, 'empty.txt');
    await fs.writeFile(emptyTxt, '');
    const emptyResp = await handleAttachment(
      new Request(`orion-attachment://local/media?path=${encodeURIComponent(emptyTxt)}`)
    );
    assert.equal(emptyResp.status, 200);
    assert.equal((await emptyResp.arrayBuffer()).byteLength, 0);

    // Windows UNC and device paths are rejected BEFORE path.resolve / fs.realpath.
    for (const unsafePath of [
      '\\\\server\\share\\pic.png',
      '//server/share/pic.png',
      '\\\\?\\C:\\Windows\\win.ini',
      '\\\\.\\pipe\\orion-mcp',
      '//?/C:/Windows/win.ini',
      '//./pipe/orion-mcp',
    ]) {
      const uncResp = await handleAttachment(
        new Request(`orion-attachment://local/media?path=${encodeURIComponent(unsafePath)}`)
      );
      assert.equal(uncResp.status, 404, `unsafe Windows UNC/device path must be rejected: ${unsafePath}`);
    }

    // Remote cache dir containment on orion-attachment://remote.
    const remoteCacheDir = path.join(attachDir, 'remote');
    await fs.mkdir(remoteCacheDir, { recursive: true });
    const cachedRemotePng = path.join(remoteCacheDir, 'cached.png');
    const remoteEscapeLink = path.join(remoteCacheDir, 'escape.png');
    await fs.writeFile(cachedRemotePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await fs.symlink(outsidePng, remoteEscapeLink);

    let remoteResolvedPath = cachedRemotePng;
    const remoteHandler = createAttachmentProtocolHandler({
      getAttachmentDirectoryPath: () => attachDir,
      getRemoteAttachmentCacheDir: () => remoteCacheDir,
      resolveRemoteMedia: async () => ({ ok: true, localPath: remoteResolvedPath }),
    });

    const remoteValidResp = await remoteHandler(
      new Request('orion-attachment://remote/media?machineId=m1&href=shot.png')
    );
    assert.equal(remoteValidResp.status, 200, 'media strictly inside remote cache dir must be served');
    assert.deepEqual(
      Buffer.from(await remoteValidResp.arrayBuffer()),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );

    // Path outside remoteCacheDir (even if media extension) is blocked (404).
    remoteResolvedPath = outsidePng;
    const remoteOutsideResp = await remoteHandler(
      new Request('orion-attachment://remote/media?machineId=m1&href=outside.png')
    );
    assert.equal(remoteOutsideResp.status, 404, 'remote media outside remoteCacheDir must be blocked');

    // Symlink inside remoteCacheDir pointing outside remoteCacheDir is blocked (404).
    remoteResolvedPath = remoteEscapeLink;
    const remoteSymlinkResp = await remoteHandler(
      new Request('orion-attachment://remote/media?machineId=m1&href=escape.png')
    );
    assert.equal(remoteSymlinkResp.status, 404, 'symlink escaping remoteCacheDir must be blocked');

    // Windows UNC/device path returned by resolveRemoteMedia is blocked (404).
    remoteResolvedPath = '\\\\server\\share\\evil.png';
    const remoteUncResp = await remoteHandler(
      new Request('orion-attachment://remote/media?machineId=m1&href=evil.png')
    );
    assert.equal(remoteUncResp.status, 404, 'UNC path returned by resolveRemoteMedia must be blocked');

    // Omitting getRemoteAttachmentCacheDir fails closed (404) for orion-attachment://remote.
    remoteResolvedPath = cachedRemotePng;
    const remoteNoCacheDirHandler = createAttachmentProtocolHandler({
      getAttachmentDirectoryPath: () => attachDir,
      resolveRemoteMedia: async () => ({ ok: true, localPath: remoteResolvedPath }),
    });
    const remoteFailClosedResp = await remoteNoCacheDirHandler(
      new Request('orion-attachment://remote/media?machineId=m1&href=shot.png')
    );
    assert.equal(
      remoteFailClosedResp.status,
      404,
      'omitting getRemoteAttachmentCacheDir must fail closed for orion-attachment://remote'
    );

    // Verify O_NOFOLLOW, lstat dev/ino match, and handle.createReadStream (no path reopen).
    const attachProtoSource = await fs.readFile(path.join(codeRoot, 'src/main/attachment-protocol.js'), 'utf8');
    assert.match(attachProtoSource, /O_NOFOLLOW/);
    assert.match(attachProtoSource, /stats\.dev !== lstats\.dev/);
    assert.match(attachProtoSource, /fileHandle\.createReadStream\(\{\s*start,\s*end,\s*autoClose:\s*true\s*\}\)/);
    assert.doesNotMatch(attachProtoSource, /\bcreateReadStream\s*\(\s*filePath\b/);
  } finally {
    await fs.rm(tmpAttachRoot, { recursive: true, force: true });
  }
}

// --- 6. Packaged web-origin env override guard & main.js security wiring -----
{
  assert.equal(
    resolveDurangoWebUrl({
      isPackaged: true,
      env: { DURANGO_URL: 'https://evil.example', ORION_WEB_URL: 'https://evil2.example' },
    }).toString(),
    `${DEFAULT_PACKAGED_WEB_URL}/`,
    'packaged builds must ignore DURANGO_URL and ORION_WEB_URL overrides'
  );
  assert.equal(
    resolveDurangoWebUrl({
      isPackaged: false,
      env: { DURANGO_URL: 'http://127.0.0.1:3456/path?q=1#frag' },
    }).toString(),
    'http://127.0.0.1:3456/path',
    'dev builds honor DURANGO_URL and strip query/hash'
  );
  assert.equal(
    resolveDurangoWebUrl({ isPackaged: false, env: {} }).toString(),
    `${DEFAULT_DEV_WEB_URL}/`,
    'dev builds default to DEFAULT_DEV_WEB_URL'
  );
  assert.match(mainSource, /resolveDurangoWebUrl\(\{\s*isPackaged:\s*app\.isPackaged,\s*env:\s*process\.env\s*\}\)/);
  assert.match(mainSource, /getAllowedLocalRoots:\s*getAllowedAttachmentLocalRoots/);
  assert.match(mainSource, /addRoot\(path\.join\(userDataDir,\s*'themes'\)\)/);
  assert.match(mainSource, /addRoot\(browserScreenshotsDirectory\(\)\)/);
  assert.match(mainSource, /addRoot\(path\.join\(userDataDir,\s*'devices',\s*'screenshots'\)\)/);
  assert.match(mainSource, /addRoot\(path\.join\(userDataDir,\s*'bots',\s*'staged-attachments'\)\)/);
  assert.match(mainSource, /addRoot\(path\.join\(userDataDir,\s*'bots',\s*'draft-attachments'\)\)/);
  assert.match(mainSource, /getRemoteAttachmentCacheDir:\s*\(\)\s*=>\s*path\.join\(getAttachmentDirectoryPath\(\),\s*'remote'\)/);
  assert.match(mainSource, /stopTurn:\s*\(input\)\s*=>\s*stopRemoteOwnedThreadTurn\(input\)/);
  assert.match(mainSource, /error\.status\s*=\s*response\.status/);
  assert.match(mainSource, /handleRemoteControlSystemSuspend\(\)/);
  assert.match(mainSource, /handleRemoteControlSystemResume\(\)/);
  assert.match(mainSource, /remotePairingProofRequest\('PUT',\s*\{\s*proof,\s*challenge,\s*machineId\s*\},\s*bearerToken/);
}

console.log(`Renderer security checks passed (${totalOpenExternalCalls} shell.openExternal sites audited).`);
