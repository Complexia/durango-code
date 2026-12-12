// Unit tests for Browser Use Wave A:
// 1. Direct Localhost WebSocket transport (ws-transport.js + chrome-bridge.js + background.js)
// 2. Passive JSON/GraphQL network capture, secret redaction, querying & in-flight tracking
// 3. Persistent isolated-world Shadow Engine (shadow-engine.js + policy.js + snapshot.js + actions.js)
//
//   node --no-warnings scripts/test-browser-wave-a.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { createChromeWsServer } from '../src/main/browser/ws-transport.js';
import {
  DURANGO_CHROME_EXTENSION_ID,
  MAX_HOST_TO_EXTENSION_BYTES,
  createChromeBridge,
} from '../src/main/browser/chrome-bridge.js';
import {
  classifyBodyCaptureEligibility,
  createInFlightNetworkTracker,
  extractJsonPath,
  formatBodyUnavailableNote,
  formatCapturedNetworkOutput,
  isCapturableJsonResponse,
  parseAndScrubResponseBody,
  parseAndScrubTextResponseBody,
  queryCapturedNetwork,
  redactJsonSecrets,
  sanitizeCapturedUrl,
  summarizeJsonShape,
} from '../src/main/browser/network-capture.js';
import {
  CLIPBOARD_BINDING_NAME,
  CLIPBOARD_INSTALL_SOURCE,
  formatClipboardResult,
  normalizeCapturedClipboard,
} from '../src/main/browser/clipboard-capture.js';
import {
  SHADOW_RUNTIME_SOURCE,
  SHADOW_WORLD_NAME,
  ensureShadowEngine,
  invalidateShadowEngine,
  isShadowEngineAttached,
  markShadowEngineDirty,
  shadowFillBatch,
  shadowPrepareClick,
  shadowRemoveOverlay,
  shadowRenderOverlays,
  shadowSettle,
  shadowSnapshot,
} from '../src/main/browser/shadow-engine.js';
import { beginRefGeneration, createRefState, resolveRef } from '../src/main/browser/policy.js';
import {
  buildReadableTextFromAXTree,
  buildSnapshot,
  buildSnapshotFromShadowTree,
  diffSnapshot,
  formatReadableTextSnapshot,
  parseQueryClauses,
} from '../src/main/browser/snapshot.js';
import {
  captureScreenshot,
  clickAction,
  computeCdpScreenshotClip,
  computeRegionScreenshotClip,
  computeShadowScreenshotClip,
  createTabTelemetry,
  dragAction,
  evaluateAction,
  fillAction,
  hoverAction,
  networkAction,
  normalizeScreenshotRegion,
  pageLine,
  queryTabNetwork,
  selectAction,
  snapshotTab,
  typeAction,
  uploadAction,
  waitForAction,
} from '../src/main/browser/actions.js';
import { redactSecrets, saveSecretRef } from '../src/main/secret-requests.js';

const codeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'durango-wave-a-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- Minimal RFC 6455 client helper for ws-transport tests -----------------

const encodeClientFrame = (opcode, payloadBuf = Buffer.alloc(0)) => {
  const body = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
  const len = body.length;
  const maskKey = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = body[i] ^ maskKey[i & 3];
  return Buffer.concat([header, maskKey, masked]);
};

const connectRawWs = ({ port, origin = null } = {}) =>
  new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    const key = crypto.randomBytes(16).toString('base64');
    let headBuf = Buffer.alloc(0);
    let upgraded = false;
    let frameBuf = Buffer.alloc(0);
    const messages = [];
    const msgWaiters = [];
    let closeInfo = null;
    const closeWaiters = [];

    const drainServerFrames = () => {
      while (frameBuf.length >= 2) {
        const b0 = frameBuf[0];
        const b1 = frameBuf[1];
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (frameBuf.length < offset + 2) return;
          len = frameBuf.readUInt16BE(offset);
          offset += 2;
        } else if (len === 127) {
          if (frameBuf.length < offset + 8) return;
          len = Number(frameBuf.readBigUInt64BE(offset));
          offset += 8;
        }
        if (frameBuf.length < offset + len) return;
        const payload = frameBuf.subarray(offset, offset + len);
        frameBuf = frameBuf.subarray(offset + len);
        if (opcode === 0x1) {
          const text = payload.toString('utf8');
          if (msgWaiters.length > 0) msgWaiters.shift()(text);
          else messages.push(text);
        } else if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          closeInfo = { code, reason };
          while (closeWaiters.length > 0) closeWaiters.shift()(closeInfo);
        }
      }
    };

    sock.on('error', (err) => {
      if (!upgraded) reject(err);
    });

    sock.on('close', () => {
      if (!closeInfo) closeInfo = { code: 1006, reason: '' };
      while (closeWaiters.length > 0) closeWaiters.shift()(closeInfo);
    });

    sock.on('data', (chunk) => {
      if (!upgraded) {
        headBuf = Buffer.concat([headBuf, chunk]);
        const endIdx = headBuf.indexOf('\r\n\r\n');
        if (endIdx === -1) return;
        const headerStr = headBuf.subarray(0, endIdx).toString('utf8');
        const rest = headBuf.subarray(endIdx + 4);
        const statusLine = headerStr.split('\r\n')[0] || '';
        if (!statusLine.includes('101')) {
          sock.destroy();
          resolve({ ok: false, statusLine });
          return;
        }
        upgraded = true;
        if (rest.length > 0) {
          frameBuf = Buffer.concat([frameBuf, rest]);
          drainServerFrames();
        }
        resolve({
          ok: true,
          statusLine,
          socket: sock,
          sendJson: (obj) => sock.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'))),
          nextMessage: (timeoutMs = 3_000) =>
            messages.length > 0
              ? Promise.resolve(messages.shift())
              : new Promise((res, rej) => {
                  const timer = setTimeout(() => rej(new Error('WS message timeout')), timeoutMs);
                  msgWaiters.push((m) => {
                    clearTimeout(timer);
                    res(m);
                  });
                }),
          waitClose: (timeoutMs = 3_000) =>
            closeInfo
              ? Promise.resolve(closeInfo)
              : new Promise((res, rej) => {
                  const timer = setTimeout(() => rej(new Error('WS close timeout')), timeoutMs);
                  closeWaiters.push((info) => {
                    clearTimeout(timer);
                    res(info);
                  });
                }),
          close: () => {
            try {
              sock.write(encodeClientFrame(0x8, Buffer.alloc(0)));
              sock.end();
              sock.destroy();
            } catch {}
          },
        });
        return;
      }
      frameBuf = Buffer.concat([frameBuf, chunk]);
      drainServerFrames();
    });

    sock.on('connect', () => {
      const headers = [
        'GET / HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (origin !== null) headers.push(`Origin: ${origin}`);
      sock.write(`${headers.join('\r\n')}\r\n\r\n`);
    });
  });

// ---- Minimal synthetic DOM for isolated-world Shadow Engine unit tests -----

const createSyntheticDom = () => {
  const makeNode = (tagName, opts = {}) => {
    const attrs = new Map(Object.entries(opts.attrs || {}));
    const el = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      id: opts.id || attrs.get('id') || '',
      className: opts.className || '',
      type: opts.type || attrs.get('type') || '',
      value: opts.value ?? '',
      placeholder: opts.placeholder || attrs.get('placeholder') || '',
      title: opts.title || '',
      alt: opts.alt ?? '',
      disabled: Boolean(opts.disabled),
      readOnly: Boolean(opts.readOnly),
      required: Boolean(opts.required),
      checked: Boolean(opts.checked),
      indeterminate: Boolean(opts.indeterminate),
      multiple: Boolean(opts.multiple),
      open: Boolean(opts.open),
      isContentEditable: Boolean(opts.isContentEditable),
      isConnected: true,
      parentNode: null,
      parentElement: null,
      childNodes: [],
      labels: opts.labels || [],
      options: opts.options || [],
      get selectedOptions() {
        return this.options.filter((o) => o.selected);
      },
      shadowRoot: null,
      _rect: opts.rect || { left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30 },
      _style: opts.style || { display: 'block', visibility: 'visible', opacity: '1' },
      _events: [],
      _clicked: 0,
      _focused: false,
      _assignedNodes: opts.assignedNodes || null,
      get textContent() {
        if (typeof opts.textContent === 'string') return opts.textContent;
        return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
      },
      set textContent(v) {
        opts.textContent = String(v);
      },
      get innerText() {
        return this.textContent;
      },
      get nextElementSibling() {
        const siblings = this.parentNode?.childNodes;
        if (!Array.isArray(siblings)) return null;
        const idx = siblings.indexOf(this);
        for (let i = idx + 1; i < siblings.length; i += 1) {
          if (siblings[i]?.nodeType === 1) return siblings[i];
        }
        return null;
      },
      get previousElementSibling() {
        const siblings = this.parentNode?.childNodes;
        if (!Array.isArray(siblings)) return null;
        const idx = siblings.indexOf(this);
        for (let i = idx - 1; i >= 0; i -= 1) {
          if (siblings[i]?.nodeType === 1) return siblings[i];
        }
        return null;
      },
      getAttribute(name) {
        if (name === 'id' && this.id) return this.id;
        return attrs.has(name) ? attrs.get(name) : null;
      },
      setAttribute(name, val) {
        attrs.set(name, String(val));
        if (name === 'id') this.id = String(val);
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      hasAttribute(name) {
        return attrs.has(name) || (name === 'id' && Boolean(this.id));
      },
      appendChild(child) {
        child.parentNode = this;
        if (child.nodeType === 1) child.parentElement = this;
        child.isConnected = true;
        this.childNodes.push(child);
        return child;
      },
      remove() {
        if (this.parentNode && Array.isArray(this.parentNode.childNodes)) {
          const idx = this.parentNode.childNodes.indexOf(this);
          if (idx !== -1) this.parentNode.childNodes.splice(idx, 1);
        }
        this.parentNode = null;
        this.parentElement = null;
        this.isConnected = false;
      },
      getBoundingClientRect() {
        return { ...this._rect };
      },
      scrollIntoView() {},
      focus() {
        this._focused = true;
        doc.activeElement = this;
      },
      select() {},
      click() {
        this._clicked += 1;
        if (this.tagName === 'INPUT' && this.type === 'checkbox') this.checked = !this.checked;
        if (this.getAttribute('role') === 'switch') {
          this.setAttribute('aria-checked', this.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
        }
      },
      dispatchEvent(ev) {
        this._events.push(ev.type);
        return true;
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel === 'label' && cur.tagName === 'LABEL') return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      getRootNode() {
        let cur = this;
        while (cur.parentNode) cur = cur.parentNode;
        return cur;
      },
      querySelector(sel) {
        if (sel === ':scope > legend') return this.childNodes.find((c) => c.tagName === 'LEGEND') || null;
        if (sel === ':scope > caption') return this.childNodes.find((c) => c.tagName === 'CAPTION') || null;
        return null;
      },
      querySelectorAll(sel) {
        const hits = [];
        const walk = (n) => {
          for (const c of n.childNodes || []) {
            if (c.nodeType !== 1) continue;
            if (sel.includes('password') && c.tagName === 'INPUT' && c.type.toLowerCase() === 'password') hits.push(c);
            if (sel.includes('aria-busy') && c.getAttribute('aria-busy') === 'true') hits.push(c);
            walk(c);
          }
        };
        walk(this);
        return hits;
      },
      assignedNodes() {
        return this._assignedNodes || [];
      },
      style: { cssText: '' },
    };
    return el;
  };

  const makeText = (text) => ({ nodeType: 3, nodeValue: String(text), isConnected: true, parentNode: null });

  const html = makeNode('html');
  const body = makeNode('body');
  html.appendChild(body);
  let hitOverride = null;
  const observers = [];

  const doc = {
    documentElement: html,
    body,
    title: 'Shadow Test Page',
    readyState: 'complete',
    activeElement: body,
    createElement: (tag) => makeNode(tag),
    getElementById(id) {
      let found = null;
      const walk = (n) => {
        if (found) return;
        if (n.nodeType === 1 && n.id === id) {
          found = n;
          return;
        }
        for (const c of n.childNodes || []) walk(c);
        if (n.shadowRoot) {
          for (const c of n.shadowRoot.childNodes || []) walk(c);
        }
      };
      walk(html);
      return found;
    },
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    elementFromPoint: (x, y) => (typeof hitOverride === 'function' ? hitOverride(x, y) : null),
    addEventListener() {},
    createTreeWalker(root) {
      const flat = [];
      const walk = (n) => {
        for (const c of n.childNodes || []) {
          if (c.nodeType === 1) {
            flat.push(c);
            walk(c);
          }
        }
      };
      walk(root);
      let idx = 0;
      return { nextNode: () => (idx < flat.length ? flat[idx++] : null) };
    },
  };

  const triggerMutation = (target = body, addedNodes = [makeText('changed')]) => {
    for (const obs of observers) {
      obs.cb([{ type: 'childList', target, addedNodes, removedNodes: [] }]);
    }
  };
  const triggerAttrMutation = (target, attributeName) => {
    for (const obs of observers) {
      const matched = obs.observed.some((entry) => {
        if (entry.opts?.attributeFilter && !entry.opts.attributeFilter.includes(attributeName)) return false;
        let cur = target;
        while (cur) {
          if (cur === entry.root) return true;
          cur = cur.parentNode;
        }
        return false;
      });
      if (matched) {
        obs.cb([{ type: 'attributes', target, attributeName }]);
      }
    }
  };

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      observers.push(this);
    }
    observe(root, opts) {
      this.observed.push({ root, opts });
    }
    disconnect() {
      this.observed = [];
    }
  }

  const windowListeners = new Map();
  const makeWindow = () => ({
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 2,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: (el) => el._style || { display: 'block', visibility: 'visible', opacity: '1' },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    dispatchWindowEvent(type, ev = {}) {
      for (const fn of windowListeners.get(type) || []) fn(ev);
    },
  });

  return {
    doc,
    body,
    html,
    observers,
    makeNode,
    makeText,
    makeWindow,
    FakeMutationObserver,
    triggerMutation,
    triggerAttrMutation,
    setHitOverride: (fn) => {
      hitOverride = fn;
    },
  };
};

try {
  // =========================================================================
  // 1. Direct Localhost WebSocket transport (ws-transport.js + chrome-bridge.js)
  // =========================================================================
  {
    const wsToken = crypto.randomBytes(32).toString('hex');
    const receivedMsgs = [];
    let closedCount = 0;

    const wsServer = createChromeWsServer({
      authToken: wsToken,
      expectedExtensionId: DURANGO_CHROME_EXTENSION_ID,
      onMessage: (msg) => receivedMsgs.push(msg),
      onClose: () => {
        closedCount += 1;
      },
    });
    const { port } = await wsServer.start();
    assert.ok(Number.isInteger(port) && port > 0, 'WS server bound to ephemeral loopback port');

    // Origin rejection: http://, https://, and wrong chrome-extension:// ID are rejected with 403
    for (const badOrigin of [
      'http://evil.example',
      'https://evil.example',
      'http://127.0.0.1:3000',
      'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ]) {
      const attempt = await connectRawWs({ port, origin: badOrigin });
      assert.equal(attempt.ok, false, `Origin ${badOrigin} must be rejected`);
      assert.match(attempt.statusLine, /403 Forbidden/);
    }

    // Wrong auth token -> closed with 4001
    {
      const badTokenClient = await connectRawWs({
        port,
        origin: `chrome-extension://${DURANGO_CHROME_EXTENSION_ID}`,
      });
      assert.equal(badTokenClient.ok, true);
      badTokenClient.sendJson({
        event: 'ws_auth',
        token: '0'.repeat(wsToken.length),
        extensionId: DURANGO_CHROME_EXTENSION_ID,
      });
      const closeEv = await badTokenClient.waitClose();
      assert.equal(closeEv.code, 4001, 'wrong token rejected with 4001');
      assert.equal(wsServer.isConnected(), false);
    }

    // Wrong extensionId -> closed with 4001
    {
      const badExtClient = await connectRawWs({ port, origin: null });
      assert.equal(badExtClient.ok, true);
      badExtClient.sendJson({
        event: 'ws_auth',
        token: wsToken,
        extensionId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      });
      const closeEv = await badExtClient.waitClose();
      assert.equal(closeEv.code, 4001, 'wrong extensionId rejected with 4001');
    }

    // Pre-auth 4 KiB frame cap -> oversized unauthenticated frame closed with 1009 immediately!
    {
      const bigPreAuthClient = await connectRawWs({
        port,
        origin: `chrome-extension://${DURANGO_CHROME_EXTENSION_ID}`,
      });
      assert.equal(bigPreAuthClient.ok, true);
      bigPreAuthClient.sendJson({
        event: 'ws_auth',
        token: wsToken,
        extensionId: DURANGO_CHROME_EXTENSION_ID,
        pad: 'A'.repeat(5000),
      });
      const closeEv = await bigPreAuthClient.waitClose();
      assert.equal(closeEv.code, 1009, 'pre-auth payload > 4096 bytes rejected with 1009');
    }

    // Pending unauthenticated client cap (<= 8) -> 9th concurrent unauthenticated upgrade gets 503
    {
      const pending = [];
      for (let i = 0; i < 8; i += 1) {
        const c = await connectRawWs({
          port,
          origin: `chrome-extension://${DURANGO_CHROME_EXTENSION_ID}`,
        });
        assert.equal(c.ok, true, `pending client #${i + 1} upgraded`);
        pending.push(c);
      }
      const ninth = await connectRawWs({
        port,
        origin: `chrome-extension://${DURANGO_CHROME_EXTENSION_ID}`,
      });
      assert.equal(ninth.ok, false, '9th concurrent pending client rejected');
      assert.match(ninth.statusLine, /503 Service Unavailable/);
      for (const c of pending) c.close();
      await sleep(30);
    }

    // Valid auth + >2 MiB large payload transfer BOTH directions!
    {
      const goodClient = await connectRawWs({
        port,
        origin: `chrome-extension://${DURANGO_CHROME_EXTENSION_ID}`,
      });
      assert.equal(goodClient.ok, true);
      goodClient.sendJson({
        event: 'ws_auth',
        token: wsToken,
        extensionId: DURANGO_CHROME_EXTENSION_ID,
        profileId: 'prof-ws-1',
      });
      const ack = JSON.parse(await goodClient.nextMessage());
      assert.deepEqual(ack, { event: 'ws_auth_ack', ok: true });
      assert.equal(wsServer.isConnected(), true);

      // 2.4 MiB payload client -> server
      const bigData = 'X'.repeat(2_400_000);
      goodClient.sendJson({ id: 42, ok: true, result: { blob: bigData } });
      await sleep(60);
      assert.equal(receivedMsgs.length, 1);
      assert.equal(receivedMsgs[0].id, 42);
      assert.equal(receivedMsgs[0].result.blob.length, 2_400_000, '>2 MiB client->server WS payload intact');

      // 2.4 MiB payload server -> client
      const bigServerMsg = { id: 99, method: 'cdp_send', params: { bulk: 'Y'.repeat(2_400_000) } };
      assert.equal(wsServer.send(bigServerMsg), true);
      const gotServer = JSON.parse(await goodClient.nextMessage());
      assert.equal(gotServer.id, 99);
      assert.equal(gotServer.params.bulk.length, 2_400_000, '>2 MiB server->client WS payload intact');

      goodClient.close();
      await sleep(40);
      assert.equal(wsServer.isConnected(), false);
      assert.equal(closedCount, 1);
    }

    await wsServer.close();

    // End-to-end Chrome Bridge WS transport + >2 MiB RPC + automatic fallback to Native Messaging on WS disconnect
    const sockPath = path.join(testRoot, 'ws-fallback.sock');
    const bridge = createChromeBridge({ socketPath: sockPath });
    await bridge.start();
    assert.ok(Number.isInteger(bridge.wsPort) && bridge.wsPort > 0, 'bridge started WS server');

    // Profile pinning: WS auth rejected when Native Messaging is not connected, or when profileId is missing/mismatched
    {
      const noNmClient = await connectRawWs({
        port: bridge.wsPort,
        origin: `chrome-extension://${DURANGO_CHROME_EXTENSION_ID}`,
      });
      assert.equal(noNmClient.ok, true);
      noNmClient.sendJson({
        event: 'ws_auth',
        token: 'anything',
        extensionId: DURANGO_CHROME_EXTENSION_ID,
        profileId: 'prof-1',
      });
      const closeEv = await noNmClient.waitClose();
      assert.equal(closeEv.code, 4001, 'WS auth rejected when Native Messaging is not connected');
    }

    const nmClient = net.createConnection(sockPath);
    await new Promise((resolve) => nmClient.once('connect', resolve));
    const nmReceived = [];
    let helloAck = null;
    let nmBuf = '';
    nmClient.on('data', (chunk) => {
      nmBuf += chunk.toString('utf8');
      let idx = nmBuf.indexOf('\n');
      while (idx !== -1) {
        const line = nmBuf.slice(0, idx).trim();
        nmBuf = nmBuf.slice(idx + 1);
        if (line) {
          const msg = JSON.parse(line);
          if (msg.event === 'hello_ack') {
            helloAck = msg;
          } else {
            nmReceived.push(msg);
            if (msg.id !== undefined) {
              nmClient.write(`${JSON.stringify({ id: msg.id, ok: true, result: { via: 'native_messaging' } })}\n`);
            }
          }
        }
        idx = nmBuf.indexOf('\n');
      }
    });
    nmClient.write(`${JSON.stringify({ event: 'auth', token: bridge.authToken })}\n`);
    nmClient.write(`${JSON.stringify({ event: 'hello', version: '1.2.0', profileId: 'prof-1', tabs: [] })}\n`);
    await sleep(40);
    assert.equal(helloAck?.ok, true);
    assert.equal(helloAck.wsPort, bridge.wsPort);
    assert.ok(typeof helloAck.wsToken === 'string' && helloAck.wsToken.length >= 32);
    const firstWsToken = helloAck.wsToken;

    // Missing profileId and mismatched profileId are rejected even with valid wsToken!
    for (const badProf of [undefined, '', 'prof-other']) {
      const badProfClient = await connectRawWs({
        port: helloAck.wsPort,
        origin: `chrome-extension://${DURANGO_CHROME_EXTENSION_ID}`,
      });
      assert.equal(badProfClient.ok, true);
      badProfClient.sendJson({
        event: 'ws_auth',
        token: firstWsToken,
        extensionId: DURANGO_CHROME_EXTENSION_ID,
        ...(badProf !== undefined ? { profileId: badProf } : {}),
      });
      const closeEv = await badProfClient.waitClose();
      assert.equal(closeEv.code, 4001, `WS auth rejected for invalid profileId=${JSON.stringify(badProf)}`);
    }

    // Connect WS using wsPort & wsToken from hello_ack
    const wsClient = await connectRawWs({
      port: helloAck.wsPort,
      origin: `chrome-extension://${DURANGO_CHROME_EXTENSION_ID}`,
    });
    assert.equal(wsClient.ok, true);
    wsClient.sendJson({
      event: 'ws_auth',
      token: firstWsToken,
      extensionId: DURANGO_CHROME_EXTENSION_ID,
      profileId: 'prof-1',
    });
    const wsAck = JSON.parse(await wsClient.nextMessage());
    assert.equal(wsAck.ok, true);
    assert.equal(bridge.isWsConnected(), true);

    // Send >2 MiB RPC through bridge.rpc -> goes over WS (bypasses 1 MiB NM cap!)
    const hugePayload = 'Z'.repeat(MAX_HOST_TO_EXTENSION_BYTES + 1_200_000);
    const bigRpcPromise = bridge.rpc('cdp_send', { tabId: 1, method: 'Input.insertText', params: { text: hugePayload } });
    const wsReq = JSON.parse(await wsClient.nextMessage());
    assert.equal(wsReq.params.params.text.length, hugePayload.length, 'bridge.rpc sent >2 MiB over WS');
    wsClient.sendJson({ id: wsReq.id, ok: true, result: { via: 'ws', len: hugePayload.length } });
    const bigRes = await bigRpcPromise;
    assert.deepEqual(bigRes, { via: 'ws', len: hugePayload.length });

    // In-flight WS RPC rejects quickly (~250ms grace) if WS drops while Native Messaging stays up (never hangs 15s!)
    const droppedRpcStart = Date.now();
    const droppedRpcPromise = bridge.rpc('cdp_send', { tabId: 1, method: 'DOM.getDocument', params: {} }, 15_000);
    await wsClient.nextMessage(); // server sent RPC over WS
    wsClient.close(); // drop WS without answering
    await assert.rejects(() => droppedRpcPromise, /WebSocket disconnected/);
    const droppedElapsed = Date.now() - droppedRpcStart;
    assert.ok(droppedElapsed < 2_000, `in-flight WS RPC failed fast (${droppedElapsed}ms) instead of hanging 15s`);
    assert.equal(bridge.isWsConnected(), false, 'WS marked disconnected');
    assert.equal(bridge.isConnected(), true, 'bridge remains connected via Native Messaging');
    const fallbackRes = await bridge.rpc('ping', {});
    assert.deepEqual(fallbackRes, { via: 'native_messaging' }, 'RPC seamlessly fell back to Native Messaging');
    assert.equal(nmReceived.some((m) => m.method === 'ping'), true);

    // Without WS, >1 MiB payload is rejected cleanly again
    await assert.rejects(
      () => bridge.rpc('cdp_send', { tabId: 1, method: 'Input.insertText', params: { text: hugePayload } }),
      /1 MiB native messaging limit/
    );

    // Reconnecting Native Messaging rotates wsToken -> old token is rejected, new token works!
    const nmClient2 = net.createConnection(sockPath);
    await new Promise((resolve) => nmClient2.once('connect', resolve));
    let helloAck2 = null;
    let nmBuf2 = '';
    nmClient2.on('data', (chunk) => {
      nmBuf2 += chunk.toString('utf8');
      let idx = nmBuf2.indexOf('\n');
      while (idx !== -1) {
        const line = nmBuf2.slice(0, idx).trim();
        nmBuf2 = nmBuf2.slice(idx + 1);
        if (line) {
          const msg = JSON.parse(line);
          if (msg.event === 'hello_ack') helloAck2 = msg;
        }
        idx = nmBuf2.indexOf('\n');
      }
    });
    nmClient2.write(`${JSON.stringify({ event: 'auth', token: bridge.authToken })}\n`);
    nmClient2.write(`${JSON.stringify({ event: 'hello', version: '1.2.0', profileId: 'prof-1', tabs: [] })}\n`);
    await sleep(40);
    assert.equal(helloAck2?.ok, true);
    assert.ok(helloAck2.wsToken && helloAck2.wsToken !== firstWsToken, 'wsToken rotated on promoteAuthenticatedSocket');

    const staleTokenClient = await connectRawWs({
      port: helloAck2.wsPort,
      origin: `chrome-extension://${DURANGO_CHROME_EXTENSION_ID}`,
    });
    staleTokenClient.sendJson({
      event: 'ws_auth',
      token: firstWsToken,
      extensionId: DURANGO_CHROME_EXTENSION_ID,
      profileId: 'prof-1',
    });
    const staleClose = await staleTokenClient.waitClose();
    assert.equal(staleClose.code, 4001, 'old wsToken rejected after rotation');

    const freshTokenClient = await connectRawWs({
      port: helloAck2.wsPort,
      origin: `chrome-extension://${DURANGO_CHROME_EXTENSION_ID}`,
    });
    freshTokenClient.sendJson({
      event: 'ws_auth',
      token: helloAck2.wsToken,
      extensionId: DURANGO_CHROME_EXTENSION_ID,
      profileId: 'prof-1',
    });
    assert.equal(JSON.parse(await freshTokenClient.nextMessage()).ok, true, 'rotated wsToken accepted');
    freshTokenClient.close();

    nmClient.destroy();
    nmClient2.destroy();
    await bridge.close();

    // Synchronous Take Over blocks mutating RPCs arriving directly over WebSocket in real background.js!
    const bgSource = await fs.readFile(path.join(codeDir, 'extensions', 'chrome', 'background.js'), 'utf8');
    const fakeTabs = new Map([[10, { id: 10, windowId: 1, url: 'https://user.test', title: 'User', active: true, status: 'complete' }]]);
    const fakeWins = new Map([[1, { id: 1, focused: true }]]);
    let nextTab = 50;
    const msgListeners = [];
    const ports = [];
    let mockWsInstance = null;

    class FakeWebSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.sent = [];
        this.listeners = { open: [], message: [], close: [], error: [] };
        mockWsInstance = this;
        queueMicrotask(() => {
          for (const fn of this.listeners.open) fn({});
        });
      }
      addEventListener(ev, fn) {
        this.listeners[ev]?.push(fn);
      }
      send(data) {
        this.sent.push(JSON.parse(data));
      }
      close() {
        this.readyState = 3;
      }
      deliver(obj) {
        const ev = { data: JSON.stringify(obj) };
        for (const fn of this.listeners.message) fn(ev);
      }
    }

    let createdWindowOpts = null;
    const debuggerEventListeners = [];
    const bgSandbox = {
      console,
      crypto,
      WebSocket: FakeWebSocket,
      setTimeout,
      clearTimeout,
      chrome: {
        runtime: {
          id: DURANGO_CHROME_EXTENSION_ID,
          lastError: null,
          getManifest: () => ({ version: '1.2.5' }),
          connectNative: () => {
            const p = {
              posted: [],
              onMessageListeners: [],
              onMessage: { addListener: (fn) => p.onMessageListeners.push(fn) },
              onDisconnect: { addListener: () => {} },
              postMessage: (m) => p.posted.push(m),
              disconnect: () => {},
              deliver: (m) => p.onMessageListeners.forEach((fn) => fn(m)),
            };
            ports.push(p);
            return p;
          },
          onMessage: { addListener: (fn) => msgListeners.push(fn) },
          onInstalled: { addListener: () => {} },
          onStartup: { addListener: () => {} },
        },
        storage: {
          local: { get: async () => ({}), set: async () => {} },
          session: {
            get: async () => ({}),
            set: async () => new Promise((r) => setTimeout(r, 15)),
          },
        },
        action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
        alarms: { create: async () => {}, onAlarm: { addListener: () => {} } },
        tabGroups: { query: async () => [], update: async () => {} },
        windows: {
          create: async (opts) => {
            createdWindowOpts = opts;
            const tab = { id: nextTab++, windowId: 2, url: opts.url, title: '', active: true, status: 'complete' };
            fakeWins.set(2, { id: 2, focused: false, tabs: [tab] });
            fakeTabs.set(tab.id, tab);
            return { id: 2, focused: false, tabs: [tab] };
          },
          get: async (id) => {
            const w = fakeWins.get(id);
            if (!w) throw new Error('missing');
            return w;
          },
          onRemoved: { addListener: () => {} },
        },
        tabs: {
          query: async () => [...fakeTabs.values()],
          get: async (id) => fakeTabs.get(id),
          create: async (opts) => {
            const tab = { id: nextTab++, windowId: opts.windowId || 1, url: opts.url, title: '', active: Boolean(opts.active), status: 'complete' };
            fakeTabs.set(tab.id, tab);
            return tab;
          },
          group: async () => 1,
          remove: async (id) => fakeTabs.delete(id),
          update: async (id) => fakeTabs.get(id),
          onRemoved: { addListener: () => {} },
          onUpdated: { addListener: () => {} },
          onCreated: { addListener: () => {} },
          onAttached: { addListener: () => {} },
          onActivated: { addListener: () => {} },
        },
        debugger: {
          attach: async () => {},
          detach: async () => {},
          sendCommand: async (_target, method, params) => {
            if (method === 'Network.getResponseBody' && params?.requestId === 'doc-json-1') {
              return { body: JSON.stringify({ url: 'https://httpbin.org/get', 'x-algolia-api-key': 'alg-secret' }) };
            }
            if (method === 'Network.getResponseBody' && params?.requestId === 'post-201-req') {
              return { body: JSON.stringify({ createdId: 'item_201', token: 'ghp_' + '1234567890abcdef'.repeat(2) + '1234' }) };
            }
            return { ok: true };
          },
          onEvent: { addListener: (fn) => debuggerEventListeners.push(fn) },
          onDetach: { addListener: () => {} },
        },
      },
    };
    vm.runInNewContext(bgSource, bgSandbox);
    await sleep(30);
    ports[0].deliver({ event: 'hello_ack', ok: true, profileId: 'p1', wsPort: 45123, wsToken: 'tok-abc' });
    await sleep(20);
    assert.ok(mockWsInstance, 'background.js opened direct localhost WS after hello_ack');
    assert.equal(mockWsInstance.sent[0]?.event, 'ws_auth');
    mockWsInstance.deliver({ event: 'ws_auth_ack', ok: true });
    await sleep(10);

    mockWsInstance.deliver({ id: 1, method: 'open_tab', params: { url: 'https://app.test', ownerKey: 't1', threadId: 't1' } });
    await sleep(30);
    const openWsReply = mockWsInstance.sent.find((m) => m.id === 1);
    assert.equal(openWsReply?.ok, true);
    const wsAgentTabId = openWsReply.result.tab.tabId;
    assert.equal(createdWindowOpts?.width, 1440, 'dedicated agent Chrome window defaults to 1440px width');
    assert.equal(createdWindowOpts?.height, 900, 'dedicated agent Chrome window defaults to 900px height');

    // Attach debugger & verify background.js captures direct JSON Document across Page.frameNavigated,
    // tracks pageEpoch, and redacts x-algolia-api-key in URLs & JSON bodies.
    mockWsInstance.deliver({ id: 10, method: 'cdp_attach', params: { tabId: wsAgentTabId } });
    await sleep(20);
    const emitDbg = (method, params) => debuggerEventListeners.forEach((fn) => fn({ tabId: wsAgentTabId }, method, params));
    emitDbg('Network.requestWillBeSent', {
      requestId: 'gh-req',
      type: 'Fetch',
      request: { method: 'GET', url: 'https://api.algolia.net/1/q?x-algolia-api-key=secret_key_val&q=test' },
    });
    emitDbg('Network.responseReceived', {
      requestId: 'gh-req',
      type: 'Fetch',
      response: { status: 200, statusText: 'OK', mimeType: 'application/json', url: 'https://api.algolia.net/1/q?x-algolia-api-key=secret_key_val&q=test' },
    });
    emitDbg('Network.requestWillBeSent', {
      requestId: 'doc-json-1',
      loaderId: 'doc-json-1',
      frameId: 'main-f',
      type: 'Document',
      request: { method: 'GET', url: 'https://httpbin.org/get' },
    });
    emitDbg('Network.responseReceived', {
      requestId: 'doc-json-1',
      type: 'Document',
      response: { status: 200, statusText: 'OK', mimeType: 'application/json', url: 'https://httpbin.org/get' },
    });
    emitDbg('Page.frameNavigated', { frame: { id: 'main-f', loaderId: 'doc-json-1', url: 'https://httpbin.org/get' } });
    emitDbg('Network.loadingFinished', { requestId: 'doc-json-1', encodedDataLength: 80 });
    await sleep(30);
    mockWsInstance.deliver({ id: 11, method: 'get_telemetry', params: { tabId: wsAgentTabId, kind: 'network', includeBody: true } });
    await sleep(20);
    const telReply = mockWsInstance.sent.find((m) => m.id === 11);
    assert.equal(telReply?.ok, true);
    assert.equal(telReply.result.pageEpoch, 1);
    const algEntry = telReply.result.entries.find((e) => e.requestId === 'gh-req');
    assert.ok(algEntry);
    assert.doesNotMatch(algEntry.url, /secret_key_val/, 'background.js redacts x-algolia-api-key query param');
    assert.match(algEntry.url, /q=test/);
    assert.equal(algEntry.pageEpoch, 0);
    const docEntry = telReply.result.entries.find((e) => e.requestId === 'doc-json-1');
    assert.ok(docEntry, 'background.js recorded Document request');
    assert.equal(docEntry.pageEpoch, 1, 'Document request belongs to new pageEpoch');
    assert.equal(docEntry.hasJsonBody, true, 'background.js captured JSON Document body across Page.frameNavigated');
    assert.equal(docEntry.jsonBody?.url, 'https://httpbin.org/get');
    assert.equal(docEntry.jsonBody?.['x-algolia-api-key'], '[redacted]');

    // POST 201 with Content-Type header + empty mimeType is captured cleanly; clipboard binding respects Take Over!
    emitDbg('Network.requestWillBeSent', {
      requestId: 'post-201-req',
      type: 'Fetch',
      request: { method: 'POST', url: 'https://app.test/api/items' },
    });
    emitDbg('Network.responseReceived', {
      requestId: 'post-201-req',
      type: 'Fetch',
      response: {
        status: 201,
        statusText: 'Created',
        mimeType: '',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        url: 'https://app.test/api/items',
      },
    });
    emitDbg('Network.loadingFinished', { requestId: 'post-201-req', encodedDataLength: 64 });
    await sleep(30);
    mockWsInstance.deliver({
      id: 12,
      method: 'get_telemetry',
      params: { tabId: wsAgentTabId, kind: 'network', requestId: 'post-201-req' },
    });
    await sleep(20);
    const post201Tel = mockWsInstance.sent.find((m) => m.id === 12);
    assert.equal(post201Tel?.ok, true);
    const post201Entry = post201Tel.result.entries.find((e) => e.requestId === 'post-201-req');
    assert.equal(post201Entry?.hasJsonBody, true, 'background.js captured POST 201 JSON body via Content-Type header');
    assert.equal(post201Entry?.jsonBody?.createdId, 'item_201');
    assert.equal(post201Entry?.jsonBody?.token, '[redacted]');

    // Clipboard binding forwarded with secrets scrubbed while agent controls tab
    const sentBeforeClip = mockWsInstance.sent.length;
    const fakeGhTok = 'ghp_' + '1234567890abcdef'.repeat(2) + '1234';
    emitDbg('Runtime.bindingCalled', {
      name: '__durangoClipboardCapture',
      payload: JSON.stringify({
        seq: 1,
        text: `id,tok\n1,${fakeGhTok}`,
        source: 'clipboard.writeText',
      }),
    });
    await sleep(15);
    const clipForwarded = mockWsInstance.sent
      .slice(sentBeforeClip)
      .find((m) => m.event === 'cdp_event' && m.method === 'Runtime.bindingCalled' && m.params?.name === '__durangoClipboardCapture');
    assert.ok(clipForwarded, 'background.js forwards __durangoClipboardCapture while agent controls tab');
    assert.ok(!clipForwarded.params.payload.includes(fakeGhTok), 'background.js scrubs secrets from clipboard binding payload');

    // Trigger Take Over from popup and immediately deliver mutating CDP over WS in the SAME tick!
    const popupDone = new Promise((resolve) => {
      msgListeners[0]({ type: 'popup_set_controller', tabId: wsAgentTabId, controller: 'user' }, {}, resolve);
    });
    mockWsInstance.deliver({
      id: 2,
      method: 'cdp_send',
      params: { tabId: wsAgentTabId, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed' } },
    });
    await popupDone;
    await sleep(25);
    const blockedWsReply = mockWsInstance.sent.find((m) => m.id === 2);
    assert.equal(blockedWsReply?.ok, false, 'Take Over synchronously blocks mutating RPC over Direct Localhost WS');
    assert.match(blockedWsReply?.error, /user is controlling/);

    // Clipboard binding MUST NOT forward once user has Taken Over the tab
    const sentAfterTakeOver = mockWsInstance.sent.length;
    emitDbg('Runtime.bindingCalled', {
      name: '__durangoClipboardCapture',
      payload: JSON.stringify({ seq: 2, text: 'private-user-copy', source: 'clipboard.writeText' }),
    });
    await sleep(15);
    const leakedClip = mockWsInstance.sent
      .slice(sentAfterTakeOver)
      .find((m) => m.event === 'cdp_event' && m.params?.name === '__durangoClipboardCapture');
    assert.equal(leakedClip, undefined, 'background.js drops clipboard binding events during Take Over');
  }

  // =========================================================================
  // 2. Passive JSON/GraphQL Network Capture, Redaction, Querying & In-Flight
  // =========================================================================
  {
    assert.equal(isCapturableJsonResponse({ mimeType: 'application/json; charset=utf-8', url: 'https://a.test/api', type: 'Fetch', status: 200 }), true);
    assert.equal(isCapturableJsonResponse({ mimeType: 'application/graphql-response+json', url: 'https://a.test/gql', type: 'XHR', status: 200 }), true);
    assert.equal(isCapturableJsonResponse({ mimeType: 'application/vnd.api+json', url: 'https://a.test/v1', type: 'Fetch', status: 200 }), true);
    assert.equal(isCapturableJsonResponse({ mimeType: 'text/plain', url: 'https://a.test/graphql', type: 'Fetch', status: 200 }), true);
    assert.equal(isCapturableJsonResponse({ mimeType: 'application/json', url: 'https://a.test/api', type: 'Fetch', status: 204 }), false);
    assert.equal(isCapturableJsonResponse({ mimeType: 'application/json', url: 'https://a.test/api', type: 'Fetch', status: 304 }), false);
    assert.equal(isCapturableJsonResponse({ mimeType: 'text/html', url: 'https://a.test/page', type: 'Document', status: 200 }), false);
    assert.equal(isCapturableJsonResponse({ mimeType: 'application/json', url: 'https://www.google-analytics.com/g/collect', type: 'Fetch', status: 200 }), false);
    assert.equal(isCapturableJsonResponse({ mimeType: 'application/json', url: 'https://a.test/app.js', type: 'Fetch', status: 200 }), false);

    // Secret redaction BEFORE storage in URLs and JSON payloads
    const savedFixture = ['ULTRA', 'SECRET', 'TOKEN', '987654321'].join('_');
    saveSecretRef(savedFixture, 'thread-net');
    const rawUrl = `https://user:pass@api.example.com/v1/orders?token=tok1&access_token=tok2&api_key=key3&password=pw4&oauth_nonce=n5&opaque=${'A'.repeat(65)}&custom=${savedFixture}&ref=dsr_1234567890abcdef1234567890abcdef&page=2#access_token=fragtok`;
    const cleanUrl = sanitizeCapturedUrl(rawUrl, { redactString: (s) => redactSecrets(s) });
    assert.doesNotMatch(cleanUrl, /user:pass|tok1|tok2|key3|pw4|n5|AAAAAA|ULTRA_SECRET_TOKEN|dsr_12345|fragtok/);
    assert.match(cleanUrl, /page=2/);
    assert.match(cleanUrl, /token=\[redacted\]/);

    // createTabTelemetry scrubs URLs BEFORE storing them in memory
    const telemetry = createTabTelemetry({ redactString: (s) => redactSecrets(s) });
    telemetry.recordNetworkRequest({
      requestId: 'req-1',
      type: 'Fetch',
      request: { method: 'GET', url: rawUrl },
    });
    const storedNet = telemetry.getNetwork();
    assert.equal(storedNet.length, 1);
    assert.doesNotMatch(storedNet[0].url, /tok1|key3|ULTRA_SECRET_TOKEN|dsr_12345/, 'telemetry redacts URL secrets before storage');

    // parseAndScrubResponseBody redacts ALL sensitive keys, Bearer strings, dsr_ refs, and saved secrets BEFORE storage
    const rawPayload = `)]}',\n${JSON.stringify({
      data: {
        orders: [
          { id: 'o1', title: 'Alpha', authNote: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig' },
          { id: 'o2', title: 'Beta', leakedSaved: `prefix-${savedFixture}-suffix` },
          { id: 'o3', title: 'Gamma', refVal: 'dsr_abcdefabcdefabcdefabcdefabcdefab' },
        ],
      },
      authorization: 'Bearer header-secret',
      access_token: 'acc-123',
      password: 'my-password',
      api_key: 'sk_live_key',
      cookie: 'session=cookie-secret',
      'set-cookie': 'sid=set-cookie-secret',
    })}`;
    const scrubbed = parseAndScrubResponseBody(rawPayload, { redactString: (s) => redactSecrets(s) });
    assert.equal(scrubbed.ok, true);
    assert.equal(scrubbed.parsed.authorization, '[redacted]');
    assert.equal(scrubbed.parsed.access_token, '[redacted]');
    assert.equal(scrubbed.parsed.password, '[redacted]');
    assert.equal(scrubbed.parsed.api_key, '[redacted]');
    assert.equal(scrubbed.parsed.cookie, '[redacted]');
    assert.equal(scrubbed.parsed['set-cookie'], '[redacted]');
    assert.doesNotMatch(scrubbed.jsonText, /eyJhbGciOiJIUzI1NiJ9|ULTRA_SECRET_TOKEN|dsr_abcdef|header-secret|acc-123|my-password|sk_live_key|cookie-secret/);
    assert.equal(scrubbed.shape.collectionPath, 'data.orders');
    assert.equal(scrubbed.shape.rowCount, 3);
    assert.equal(extractJsonPath(scrubbed.parsed, 'data.orders[1].title'), 'Beta');

    // Secret redaction BEFORE truncation: secret straddling maxChars boundary must NOT leak partial prefix!
    const boundaryFixture = ['BOUNDARY', 'LEAK', 'SECRET', 'VALUE', 'XYZ123'].join('_');
    saveSecretRef(boundaryFixture, 'thread-net');
    const bigEntry = {
      requestId: 'req-trunc',
      method: 'GET',
      url: 'https://api.example.com/big',
      status: 200,
      statusText: 'OK',
      type: 'Fetch',
      hasJsonBody: true,
      jsonBody: { pad: 'p'.repeat(180), field: boundaryFixture, tail: 'z'.repeat(200) },
    };
    const truncatedOut = formatCapturedNetworkOutput(
      queryCapturedNetwork([bigEntry], { includeBody: true }),
      { tabId: 't1', maxChars: 260, redactString: (s) => redactSecrets(s) }
    );
    assert.match(truncatedOut, /truncated at 260 chars/);
    assert.doesNotMatch(truncatedOut, /BOUNDARY_LEAK/, 'secret redacted BEFORE truncation so no partial prefix leaks');

    // Full queryTabNetwork / networkAction filtering, path extraction, array slicing & query search
    const mockTab = {
      id: 't1',
      getNetwork: async ({ failedOnly, includeBody, requestId }) => {
        const all = [
          {
            requestId: 'r1',
            method: 'GET',
            url: 'https://api.example.com/orders?token=secret-t',
            status: 200,
            statusText: 'OK',
            type: 'Fetch',
            mimeType: 'application/json',
            ok: true,
            failed: false,
            hasJsonBody: true,
            jsonShape: scrubbed.shape,
            ...(includeBody || requestId === 'r1' ? { jsonBody: scrubbed.parsed } : {}),
          },
          {
            requestId: 'r2',
            method: 'POST',
            url: 'https://api.example.com/submit',
            status: 502,
            statusText: 'Bad Gateway',
            type: 'XHR',
            mimeType: 'text/plain',
            ok: false,
            failed: true,
            errorText: '',
            hasJsonBody: false,
          },
        ];
        return failedOnly ? all.filter((e) => e.failed) : all;
      },
    };
    const listText = await networkAction(mockTab, { json_only: true, url_includes: '/orders' });
    assert.match(listText, /\[r1\] GET 200 OK https:\/\/api\.example\.com\/orders\?token=\[redacted\]/);
    assert.match(listText, /\[JSON: 3 rows/);
    assert.doesNotMatch(listText, /\/submit/);

    const { text: sliceText, result: sliceRes } = await queryTabNetwork(mockTab, {
      request_id: 'r1',
      path: 'data.orders',
      offset: 1,
      limit: 1,
    });
    assert.equal(sliceRes.mode, 'detail');
    assert.equal(sliceRes.entries.length, 1);
    assert.equal(sliceRes.entries[0].jsonBody.length, 1);
    assert.equal(sliceRes.entries[0].jsonBody[0].title, 'Beta');
    assert.match(sliceText, /showing 1 of 3 items from offset 1/);

    const queryText = await networkAction(mockTab, { query: 'Gamma' });
    assert.match(queryText, /\[r1\] GET 200 OK/);

    const methodText = await networkAction(mockTab, { method: 'post', failed_only: true });
    assert.match(methodText, /\[r2\] POST 502 Bad Gateway/);

    // In-flight tracker: tracks XHR/Fetch, ignores SSE/analytics, settles waitForQuiet
    const tracker = createInFlightNetworkTracker();
    assert.equal(tracker.onRequestStart('sse-1', 'Fetch', 'https://app.test/api/events'), false, 'SSE ignored');
    assert.equal(tracker.onRequestStart('ga-1', 'Fetch', 'https://www.google-analytics.com/collect'), false, 'analytics ignored');
    assert.equal(tracker.onRequestStart('img-1', 'Image', 'https://app.test/logo.png'), false, 'Image ignored');
    const beforeSeq = tracker.getState().seq;
    assert.equal(tracker.onRequestStart('api-1', 'Fetch', 'https://app.test/api/items'), true);
    assert.equal(tracker.getState().count, 1);
    const waitPromise = tracker.waitForQuiet({ afterSeq: beforeSeq, maxWaitMs: 1_000 });
    setTimeout(() => tracker.onRequestEnd('api-1'), 35);
    const quietRes = await waitPromise;
    assert.equal(quietRes.quiet, true);
    assert.equal(quietRes.timedOut, false);
    assert.equal(tracker.getState().count, 0);

    // Extra coverage for expanded redactJsonSecrets keys, redactString on URLs in queryCapturedNetwork,
    // non-double-slicing of offset/limit, and quietMs in waitForQuiet
    const expandedRedacted = redactJsonSecrets({
      token: 'tok-plain',
      session_id: 'sid-123',
      cookies: 'a=b',
      credentials: 'creds-123',
      passphrase: 'my-passphrase',
      'x-api-key': 'x-key-1',
      'x-auth-token': 'x-tok-1',
      signing_secret: 'whsec_123',
      webhook_secret: 'wh_456',
      secret_key: 'sk_789',
      nested: { Bearer: 'x', ok: 'Bearer secret123456' },
      safe: 'visible',
    });
    for (const k of [
      'token',
      'session_id',
      'cookies',
      'credentials',
      'passphrase',
      'x-api-key',
      'x-auth-token',
      'signing_secret',
      'webhook_secret',
      'secret_key',
    ]) {
      assert.equal(expandedRedacted[k], '[redacted]', `expanded sensitive key "${k}" redacted`);
    }
    assert.equal(expandedRedacted.safe, 'visible');
    assert.deepEqual(expandedRedacted.nested, {
      Bearer: '[redacted]',
      ok: 'Bearer [redacted]',
    });
    assert.equal(summarizeJsonShape([{ a: 1 }, { a: 2 }]).rowCount, 2);

    // queryCapturedNetwork passes redactString into sanitizeCapturedUrl AND does not double-slice offset/limit
    const listArrayEntries = [
      { requestId: 'a1', method: 'GET', url: `https://api.example.com/1?custom=${savedFixture}`, status: 200, hasJsonBody: true, jsonBody: ['x0', 'x1', 'x2'] },
      { requestId: 'a2', method: 'GET', url: 'https://api.example.com/2', status: 200, hasJsonBody: true, jsonBody: ['y0', 'y1', 'y2'] },
      { requestId: 'a3', method: 'GET', url: 'https://api.example.com/3', status: 200, hasJsonBody: true, jsonBody: ['z0', 'z1', 'z2'] },
    ];
    const urlRedactedRes = queryCapturedNetwork(listArrayEntries, {
      redactString: (s) => redactSecrets(s),
    });
    assert.doesNotMatch(urlRedactedRes.entries[0].url, /ULTRA_SECRET_TOKEN/, 'queryCapturedNetwork passes redactString to sanitizeCapturedUrl');

    const includeBodyPaged = queryCapturedNetwork(listArrayEntries, {
      includeBody: true,
      offset: 1,
      limit: 1,
    });
    assert.equal(includeBodyPaged.entries.length, 1, 'includeBody slices request list by offset/limit');
    assert.equal(includeBodyPaged.entries[0].requestId, 'a2');
    assert.deepEqual(
      includeBodyPaged.entries[0].jsonBody,
      ['y0', 'y1', 'y2'],
      'includeBody with offset/limit does NOT double-slice top-level JSON array body'
    );

    const reqIdSliced = queryCapturedNetwork(listArrayEntries, {
      requestId: 'a2',
      offset: 1,
      limit: 1,
    });
    assert.equal(reqIdSliced.entries.length, 1);
    assert.deepEqual(reqIdSliced.entries[0].jsonBody, ['y1'], 'requestId with offset/limit slices JSON array body');

    // waitForQuiet honors quietMs (waits quietMs after request end and resets if a chained request starts)
    {
      const qTracker = createInFlightNetworkTracker();
      const seq0 = qTracker.getState().seq;
      qTracker.onRequestStart('q1', 'Fetch', 'https://app.test/api/1');
      const t0 = Date.now();
      const p = qTracker.waitForQuiet({ afterSeq: seq0, maxWaitMs: 1_000, quietMs: 50 });
      setTimeout(() => qTracker.onRequestEnd('q1'), 15);
      const r = await p;
      const elapsed = Date.now() - t0;
      assert.equal(r.quiet, true);
      assert.ok(elapsed >= 55, `waitForQuiet honored quietMs (${elapsed}ms >= 55ms)`);
    }
  }

  // =========================================================================
  // 3. Shadow Engine (isolated world, open shadow DOM, masking, cache, click,
  //    fillBatch, renderOverlays, True Network + Frame Settle)
  // =========================================================================
  {
    const dom = createSyntheticDom();

    // Build a realistic DOM with open shadow DOM, slot, password input, text input, select, checkbox, ARIA switch, and covered button
    const heading = dom.makeNode('h1');
    heading.appendChild(dom.makeText('Dashboard'));
    dom.body.appendChild(heading);

    const emailInput = dom.makeNode('input', { id: 'email', type: 'text', placeholder: 'Email', value: 'old@x.dev', rect: { left: 10, top: 60, right: 210, bottom: 90, width: 200, height: 30 } });
    dom.body.appendChild(emailInput);

    const pwInput = dom.makeNode('input', { id: 'pw', type: 'password', placeholder: 'Password', value: 'super-secret-pw', rect: { left: 10, top: 100, right: 210, bottom: 130, width: 200, height: 30 } });
    dom.body.appendChild(pwInput);

    const optFree = { value: 'free', label: 'Free', textContent: 'Free', selected: true };
    const optPro = { value: 'pro', label: 'Pro', textContent: 'Pro', selected: false };
    const planSelect = dom.makeNode('select', { id: 'plan', attrs: { 'aria-label': 'Plan' }, options: [optFree, optPro] });
    dom.body.appendChild(planSelect);

    const termsCheck = dom.makeNode('input', { id: 'terms', type: 'checkbox', attrs: { 'aria-label': 'Accept terms' }, checked: false });
    dom.body.appendChild(termsCheck);

    const ariaSwitch = dom.makeNode('button', { id: 'dark', attrs: { role: 'switch', 'aria-label': 'Dark mode', 'aria-checked': 'false' } });
    dom.body.appendChild(ariaSwitch);

    const ceNote = dom.makeNode('div', { id: 'ce', attrs: { role: 'textbox', 'aria-label': 'Secret Note' }, isContentEditable: true, textContent: 'raw-secret-note', rect: { left: 10, top: 150, right: 210, bottom: 180, width: 200, height: 30 } });
    dom.body.appendChild(ceNote);

    const coveredBtn = dom.makeNode('button', { id: 'covered-btn', rect: { left: 20, top: 200, right: 120, bottom: 230, width: 100, height: 30 } });
    coveredBtn.appendChild(dom.makeText('Covered'));
    dom.body.appendChild(coveredBtn);

    const overlayBlocker = dom.makeNode('div', { id: 'modal-backdrop', className: 'backdrop fixed' });
    overlayBlocker.appendChild(dom.makeText('Modal Cover'));

    // Custom element with open shadowRoot + slot
    const customHost = dom.makeNode('x-card', { id: 'card' });
    const shadowRoot = {
      nodeType: 11,
      host: customHost,
      childNodes: [],
      activeElement: null,
      elementFromPoint: () => null,
      appendChild(c) {
        c.parentNode = this;
        c.isConnected = true;
        this.childNodes.push(c);
        return c;
      },
      querySelectorAll(sel) {
        const out = [];
        for (const c of this.childNodes) {
          if (c.nodeType === 1 && sel.includes('password') && c.tagName === 'INPUT' && c.type === 'password') out.push(c);
        }
        return out;
      },
    };
    const shadowBtn = dom.makeNode('button', { id: 'shadow-save', rect: { left: 300, top: 100, right: 420, bottom: 130, width: 120, height: 30 } });
    shadowBtn.appendChild(dom.makeText('Shadow Save'));
    shadowRoot.appendChild(shadowBtn);
    const slottedSpan = dom.makeNode('span');
    slottedSpan.appendChild(dom.makeText('Slotted Label'));
    const slotEl = dom.makeNode('slot', { assignedNodes: [slottedSpan] });
    shadowRoot.appendChild(slotEl);
    customHost.shadowRoot = shadowRoot;
    dom.body.appendChild(customHost);

    // Separate main-world global vs isolated-world VM context sharing the same document!
    const mainWorldWindow = dom.makeWindow();
    const isolatedWin = dom.makeWindow();
    const isolatedCtx = vm.createContext({
      window: isolatedWin,
      document: dom.doc,
      location: { href: 'https://app.example.com/dashboard' },
      MutationObserver: dom.FakeMutationObserver,
      NodeFilter: { SHOW_ELEMENT: 1 },
      Event: class FakeEvent {
        constructor(type) {
          this.type = type;
        }
      },
      InputEvent: class FakeInputEvent {
        constructor(type) {
          this.type = type;
        }
      },
      HTMLInputElement: { prototype: {} },
      HTMLTextAreaElement: { prototype: {} },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      requestAnimationFrame: (cb) => setTimeout(cb, 1),
      cancelAnimationFrame: (id) => clearTimeout(id),
    });

    const cdpCalls = [];
    const shadowTab = {
      id: 't1',
      backend: 'builtin',
      navEpoch: 1,
      mainFrameId: null,
      shadowWorld: null,
      shadowLastTree: null,
      refs: createRefState(),
      secretTaintedNodes: new Map(),
      inFlightNetwork: createInFlightNetworkTracker(),
      getUrl: () => 'https://app.example.com/dashboard',
      getTitle: () => dom.doc.title,
      isLoading: () => false,
      getInFlightNetworkState() {
        return this.inFlightNetwork.getState();
      },
      waitForNetworkQuiet(opts) {
        return this.inFlightNetwork.waitForQuiet(opts);
      },
      cdp: {
        attach: async () => {},
        send: async (method, params = {}) => {
          cdpCalls.push({ method, params });
          if (method === 'Page.getFrameTree') {
            return { frameTree: { frame: { id: 'main-frame-1' }, childFrames: [] } };
          }
          if (method === 'Page.createIsolatedWorld') {
            return { executionContextId: 77 };
          }
          if (method === 'Runtime.evaluate' && params.contextId === 77) {
            const val = await vm.runInContext(params.expression, isolatedCtx);
            return { result: { value: val === undefined ? undefined : JSON.parse(JSON.stringify(val)) } };
          }
          if (method === 'Input.dispatchMouseEvent') {
            return {};
          }
          return {};
        },
      },
    };

    // 3a. Isolated world injection invariants
    const world = await ensureShadowEngine(shadowTab);
    assert.equal(world?.contextId, 77);
    assert.equal(isShadowEngineAttached(shadowTab), true);
    const createWorldCall = cdpCalls.find((c) => c.method === 'Page.createIsolatedWorld');
    assert.equal(createWorldCall?.params?.worldName, SHADOW_WORLD_NAME);
    assert.equal(createWorldCall?.params?.grantUniveralAccess, false, 'grantUniveralAccess MUST be false');
    assert.equal('__durangoShadow' in mainWorldWindow, false, 'zero globals leaked to main-world window');
    assert.ok(isolatedCtx.__durangoShadow, 'runtime installed exclusively in isolated world');

    // 3b. Snapshot with open Shadow DOM piercing + password masking + stable refs + cache hits
    const snap1 = await snapshotTab(shadowTab);
    assert.match(snap1.text, /- heading "Dashboard" \[ref=e\d+\] \[level=1\]/);
    assert.match(snap1.text, /- textbox "Password" \[ref=e\d+\] \[value="••••••"\]/, 'password masked in shadow snapshot');
    assert.doesNotMatch(snap1.text, /super-secret-pw/);
    assert.match(snap1.text, /- button "Shadow Save" \[ref=e\d+\]/, 'open shadow DOM button pierced');
    assert.match(snap1.text, /- text "Slotted Label"/, 'slot assignedNodes pierced');

    // Second snapshot with no DOM change -> cache hit (`unchanged: true`)
    const cachedRaw = await shadowSnapshot(shadowTab, { knownVersion: shadowTab.shadowLastTree.version });
    assert.equal(cachedRaw?.unchanged, true, 'clean DOM hits version cache');

    // Preserve refs across mutations
    const shadowBtnRef = snap1.text.match(/button "Shadow Save" \[ref=(e\d+)\]/)?.[1];
    assert.ok(shadowBtnRef);
    const resolvedBefore = resolveRef(shadowTab.refs, shadowBtnRef);
    assert.equal(resolvedBefore.ok, true);
    assert.equal(typeof resolvedBefore.shadowId, 'number');

    const extraP = dom.makeNode('p');
    extraP.appendChild(dom.makeText('Added dynamically'));
    dom.body.appendChild(extraP);
    dom.triggerMutation(dom.body, [extraP]);
    const snap2 = await snapshotTab(shadowTab, { preserveRefs: true });
    assert.match(snap2.text, new RegExp(`button "Shadow Save" \\[ref=${shadowBtnRef}\\]`), 'shadow ref stays stable across DOM mutations');
    assert.match(snap2.text, /Added dynamically/);

    // The second render must wake a text waiter even while a previous
    // mutation is still dirty. The check must not consume the snapshot cache.
    {
      isolatedCtx.__durangoShadowNotify = () => markShadowEngineDirty(shadowTab);
      const progress = dom.makeNode('p');
      const status = dom.makeText('Still waiting');
      progress.appendChild(status);
      dom.body.appendChild(progress);
      dom.triggerMutation();
      const dirtySeq = shadowTab.shadowDirtySeq;
      const pending = waitForAction(shadowTab, {
        text: 'Dashboard', text_gone: 'Still waiting', url_includes: '/dashboard', timeout_ms: 1000,
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(shadowTab.shadowWaiters?.size, 1);
      status.nodeValue = 'Finished';
      dom.triggerMutation(progress);
      assert.equal(shadowTab.shadowDirtySeq, dirtySeq + 1);
      assert.match(await pending, /Condition met/);
      assert.equal(shadowTab.shadowWaiters, undefined);
      assert.match((await snapshotTab(shadowTab, { preserveRefs: true })).text, /Finished/);
      delete isolatedCtx.__durangoShadowNotify;
    }

    // A change during the CDP response is observed before subscribing.
    {
      let calls = 0;
      const tab = { id: 'c20', cdp: { send: async () => {
        if (++calls === 1) markShadowEngineDirty(tab);
        return { result: { value: calls === 1 ? null : 'Ready' } };
      } } };
      await waitForAction(tab, { textGone: 'Loading' });
      assert.equal(calls, 2, 'a missing document must not satisfy text_gone');
      const controller = new AbortController();
      const waiting = waitForAction(tab, { text: 'Not ready' }, { signal: controller.signal });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(tab.shadowWaiters?.size, 1);
      controller.abort();
      await assert.rejects(waiting, /cancelled/);
      assert.equal(tab.shadowWaiters, undefined);
      await assert.rejects(waitForAction(tab, { text: 'Missing', timeout_ms: 100 }), /Timed out/);
      assert.equal(tab.shadowWaiters, undefined);
    }

    // Tainted contentEditable + tainted text input masked in snapshot
    const ceRef = snap2.text.match(/textbox "Secret Note" \[ref=(e\d+)\]/)?.[1];
    const ceSid = resolveRef(shadowTab.refs, ceRef).shadowId;
    shadowTab.secretTaintedNodes.set(`shadow:${ceSid}`, {
      shadowId: ceSid,
      shadowWorldEpoch: shadowTab.shadowWorld.epoch,
      shadowContextId: shadowTab.shadowWorld.contextId,
      sessionId: null,
      isPassword: false,
    });
    const snapTainted = await snapshotTab(shadowTab, { preserveRefs: true });
    assert.doesNotMatch(snapTainted.text, /raw-secret-note/, 'tainted contentEditable text never leaked in snapshot');
    assert.match(snapTainted.text, /textbox "Secret Note" \[ref=e\d+\] \[value="••••••"\]/);

    // Programmatic .value / .checked / selectedIndex changes invalidate clean cache WITHOUT MutationObserver!
    const cleanCheckBeforeProg = await shadowSnapshot(shadowTab, { knownVersion: shadowTab.shadowLastTree.version });
    assert.equal(cleanCheckBeforeProg?.unchanged, true);
    emailInput.value = 'programmatic@x.dev';
    const afterProgVal = await snapshotTab(shadowTab, { preserveRefs: true });
    assert.match(afterProgVal.text, /value="programmatic@x\.dev"/, 'programmatic input.value invalidates shadow cache');

    // MutationObserver attributeFilter includes class/style & open Shadow DOM roots are observed!
    const classStyleFilter = dom.observers[0]?.observed?.[0]?.opts?.attributeFilter || [];
    assert.ok(classStyleFilter.includes('class'), 'attributeFilter observes class');
    assert.ok(classStyleFilter.includes('style'), 'attributeFilter observes style');
    assert.ok(
      dom.observers.some((obs) => obs.observed.some((entry) => entry.root === shadowRoot)),
      'open shadowRoot discovered during walkChildren is observed by MutationObserver'
    );
    const cleanBeforeClass = await shadowSnapshot(shadowTab, { knownVersion: shadowTab.shadowLastTree.version });
    assert.equal(cleanBeforeClass?.unchanged, true);
    dom.triggerAttrMutation(shadowBtn, 'class');
    const afterShadowClassMut = await shadowSnapshot(shadowTab, { knownVersion: shadowTab.shadowLastTree.version });
    assert.equal(afterShadowClassMut?.unchanged, false, 'class mutation inside open Shadow DOM marks snapshot dirty');

    // evaluateAction marks shadow engine dirty so subsequent snapshotTab never returns stale cache
    await snapshotTab(shadowTab, { preserveRefs: true });
    const cleanBeforeEval = await shadowSnapshot(shadowTab, { knownVersion: shadowTab.shadowLastTree.version });
    assert.equal(cleanBeforeEval?.unchanged, true);
    await evaluateAction(shadowTab, { expression: '1 + 1' });
    assert.equal(shadowTab.shadowDirty, true, 'evaluateAction sets tab.shadowDirty');
    const afterEvalSnap = await snapshotTab(shadowTab, { preserveRefs: true });
    assert.equal(shadowTab.shadowDirty, false);
    assert.ok(afterEvalSnap.text.includes('Dashboard'));

    // <form> DOM clobbering does not crash shadowSnapshot (uses cached Element/Node prototypes & typeof guards)
    const clobberedForm = dom.makeNode('form', { id: 'clobber-form' });
    const innerInput = dom.makeNode('input', { id: 'inner', type: 'text', placeholder: 'Inner Field', value: 'ok' });
    clobberedForm.appendChild(innerInput);
    const clobberToken = { nodeType: 1, tagName: 'INPUT' };
    clobberedForm.getAttribute = clobberToken;
    clobberedForm.hasAttribute = clobberToken;
    clobberedForm.title = clobberToken;
    clobberedForm.id = clobberToken;
    dom.body.appendChild(clobberedForm);
    dom.triggerMutation(dom.body, [clobberedForm]);
    const clobberSnap = await snapshotTab(shadowTab, { preserveRefs: true });
    assert.match(clobberSnap.text, /textbox "Inner Field"/, '<form> DOM clobbering safely traversed without throwing');
    clobberedForm.remove();
    dom.triggerMutation(dom.body, []);

    // pageshow resets pageHidden after pagehide (bfcache restoration)
    isolatedWin.dispatchWindowEvent('pagehide');
    const hiddenSettle = await shadowSettle(shadowTab, { initialWaitMs: 5, quietMs: 5, maxWaitMs: 100 });
    assert.equal(hiddenSettle?.status, 'navigating', 'pagehide puts shadowSettle in navigating state');
    isolatedWin.dispatchWindowEvent('pageshow');
    const restoredSettle = await shadowSettle(shadowTab, { initialWaitMs: 5, quietMs: 5, maxWaitMs: 100 });
    assert.equal(restoredSettle?.status, 'none', 'pageshow resets pageHidden so shadowSettle resumes normally');

    // isBusy ignores hidden aria-busy="true" and determinate progressbar (with aria-valuenow)
    const hiddenBusy = dom.makeNode('div', {
      attrs: { 'aria-busy': 'true', hidden: '' },
      style: { display: 'none', visibility: 'hidden', opacity: '0' },
      rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
    });
    const determinateBar = dom.makeNode('div', {
      attrs: { role: 'progressbar', 'aria-valuenow': '40' },
      rect: { left: 10, top: 10, right: 110, bottom: 20, width: 100, height: 10 },
    });
    dom.body.appendChild(hiddenBusy);
    dom.body.appendChild(determinateBar);
    const tBusyCheck = Date.now();
    const nonBusySettle = await shadowSettle(shadowTab, { initialWaitMs: 10, quietMs: 10, maxWaitMs: 300 });
    assert.equal(nonBusySettle?.status, 'none', 'hidden aria-busy and determinate progressbar do not stall shadowSettle');
    assert.ok(Date.now() - tBusyCheck < 200, 'non-busy settle did not wait until maxWaitMs');
    hiddenBusy.remove();
    determinateBar.remove();

    // 3c. 1-shot prepareClick targeting + occlusion detection (and shadow DOM piercing)
    const coveredRef = snap2.text.match(/button "Covered" \[ref=(e\d+)\]/)?.[1];
    const coveredSid = resolveRef(shadowTab.refs, coveredRef).shadowId;
    dom.setHitOverride(() => overlayBlocker);
    const occRes = await shadowPrepareClick(shadowTab, coveredSid, { checkOcclusion: true });
    assert.equal(occRes.ok, false);
    assert.equal(occRes.covered, true);
    assert.match(occRes.covering, /div#modal-backdrop/);

    // Shadow root elementFromPoint piercing succeeds when hit resolves to shadowBtn
    shadowRoot.elementFromPoint = () => shadowBtn;
    dom.setHitOverride(() => customHost);
    const shadowClickPt = await shadowPrepareClick(shadowTab, resolvedBefore.shadowId, { checkOcclusion: true });
    assert.equal(shadowClickPt.ok, true);
    assert.equal(shadowClickPt.x, 360);
    assert.equal(shadowClickPt.y, 115);

    // Mandatory assertions can start checking on a real mutation without
    // waiting a frame. No elapsed-time thresholds, including on slow CI.
    let scheduledFrames = 0;
    const originalRaf = isolatedCtx.requestAnimationFrame;
    isolatedCtx.requestAnimationFrame = (cb) => { scheduledFrames++; return originalRaf(cb); };
    const mutationOpts = { beforeMutationSeq: shadowClickPt.mutationSeq, maxWaitMs: 200 };
    dom.triggerMutation();
    const guardedSettle = await shadowSettle(shadowTab, { ...mutationOpts, expectDomChange: true });
    assert.equal(guardedSettle.status, 'mutated');
    assert.equal(scheduledFrames, 0);
    await shadowSettle(shadowTab, mutationOpts);
    assert.ok(scheduledFrames > 0, 'unguarded actions still wait for a rendered frame');
    isolatedCtx.requestAnimationFrame = originalRaf;

    // 3d. 1-shot fillBatch (text + select + checkbox + ARIA switch + secret taint + contentEditable fallback)
    const emailSid = resolveRef(shadowTab.refs, snap2.text.match(/textbox "Email" \[ref=(e\d+)\]/)?.[1]).shadowId;
    const planSid = resolveRef(shadowTab.refs, snap2.text.match(/combobox "Plan" \[ref=(e\d+)\]/)?.[1]).shadowId;
    const termsSid = resolveRef(shadowTab.refs, snap2.text.match(/checkbox "Accept terms" \[ref=(e\d+)\]/)?.[1]).shadowId;
    const switchSid = resolveRef(shadowTab.refs, snap2.text.match(/switch "Dark mode" \[ref=(e\d+)\]/)?.[1]).shadowId;

    const batchRes = await shadowFillBatch(shadowTab, [
      { ref: 'e2', sid: emailSid, kind: 'text', value: 'new@x.dev', clear: true, isSecret: false },
      { ref: 'e4', sid: planSid, kind: 'select', values: ['Pro'] },
      { ref: 'e5', sid: termsSid, kind: 'toggle', checked: true },
      { ref: 'e6', sid: switchSid, kind: 'toggle', checked: true },
    ]);
    assert.equal(batchRes.results.length, 4);
    assert.equal(batchRes.results.every((r) => r.ok), true);
    assert.equal(emailInput.value, 'new@x.dev');
    assert.equal(optPro.selected, true);
    assert.equal(termsCheck.checked, true);
    assert.equal(ariaSwitch.getAttribute('aria-checked'), 'true');

    // contentEditable signals fallback cleanly
    const ceFallback = await shadowFillBatch(shadowTab, [
      { ref: ceRef, sid: ceSid, kind: 'text', value: 'x', clear: true },
    ]);
    assert.equal(ceFallback.results[0].fallback, true);
    assert.equal(ceFallback.results[0].reason, 'contenteditable');

    // Multi-line React-controlled <textarea> + wrapper resolution + code editor fallback
    {
      const trackerVals = [];
      const dispatchedEvents = [];
      const notesTa = dom.makeNode('textarea', { attrs: { 'aria-label': 'Release Notes' }, value: 'old line' });
      notesTa._valueTracker = {
        setValue(v) {
          trackerVals.push(v);
        },
      };
      notesTa.dispatchEvent = (ev) => {
        dispatchedEvents.push(ev.type);
      };
      notesTa.closest = () => null;
      notesTa.ownerDocument = { defaultView: isolatedCtx };

      const taWrapper = dom.makeNode('div', { attrs: { role: 'textbox', 'aria-label': 'Wrapped Notes' } });
      taWrapper.isContentEditable = false;
      taWrapper.closest = () => null;
      taWrapper.querySelector = () => null;
      taWrapper.querySelectorAll = () => [notesTa];

      const cmWrapper = dom.makeNode('div', { attrs: { class: 'cm-editor', role: 'textbox', 'aria-label': 'Code Editor' } });
      cmWrapper.isContentEditable = false;
      cmWrapper.closest = (sel) => (String(sel).includes('.cm-editor') ? cmWrapper : null);
      const cmContent = dom.makeNode('div', { attrs: { class: 'cm-content', contenteditable: 'true' } });
      cmContent.isContentEditable = true;
      cmContent.closest = (sel) => (String(sel).includes('.cm-editor') ? cmWrapper : null);
      cmWrapper.querySelector = (sel) => (String(sel).includes('.cm-content') ? cmContent : null);
      cmWrapper.querySelectorAll = () => [cmContent];

      dom.body.appendChild(notesTa);
      dom.body.appendChild(taWrapper);
      dom.body.appendChild(cmWrapper);
      dom.triggerMutation(dom.body, [notesTa, taWrapper, cmWrapper]);

      const snapMulti = await snapshotTab(shadowTab, { preserveRefs: true });
      const notesRef = snapMulti.text.match(/textbox "Release Notes" \[ref=(e\d+)\]/)?.[1];
      const wrappedRef = snapMulti.text.match(/textbox "Wrapped Notes" \[ref=(e\d+)\]/)?.[1];
      const cmRef = snapMulti.text.match(/textbox "Code Editor" \[ref=(e\d+)\]/)?.[1];
      assert.ok(notesRef && wrappedRef && cmRef, `expected textarea/wrapper/cm refs in:\n${snapMulti.text}`);

      const notesSid = resolveRef(shadowTab.refs, notesRef).shadowId;
      const wrappedSid = resolveRef(shadowTab.refs, wrappedRef).shadowId;
      const cmSid = resolveRef(shadowTab.refs, cmRef).shadowId;

      const multiRes = await shadowFillBatch(shadowTab, [
        { ref: notesRef, sid: notesSid, kind: 'text', value: 'Line 1\nLine 2\nLine 3', clear: true },
      ]);
      assert.equal(multiRes.results[0].ok, true);
      assert.equal(notesTa.value, 'Line 1\nLine 2\nLine 3');
      assert.equal(trackerVals[0], 'old line', 'React _valueTracker notified with previous value');
      assert.ok(dispatchedEvents.includes('input') && dispatchedEvents.includes('change'));

      // Wrapper container resolves into inner <textarea> cleanly without Illegal invocation
      const wrapRes = await shadowFillBatch(shadowTab, [
        { ref: wrappedRef, sid: wrappedSid, kind: 'text', value: 'Wrapped A\nWrapped B', clear: true },
      ]);
      assert.equal(wrapRes.results[0].ok, true);
      assert.equal(notesTa.value, 'Wrapped A\nWrapped B');

      // CodeMirror wrapper falls back cleanly to CDP CmdOrCtrl+a + Backspace + insertText
      const cmRes = await shadowFillBatch(shadowTab, [
        { ref: cmRef, sid: cmSid, kind: 'text', value: 'const x = 1;\nconst y = 2;', clear: true },
      ]);
      assert.equal(cmRes.results[0].fallback, true);
      assert.equal(cmRes.results[0].reason, 'contenteditable');
    }

    // 3e. 1-shot renderOverlays ([eN] badges + secret mask over password & tainted fields + viewport metrics) + removeOverlay
    const overlayRes = await shadowRenderOverlays(shadowTab, {
      overlayId: '__durango_overlay_test__',
      annotateEntries: [{ ref: shadowBtnRef, sid: resolvedBefore.shadowId }],
      secretTaintedSids: [ceSid],
    });
    assert.equal(overlayRes.ok, true);
    assert.equal(overlayRes.overlayId, '__durango_overlay_test__');
    assert.equal(overlayRes.annotatedCount, 1);
    assert.equal(overlayRes.maskedCount, 2, 'masked both secret-tainted contentEditable and non-empty password input');
    assert.deepEqual(overlayRes.viewport, { width: 1280, height: 800, dpr: 2, scrollX: 0, scrollY: 0 });
    assert.ok(dom.doc.getElementById('__durango_overlay_test__'), 'overlay attached to document');
    assert.equal(await shadowRemoveOverlay(shadowTab, '__durango_overlay_test__'), true);
    assert.equal(dom.doc.getElementById('__durango_overlay_test__'), null, 'overlay cleanly removed');

    // renderOverlays fails CLOSED on unknown/stale sid instead of silently deleting/ignoring it!
    const unknownSidOverlay = await shadowRenderOverlays(shadowTab, {
      overlayId: '__durango_unknown_sid_test__',
      secretTaintedSids: [999999],
    });
    assert.equal(unknownSidOverlay.ok, false);
    assert.equal(unknownSidOverlay.unmaskedRisk, true, 'renderOverlays fails closed on unknown shadow sid');
    // Remove the synthetic unknown sid from taintedSids inside isolatedCtx by re-running with a fresh world below.

    // captureScreenshot:
    // (a) disables preferVisibleTab whenever any secret mask or annotation overlay is active,
    // (b) enables preferVisibleTab for active Chrome tabs with NO overlays,
    // (c) fails CLOSED when a non-password secretTaintedNodes entry has a stale shadowWorldEpoch and no backendNodeId!
    {
      const sampleJpeg = Buffer.from([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x0c, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
      ]).toString('base64');
      const captureFastCalls = [];
      // Temporarily empty pwInput & ceNote so no overlay is created on the plain active screenshot
      const origPw = pwInput.value;
      const origCe = ceNote.textContent;
      pwInput.value = '';
      ceNote.textContent = '';
      const origTainted = shadowTab.secretTaintedNodes;
      const origRefs = shadowTab.refs;
      const origWorld = shadowTab.shadowWorld;
      const origLastTree = shadowTab.shadowLastTree;
      shadowTab.secretTaintedNodes = new Map();
      shadowTab.refs = createRefState();
      // Reset taintedSids in isolated world via a fresh world attach
      const origSendForShot = shadowTab.cdp.send;
      let nextCtxId = 78;
      const isolatedCtx2 = vm.createContext({
        window: dom.makeWindow(),
        document: dom.doc,
        location: { href: 'https://app.example.com/dashboard' },
        MutationObserver: dom.FakeMutationObserver,
        NodeFilter: { SHOW_ELEMENT: 1 },
        Event: class FakeEvent { constructor(type) { this.type = type; } },
        InputEvent: class FakeInputEvent { constructor(type) { this.type = type; } },
        HTMLInputElement: { prototype: {} },
        HTMLTextAreaElement: { prototype: {} },
        setTimeout, clearTimeout, setInterval, clearInterval,
        requestAnimationFrame: (cb) => setTimeout(cb, 1),
        cancelAnimationFrame: (id) => clearTimeout(id),
      });
      shadowTab.active = true;
      shadowTab.captureFast = async (opts) => {
        captureFastCalls.push(opts);
        return { data: sampleJpeg, mimeType: 'image/jpeg' };
      };
      shadowTab.cdp.send = async (method, params = {}) => {
        if (method === 'Page.createIsolatedWorld') return { executionContextId: nextCtxId };
        if (method === 'Runtime.evaluate' && params.contextId === nextCtxId) {
          const val = await vm.runInContext(params.expression, isolatedCtx2);
          return { result: { value: val === undefined ? undefined : JSON.parse(JSON.stringify(val)) } };
        }
        return origSendForShot(method, params);
      };
      invalidateShadowEngine(shadowTab);
      const world2 = await ensureShadowEngine(shadowTab);
      assert.ok(world2.epoch > world.epoch, 'shadowWorld.epoch increments monotonically on re-attach');
      const snapW2 = await snapshotTab(shadowTab);
      const w2EmailRef = snapW2.text.match(/textbox "Email" \[ref=(e\d+)\]/)?.[1];

      // Plain active screenshot with no overlays -> preferVisibleTab: true
      await captureScreenshot(shadowTab, { annotate: false });
      assert.equal(captureFastCalls.at(-1)?.preferVisibleTab, true, 'plain active screenshot uses preferVisibleTab: true');

      // Annotated screenshot -> preferVisibleTab: false (forces BeginMainFrame paint)
      await captureScreenshot(shadowTab, { annotate: true });
      assert.equal(captureFastCalls.at(-1)?.preferVisibleTab, false, 'annotated screenshot disables preferVisibleTab');

      // Type secret into non-password field via typeAction -> stores shadowWorldEpoch & eagerly resolves backendNodeId (when available)
      const secretArgs = { ref: w2EmailRef, text: 'top-secret-api-key', clear: true };
      secretArgs[Symbol.for('durango.secretTyped')] = true;
      await typeAction(shadowTab, secretArgs);
      const taintedEntry = [...shadowTab.secretTaintedNodes.values()][0];
      assert.equal(taintedEntry?.shadowWorldEpoch, world2.epoch, 'typeAction records shadowWorldEpoch on tainted node');
      assert.equal(taintedEntry?.shadowContextId, world2.contextId, 'typeAction records shadowContextId on tainted node');

      // Active screenshot with secret mask overlay -> preferVisibleTab: false!
      await captureScreenshot(shadowTab, { annotate: false });
      assert.equal(captureFastCalls.at(-1)?.preferVisibleTab, false, 'secret-masked screenshot MUST disable preferVisibleTab');

      // Now invalidate & re-attach Shadow Engine (new world epoch) while non-password tainted node has NO backendNodeId -> MUST fail CLOSED!
      delete taintedEntry.backendNodeId;
      nextCtxId = 79;
      const isolatedCtx3 = vm.createContext({
        window: dom.makeWindow(),
        document: dom.doc,
        location: { href: 'https://app.example.com/dashboard' },
        MutationObserver: dom.FakeMutationObserver,
        NodeFilter: { SHOW_ELEMENT: 1 },
        Event: class FakeEvent { constructor(type) { this.type = type; } },
        InputEvent: class FakeInputEvent { constructor(type) { this.type = type; } },
        HTMLInputElement: { prototype: {} },
        HTMLTextAreaElement: { prototype: {} },
        setTimeout, clearTimeout, setInterval, clearInterval,
        requestAnimationFrame: (cb) => setTimeout(cb, 1),
        cancelAnimationFrame: (id) => clearTimeout(id),
      });
      shadowTab.cdp.send = async (method, params = {}) => {
        if (method === 'Page.createIsolatedWorld') return { executionContextId: nextCtxId };
        if (method === 'Runtime.evaluate' && params.contextId === nextCtxId) {
          const val = await vm.runInContext(params.expression, isolatedCtx3);
          return { result: { value: val === undefined ? undefined : JSON.parse(JSON.stringify(val)) } };
        }
        return origSendForShot(method, params);
      };
      invalidateShadowEngine(shadowTab);
      const world3 = await ensureShadowEngine(shadowTab);
      assert.ok(world3.epoch > world2.epoch);
      await assert.rejects(
        () => captureScreenshot(shadowTab, { annotate: false }),
        /Screenshot refused: a secret/i,
        'stale shadowId secret-taint entry with no backendNodeId fails CLOSED after Shadow Engine re-attach'
      );

      // Restore tab state for subsequent 3f assertions
      pwInput.value = origPw;
      ceNote.textContent = origCe;
      shadowTab.secretTaintedNodes = origTainted;
      shadowTab.refs = origRefs;
      shadowTab.shadowWorld = origWorld;
      shadowTab.shadowLastTree = origLastTree;
      delete shadowTab.captureFast;
      shadowTab.cdp.send = origSendForShot;
    }

    // 3f. True Network + Frame Settle: instant mutation vs async in-flight fetch wait
    const seqBefore = isolatedCtx.__durangoShadow.getMutationSeq();
    dom.triggerMutation();
    const tFastStart = performance.now();
    const fastSettle = await shadowSettle(shadowTab, {
      beforeMutationSeq: seqBefore,
      initialWaitMs: 20,
      quietMs: 10,
      maxWaitMs: 300,
    });
    const fastMs = performance.now() - tFastStart;
    assert.equal(fastSettle.status, 'mutated');
    assert.ok(fastMs < 200, `instant mutation settled quickly (${Math.round(fastMs)}ms)`);

    // clickAction waits for in-flight XHR/Fetch started during click before returning!
    let fetchFinished = false;
    const origCdpSend = shadowTab.cdp.send;
    shadowTab.cdp.send = async (method, params = {}) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        shadowTab.inFlightNetwork.onRequestStart('async-click-req', 'Fetch', 'https://app.example.com/api/save');
        setTimeout(() => {
          fetchFinished = true;
          shadowTab.inFlightNetwork.onRequestEnd('async-click-req');
        }, 90);
      }
      return origCdpSend(method, params);
    };
    const clickRes = await clickAction(shadowTab, { ref: shadowBtnRef });
    shadowTab.cdp.send = origCdpSend;
    assert.match(clickRes, /Clicked/);
    assert.equal(fetchFinished, true, 'clickAction waited for triggered async Fetch to finish before returning');

    // invalidateShadowEngine clears both shadowWorld and shadowLastTree
    invalidateShadowEngine(shadowTab);
    assert.equal(shadowTab.shadowWorld, null);
    assert.equal(shadowTab.shadowLastTree, null);
    assert.equal(isShadowEngineAttached(shadowTab), false);

    // Verify buildSnapshotFromShadowTree + diffSnapshot interoperability
    const refsObj = createRefState();
    const rows = Array.from({ length: 18 }, (_, i) => ({ r: 'listitem', id: i + 1, n: `Row ${i + 1}` }));
    const sA = buildSnapshotFromShadowTree({
      tabId: 't1',
      url: 'https://app.test/list',
      title: 'List',
      tree: rows,
      allocateRef: beginRefGeneration(refsObj),
    });
    const sB = buildSnapshotFromShadowTree({
      tabId: 't1',
      url: 'https://app.test/list',
      title: 'List',
      tree: [...rows, { r: 'listitem', id: 19, n: 'Row 19' }],
      allocateRef: beginRefGeneration(refsObj, { preserveExisting: true }),
    });
    const diff = diffSnapshot(sA, sB);
    assert.ok(diff?.isDiff, 'shadow tree snapshots produce compact diff');
    assert.match(diff.text, /\+ - listitem "Row 19"/);

    // 3d. Placeholder matching, unassociated sibling checkbox labels, filtered-snapshot diff baseline,
    //     and safe unique detached-ref auto-recovery (positive + safety negative cases).
    {
      const ergDom = createSyntheticDom();
      // TodoMVC-style labeled input with distinct placeholder + unassociated sibling <label> checkboxes
      const todoLabel = ergDom.makeNode('label', { attrs: { for: 'todo-input' } });
      todoLabel.appendChild(ergDom.makeText('New Todo Input'));
      const todoInput = ergDom.makeNode('input', {
        id: 'todo-input',
        type: 'text',
        placeholder: 'What needs to be done?',
      });
      todoInput.labels = [todoLabel];
      ergDom.body.appendChild(todoLabel);
      ergDom.body.appendChild(todoInput);

      const todoItem = ergDom.makeNode('div', { className: 'view' });
      const todoCheckbox = ergDom.makeNode('input', { className: 'toggle', type: 'checkbox' });
      const todoTextLabel = ergDom.makeNode('label');
      todoTextLabel.appendChild(ergDom.makeText('beta'));
      todoItem.appendChild(todoCheckbox);
      todoItem.appendChild(todoTextLabel);
      ergDom.body.appendChild(todoItem);

      // Wikipedia-style search box that dynamically upgrades from searchbox -> combobox
      const wikiHost = ergDom.makeNode('div', { id: 'wiki-search-host' });
      const wikiSearch = ergDom.makeNode('input', {
        type: 'search',
        attrs: { 'aria-label': 'Search Wikipedia' },
      });
      wikiHost.appendChild(wikiSearch);
      ergDom.body.appendChild(wikiHost);

      // Ambiguous buttons (two buttons with exact same name) to test recovery refuses to guess
      const dupHost = ergDom.makeNode('div', { id: 'dup-host' });
      const dupA = ergDom.makeNode('button');
      dupA.appendChild(ergDom.makeText('Delete'));
      const dupB = ergDom.makeNode('button');
      dupB.appendChild(ergDom.makeText('Delete'));
      dupHost.appendChild(dupA);
      dupHost.appendChild(dupB);
      ergDom.body.appendChild(dupHost);

      // Add >= 16 filler list items so diffSnapshot activates (>= 15 lines threshold)
      const fillerList = ergDom.makeNode('ul');
      for (let i = 1; i <= 18; i += 1) {
        const li = ergDom.makeNode('li');
        li.appendChild(ergDom.makeText(`Article section ${i}`));
        fillerList.appendChild(li);
      }
      ergDom.body.appendChild(fillerList);

      const ergIsolatedWin = ergDom.makeWindow();
      const ergIsolated = vm.createContext({
        window: ergIsolatedWin,
        document: ergDom.doc,
        location: { href: 'https://erg.example.com/page' },
        MutationObserver: ergDom.FakeMutationObserver,
        NodeFilter: { SHOW_ELEMENT: 1 },
        Event: class FakeEvent {
          constructor(type) {
            this.type = type;
          }
        },
        InputEvent: class FakeInputEvent {
          constructor(type) {
            this.type = type;
          }
        },
        HTMLInputElement: { prototype: {} },
        HTMLTextAreaElement: { prototype: {} },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        requestAnimationFrame: (cb) => setTimeout(cb, 1),
        cancelAnimationFrame: (id) => clearTimeout(id),
      });
      const ergTab = {
        id: 't99',
        backend: 'builtin',
        url: 'https://erg.example.com/page',
        title: 'Ergonomics Test',
        navEpoch: 1,
        refs: createRefState(),
        secretTaintedNodes: new Map(),
        inFlightNetwork: createInFlightNetworkTracker(),
        getUrl: () => 'https://erg.example.com/page',
        getTitle: () => 'Ergonomics Test',
        isLoading: () => false,
        getInFlightNetworkState() {
          return this.inFlightNetwork.getState();
        },
        waitForNetworkQuiet(opts) {
          return this.inFlightNetwork.waitForQuiet(opts);
        },
        markAgentInput() {},
        async ensureAwake() {},
        cdp: {
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame-erg' } } };
            if (method === 'Page.createIsolatedWorld') return { executionContextId: 88 };
            if (method === 'Runtime.evaluate') {
              assert.equal(params.contextId, 88);
              const val = vm.runInContext(params.expression, ergIsolated);
              return { result: { value: val } };
            }
            if (method === 'Input.insertText') {
              if (ergDom.doc.activeElement && 'value' in ergDom.doc.activeElement) {
                ergDom.doc.activeElement.value = `${ergDom.doc.activeElement.value || ''}${params.text || ''}`;
              }
              return {};
            }
            if (method === 'Input.dispatchKeyEvent' || method === 'Input.dispatchMouseEvent') return {};
            return {};
          },
        },
      };

      // Placeholder appears in outline & matches query even when input has a distinct <label>
      const foundByPlaceholder = await snapshotTab(ergTab, {
        preserveRefs: true,
        interactiveOnly: true,
        query: 'What needs to be done',
      });
      assert.match(
        foundByPlaceholder.text,
        /- textbox "New Todo Input" \[ref=e\d+\] \[placeholder="What needs to be done\?"\]/,
        'placeholder included in outline and matched by query'
      );
      const todoInputRef = foundByPlaceholder.text.match(/textbox "New Todo Input" \[ref=(e\d+)\]/)?.[1];
      assert.ok(todoInputRef);

      // Filtered snapshot ALSO populated tab.lastSnapshot baseline, so next action diff is compact!
      assert.ok(ergTab.lastSnapshot?.lines?.length >= 15, 'filtered snapshot stored unfiltered baseline for diffing');
      const revealedBtn = ergDom.makeNode('button');
      revealedBtn.appendChild(ergDom.makeText('New Action'));
      ergDom.body.appendChild(revealedBtn);
      ergDom.triggerMutation(ergDom.body, [revealedBtn]);
      const diffAfterFiltered = await snapshotTab(ergTab, { preserveRefs: true, diff: true });
      assert.equal(diffAfterFiltered.isDiff, true, 'snapshot after filtered lookup emits compact diff');
      assert.match(diffAfterFiltered.text, /\+ - button "New Action"/);

      // Unassociated sibling <label> names the checkbox even under interactive_only: true,
      // AND standalone snapshot with preserveRefs: true keeps todoInputRef unchanged!
      const interactiveSnap = await snapshotTab(ergTab, { preserveRefs: true, interactiveOnly: true });
      assert.match(interactiveSnap.text, /- checkbox "beta" \[ref=e\d+\]/, 'unassociated sibling <label> names checkbox');
      assert.match(
        interactiveSnap.text,
        new RegExp(`textbox "New Todo Input" \\[ref=${todoInputRef}\\]`),
        'preserveRefs keeps existing input ref identical across filtered snapshots'
      );

      // Stale/detached ref auto-recovery: replace <input type="search"> with role="combobox" of same name
      const wikiRef = interactiveSnap.text.match(/searchbox "Search Wikipedia" \[ref=(e\d+)\]/)?.[1];
      assert.ok(wikiRef, 'found initial Wikipedia searchbox ref');
      wikiSearch.remove();
      const upgradedCombo = ergDom.makeNode('input', {
        type: 'text',
        attrs: { role: 'combobox', 'aria-label': 'Search Wikipedia' },
      });
      wikiHost.appendChild(upgradedCombo);
      ergDom.triggerMutation(wikiHost, [upgradedCombo]);

      const typedRecovered = await typeAction(ergTab, { ref: wikiRef, text: 'Durango, Colorado' });
      assert.match(typedRecovered, /Typed "Durango, Colorado"/);
      assert.equal(upgradedCombo.value, 'Durango, Colorado', 'typeAction auto-recovered detached searchbox -> combobox');

      // Safety negative test: ambiguous replacement (2 buttons named "Delete") MUST NOT auto-recover!
      const snapForDup = await snapshotTab(ergTab, { preserveRefs: true });
      const dupRef = snapForDup.text.match(/button "Delete" \[ref=(e\d+)\]/)?.[1];
      assert.ok(dupRef);
      dupA.remove();
      const dupC = ergDom.makeNode('button');
      dupC.appendChild(ergDom.makeText('Delete'));
      dupHost.appendChild(dupC);
      ergDom.triggerMutation(dupHost, [dupC]);
      await assert.rejects(
        () => clickAction(ergTab, { ref: dupRef }),
        /is no longer on the page/,
        'ambiguous detached ref (2 matching buttons) refuses to guess'
      );

      // 8. Browser polish regression tests:
      //    (a) JSON Document capture, current-page network scoping, and *-api-key query redaction
      //    (b) Strict interactive_only + query filtering (no stray static text)
      //    (c) Layout-table compaction vs data-table preservation
      //    (d) Plain-text read mode (`mode: "text"`) via Shadow Engine & CDP fallback
      assert.equal(
        isCapturableJsonResponse({
          type: 'Document',
          mimeType: 'application/json; charset=utf-8',
          url: 'https://httpbin.org/get',
          status: 200,
        }),
        true,
        'direct JSON Document navigation is captured'
      );
      assert.equal(
        isCapturableJsonResponse({
          type: 'Document',
          mimeType: 'text/html; charset=utf-8',
          url: 'https://example.com/graphql',
          status: 200,
        }),
        false,
        'HTML Document at /graphql is not treated as JSON'
      );

      const scrubbedAlgolia = sanitizeCapturedUrl(
        'https://latency.algolia.net/1/indexes/docs/query?x-algolia-api-key=pub987654&google_api_key=g123&x-auth-token=tok1&client-secret=sec2&q=model+context+protocol&page=2'
      );
      assert.doesNotMatch(scrubbedAlgolia, /pub987654/, 'x-algolia-api-key query param redacted');
      assert.doesNotMatch(scrubbedAlgolia, /g123/, 'google_api_key query param redacted');
      assert.doesNotMatch(scrubbedAlgolia, /tok1/, 'x-auth-token query param redacted');
      assert.doesNotMatch(scrubbedAlgolia, /sec2/, 'client-secret query param redacted');
      assert.match(scrubbedAlgolia, /q=model\+context\+protocol/, 'benign search query preserved');
      assert.match(scrubbedAlgolia, /page=2/, 'benign pagination param preserved');

      const scrubbedJsonKeys = redactJsonSecrets({
        'x-algolia-api-key': 'alg123',
        service_api_key: 'svc456',
        search_query: 'durango',
      });
      assert.equal(scrubbedJsonKeys['x-algolia-api-key'], '[redacted]');
      assert.equal(scrubbedJsonKeys.service_api_key, '[redacted]');
      assert.equal(scrubbedJsonKeys.search_query, 'durango');

      // Page-navigation scoping in queryCapturedNetwork & formatCapturedNetworkOutput
      const multiPageEntries = [
        {
          requestId: 'gh-1',
          method: 'GET',
          url: 'https://github.com/api/feed',
          type: 'Fetch',
          status: 200,
          mimeType: 'application/json',
          hasJsonBody: true,
          jsonBody: { items: [{ id: 1 }] },
          pageEpoch: 1,
        },
        {
          requestId: 'hb-1',
          method: 'GET',
          url: 'https://httpbin.org/get',
          type: 'Document',
          status: 200,
          mimeType: 'application/json',
          hasJsonBody: true,
          jsonBody: { url: 'https://httpbin.org/get' },
          pageEpoch: 2,
        },
      ];
      const curPageOnly = queryCapturedNetwork(multiPageEntries, { jsonOnly: true, currentPageEpoch: 2 });
      assert.equal(curPageOnly.entries.length, 1, 'default network query scopes to current page');
      assert.equal(curPageOnly.entries[0].requestId, 'hb-1');
      assert.equal(curPageOnly.hiddenEarlierPageCount, 1);
      const curPageFmt = formatCapturedNetworkOutput(curPageOnly, { tabId: 'c1' });
      assert.match(curPageFmt, /httpbin\.org\/get/);
      assert.doesNotMatch(curPageFmt, /github\.com/);
      assert.match(curPageFmt, /1 earlier-page request hidden \(pass all_pages: true\)/);

      const allPagesRes = queryCapturedNetwork(multiPageEntries, { jsonOnly: true, allPages: true, currentPageEpoch: 2 });
      assert.equal(allPagesRes.entries.length, 2, 'all_pages: true returns all buffered pages');
      const allPagesFmt = formatCapturedNetworkOutput(allPagesRes, { tabId: 'c1' });
      assert.match(allPagesFmt, /--- earlier page #1 ---/);
      assert.match(allPagesFmt, /--- current page ---/);

      const emptyNewPage = queryCapturedNetwork(multiPageEntries, { currentPageEpoch: 3 });
      assert.equal(emptyNewPage.entries.length, 0, 'new page with no traffic does not leak stale entries');
      assert.equal(emptyNewPage.hiddenEarlierPageCount, 2);
      const emptyNewPageFmt = formatCapturedNetworkOutput(emptyNewPage, { tabId: 'c1' });
      assert.match(emptyNewPageFmt, /2 earlier-page requests hidden; pass all_pages: true/);

      // Strict interactive_only + query: plain text containing "search" MUST NOT leak into interactive-only snapshot!
      const strayParagraph = ergDom.makeNode('p');
      strayParagraph.appendChild(ergDom.makeText('You can search thousands of articles on this site.'));
      ergDom.body.appendChild(strayParagraph);
      ergDom.triggerMutation(ergDom.body, [strayParagraph]);
      const strictInteractive = await snapshotTab(ergTab, {
        preserveRefs: true,
        interactiveOnly: true,
        query: 'search',
      });
      assert.match(strictInteractive.text, /combobox "Search Wikipedia"/);
      assert.doesNotMatch(
        strictInteractive.text,
        /thousands of articles/,
        'interactive_only + query must not leak matching static text nodes'
      );

      // Layout-table compaction (HN-style nested tables + empty spacer rows) vs real data table
      const tableDom = createSyntheticDom();
      const outerLayout = tableDom.makeNode('table');
      const outerTr1 = tableDom.makeNode('tr');
      const outerTd1 = tableDom.makeNode('td');
      const innerLayout = tableDom.makeNode('table');
      const storyRow = tableDom.makeNode('tr');
      const rankTd = tableDom.makeNode('td');
      rankTd.appendChild(tableDom.makeText('1.'));
      const titleTd = tableDom.makeNode('td');
      const storyLink = tableDom.makeNode('a', { attrs: { href: 'https://story.example.com' } });
      storyLink.appendChild(tableDom.makeText('Compact outlines save tokens'));
      titleTd.appendChild(storyLink);
      storyRow.appendChild(rankTd);
      storyRow.appendChild(titleTd);
      const spacerRow = tableDom.makeNode('tr');
      const spacerTd = tableDom.makeNode('td');
      spacerRow.appendChild(spacerTd);
      innerLayout.appendChild(storyRow);
      innerLayout.appendChild(spacerRow);
      outerTd1.appendChild(innerLayout);
      outerTr1.appendChild(outerTd1);
      outerLayout.appendChild(outerTr1);
      tableDom.body.appendChild(outerLayout);

      const dataTable = tableDom.makeNode('table');
      const thead = tableDom.makeNode('thead');
      const headTr = tableDom.makeNode('tr');
      const th1 = tableDom.makeNode('th');
      th1.appendChild(tableDom.makeText('Metric'));
      const th2 = tableDom.makeNode('th');
      th2.appendChild(tableDom.makeText('Value'));
      headTr.appendChild(th1);
      headTr.appendChild(th2);
      thead.appendChild(headTr);
      dataTable.tHead = thead;
      dataTable.appendChild(thead);
      const bodyTr = tableDom.makeNode('tr');
      const metricTd = tableDom.makeNode('td');
      metricTd.appendChild(tableDom.makeText('Latency'));
      const valTd = tableDom.makeNode('td');
      const valLink = tableDom.makeNode('a', { attrs: { href: '/metrics' } });
      valLink.appendChild(tableDom.makeText('12ms'));
      valTd.appendChild(valLink);
      bodyTr.appendChild(metricTd);
      bodyTr.appendChild(valTd);
      dataTable.appendChild(bodyTr);
      tableDom.body.appendChild(dataTable);

      const mainEl = tableDom.makeNode('main');
      const h1 = tableDom.makeNode('h1');
      h1.appendChild(tableDom.makeText('Model Context Protocol'));
      const p1 = tableDom.makeNode('p');
      p1.appendChild(
        tableDom.makeText(
          'The Model Context Protocol is an open standard introduced to standardize how AI systems integrate with external tools and data sources cleanly.'
        )
      );
      const p2 = tableDom.makeNode('p');
      p2.appendChild(tableDom.makeText('Secondary paragraph about unrelated architecture topics.'));
      const pwInput = tableDom.makeNode('input', { type: 'password' });
      pwInput.value = 'SuperSecretPassword!';
      mainEl.appendChild(h1);
      mainEl.appendChild(p1);
      mainEl.appendChild(p2);
      mainEl.appendChild(pwInput);
      const navEl = tableDom.makeNode('nav');
      navEl.appendChild(tableDom.makeText('Top Navigation Chrome Skip Link'));
      tableDom.body.appendChild(navEl);
      tableDom.body.appendChild(mainEl);

      const tableWin = tableDom.makeWindow();
      const tableIsolated = vm.createContext({
        window: tableWin,
        document: tableDom.doc,
        location: { href: 'https://news.example.com/' },
        MutationObserver: tableDom.FakeMutationObserver,
        Element: { prototype: {} },
        Node: { prototype: {} },
        HTMLElement: { prototype: {} },
        NodeFilter: { SHOW_ELEMENT: 1 },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
      });
      const tableTab = {
        id: 't100',
        backend: 'builtin',
        url: 'https://news.example.com/',
        title: 'News',
        navEpoch: 1,
        refs: createRefState(),
        secretTaintedNodes: new Map(),
        inFlightNetwork: createInFlightNetworkTracker(),
        getUrl: () => 'https://news.example.com/',
        getTitle: () => 'News',
        isLoading: () => false,
        cdp: {
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame-table' } } };
            if (method === 'Page.createIsolatedWorld') return { executionContextId: 99 };
            if (method === 'Runtime.evaluate') {
              const val = vm.runInContext(params.expression, tableIsolated);
              return { result: { value: val } };
            }
            return {};
          },
        },
      };

      const compactOutline = await snapshotTab(tableTab, { preserveRefs: true });
      assert.match(compactOutline.text, /link "Compact outlines save tokens"/);
      // Nested layout tables must NOT emit repetitive cell summaries or empty spacer rows
      const tableRoleMatches = compactOutline.text.match(/- table\b/g) || [];
      assert.equal(tableRoleMatches.length, 1, 'only the real data table emits role=table; layout tables flatten');
      assert.match(compactOutline.text, /- columnheader "Metric"/, 'data table headers preserved');
      assert.match(compactOutline.text, /- cell "Latency"/, 'plain-text data cell compacted to 1 line');
      assert.doesNotMatch(
        compactOutline.text,
        /- cell "12ms"/,
        'rich cell containing a link does not duplicate link text as cell name'
      );

      // A filter on a static cell must preserve the action in its sibling.
      const context = await snapshotTab(tableTab, { query: 'Latency', preserveRefs: true });
      assert.match(context.text, /link "12ms"/);
      assert.doesNotMatch(context.text, /columnheader "Metric"/);

      // Both tree providers use the same compact format, pagination guard
      // and logical ref sequence. Simulate a session with five-digit refs.
      {
        const tree = Array.from({ length: 300 }, (_, i) => {
          const id = i * 6 + 1;
          return { r: 'row', id, c: [
            { r: 'cell', n: `Ticket ${1001 + i}`, id: id + 1 },
            { r: 'cell', n: 'Team 1', id: id + 2 },
            { r: 'cell', n: 'Queued', id: id + 3 },
            { r: 'cell', id: id + 4, c: [{ r: 'button', n: 'Inspect', id: id + 5 }] },
          ] };
        });
        const flatten = ({ r, id, n, c = [] }, parentId) => [
          { role: { value: r }, nodeId: id, backendDOMNodeId: id, childIds: c.map(child => child.id), parentId, name: { value: n } },
          ...c.flatMap(child => flatten(child, id)),
        ];
        const nodes = tree.flatMap(row => flatten(row, undefined));
        for (const build of [buildSnapshotFromShadowTree, buildSnapshot]) {
          const take = (opts = {}) => build({
            tree, nodes, tabId: 'c1', url: 'https://example.org/',
            allocateRef: (backendId, meta) => `e${30_000 + (backendId ?? meta.shadowId)}`, ...opts,
          });
          const full = take({ maxChars: 60_000 });
          assert.equal(full.nextCursor, undefined);
          assert.equal(full.text.match(/button "Inspect"/g)?.length, 300);
          assert.match(full.text, /Ticket 1300.*\n.*button "Inspect" \[ref=e31800\]/);
          const row = take({ query: 'Ticket 1300 Inspect' });
          assert.match(row.text, /cell "Ticket 1300"/);
          assert.match(row.text, /button "Inspect" \[ref=e31800\]/);
          assert.doesNotMatch(row.text, /Ticket 1299/);
          const interactive = take({ query: 'Ticket 1300', interactiveOnly: true });
          assert.match(interactive.text, /button "Inspect" \[ref=e31800\]/);
          assert.doesNotMatch(interactive.text, /Queued/);
          const first = take({ maxChars: 400 });
          assert.ok(first.nextCursor);
          assert.ok(first.text.includes(first.nextCursor));
          assert.doesNotMatch(first.text, /pass a larger/);
          assert.throws(() => take({ cursor: first.nextCursor, tabId: 'c2' }), /cursor expired/);
          assert.throws(() => take({ cursor: first.nextCursor, query: 'Ticket' }), /cursor expired/);
          const second = take({ maxChars: 60_000, cursor: first.nextCursor });
          assert.equal(second.nextCursor, undefined);
          assert.deepEqual(
            [...first.text.split('\n').slice(1, -1), ...second.text.split('\n').slice(1)],
            full.lines, 'resuming with a larger budget neither drops nor repeats a row'
          );
        }
      }

      // A row may have no own accessible name. Scope against sibling cell text
      // even when the previously requested outline omitted the metric column.
      await snapshotTab(tableTab, { query: '12ms', preserveRefs: true });
      const metricLink = { role: 'link', name: '12ms', strict: true };
      await assert.rejects(
        () => clickAction(tableTab, { ...metricLink, within: { role: 'row', text: 'Metric' } }),
        /No element matched/
      );
      const metricClick = await clickAction(tableTab, { ...metricLink, within: { role: 'row', text: 'Latency' } });
      assert.match(metricClick, /Clicked e\d+ \(link "12ms"\)/);

      // Plain-text mode via Shadow Engine
      const textSnap = await snapshotTab(tableTab, { mode: 'text' });
      assert.equal(textSnap.mode, 'text');
      assert.match(textSnap.text, /# Model Context Protocol/);
      assert.match(textSnap.text, /open standard introduced to standardize/);
      assert.doesNotMatch(textSnap.text, /Top Navigation Chrome/, 'text mode prefers <main> and omits <nav> chrome');
      assert.doesNotMatch(textSnap.text, /SuperSecretPassword!/, 'text mode never leaks password inputs');

      const filteredTextSnap = await snapshotTab(tableTab, { mode: 'text', query: 'open standard' });
      assert.match(filteredTextSnap.text, /open standard introduced/);
      assert.doesNotMatch(filteredTextSnap.text, /unrelated architecture topics/, 'text mode query filters paragraphs');

      // =========================================================================
      // 4. Multi-term `|` OR queries, text-mode infobox/table context,
      //    `<select>` option_value exposure, and semantic action targeting
      // =========================================================================
      assert.deepEqual(parseQueryClauses('Population|Elevation'), [['population'], ['elevation']]);
      assert.deepEqual(parseQueryClauses('population 2020 | elevation ft | '), [
        ['population', '2020'],
        ['elevation', 'ft'],
      ]);

      // Wikipedia-style infobox + interactive form controls in synthetic DOM
      const wikiDom = createSyntheticDom();
      const wikiMain = wikiDom.makeNode('main');
      const wikiH1 = wikiDom.makeNode('h1');
      wikiH1.appendChild(wikiDom.makeText('Durango, Colorado'));
      const infobox = wikiDom.makeNode('table');
      const addInfoRow = (cells) => {
        const tr = wikiDom.makeNode('tr');
        for (const { tag, text } of cells) {
          const cell = wikiDom.makeNode(tag);
          cell.appendChild(wikiDom.makeText(text));
          tr.appendChild(cell);
        }
        infobox.appendChild(tr);
      };
      addInfoRow([{ tag: 'th', text: 'Country' }, { tag: 'td', text: 'United States' }]);
      addInfoRow([{ tag: 'th', text: 'State' }, { tag: 'td', text: 'Colorado' }]);
      addInfoRow([{ tag: 'th', text: 'County' }, { tag: 'td', text: 'La Plata' }]);
      addInfoRow([{ tag: 'th', text: 'Elevation' }, { tag: 'td', text: '6,532 ft (1,991 m)' }]);
      addInfoRow([{ tag: 'th', text: 'Population (2020)' }]);
      addInfoRow([{ tag: 'th', text: '• Total' }, { tag: 'td', text: '19,071' }]);
      addInfoRow([{ tag: 'th', text: '• Density' }, { tag: 'td', text: '1,148/sq mi' }]);
      addInfoRow([{ tag: 'th', text: 'Area' }]);
      addInfoRow([{ tag: 'th', text: '• Total' }, { tag: 'td', text: '14.8 sq mi' }]);
      wikiMain.appendChild(wikiH1);
      wikiMain.appendChild(infobox);
      const introP = wikiDom.makeNode('p');
      introP.appendChild(
        wikiDom.makeText(
          'Durango is a home rule municipality in La Plata County, Colorado, United States, located in the Animas River valley.'
        )
      );
      wikiMain.appendChild(introP);

      // Interactive controls for semantic targeting + select option_value tests
      const box = (left, top, width, height) => ({ left, top, right: left + width, bottom: top + height, width, height });
      const startHeading = wikiDom.makeNode('h2');
      startHeading.appendChild(wikiDom.makeText('Start'));
      const startBtn = wikiDom.makeNode('button', { rect: box(20, 20, 80, 30) });
      startBtn.appendChild(wikiDom.makeText('Start'));
      const searchBtn = wikiDom.makeNode('button', { rect: box(120, 20, 80, 30) });
      searchBtn.appendChild(wikiDom.makeText('Search'));
      const searchInput = wikiDom.makeNode('input', {
        type: 'search',
        attrs: { 'aria-label': 'Search Wikipedia', placeholder: 'Search' },
        rect: box(20, 70, 200, 30),
      });
      const nameInput = wikiDom.makeNode('input', {
        type: 'text',
        attrs: { 'aria-label': 'Customer name' },
        rect: box(20, 110, 200, 30),
      });
      const opt1 = { value: '1', label: 'Option 1', textContent: 'Option 1', selected: true };
      const opt2 = { value: '2', label: 'Option 2', textContent: 'Option 2', selected: false };
      const optSame = { value: 'Medium', label: 'Medium', textContent: 'Medium', selected: false };
      const dropdown = wikiDom.makeNode('select', {
        attrs: { 'aria-label': 'Choose option' },
        options: [opt1, opt2, optSame],
        rect: box(20, 150, 160, 30),
      });
      const submitBtn = wikiDom.makeNode('button', { rect: box(20, 200, 120, 32) });
      submitBtn.appendChild(wikiDom.makeText('Submit order'));
      const dupBtn1 = wikiDom.makeNode('button', { rect: box(20, 250, 80, 30) });
      dupBtn1.appendChild(wikiDom.makeText('Remove'));
      const dupBtn2 = wikiDom.makeNode('button', { rect: box(120, 250, 80, 30) });
      dupBtn2.appendChild(wikiDom.makeText('Remove'));

      wikiMain.appendChild(startHeading);
      wikiMain.appendChild(startBtn);
      wikiMain.appendChild(searchBtn);
      wikiMain.appendChild(searchInput);
      wikiMain.appendChild(nameInput);
      wikiMain.appendChild(dropdown);
      wikiMain.appendChild(submitBtn);
      for (const [label, button] of [['Alpha task', dupBtn1], ['Beta task', dupBtn2]]) {
        const row = wikiDom.makeNode('li');
        row.appendChild(button);
        row.appendChild(wikiDom.makeText(label));
        wikiMain.appendChild(row);
      }
      wikiDom.body.appendChild(wikiMain);

      const wikiWin = wikiDom.makeWindow();
      const wikiIsolated = vm.createContext({
        window: wikiWin,
        document: wikiDom.doc,
        location: { href: 'https://en.wikipedia.org/wiki/Durango,_Colorado' },
        MutationObserver: wikiDom.FakeMutationObserver,
        Event: class FakeEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
        InputEvent: class FakeInputEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
        HTMLInputElement: { prototype: {} },
        HTMLTextAreaElement: { prototype: {} },
        Element: { prototype: {} },
        Node: { prototype: {} },
        HTMLElement: { prototype: {} },
        NodeFilter: { SHOW_ELEMENT: 1 },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        requestAnimationFrame: (cb) => setTimeout(cb, 1),
        cancelAnimationFrame: (id) => clearTimeout(id),
      });
      const wikiClicks = [];
      const wikiTypedTexts = [];
      const wikiTab = {
        id: 't101',
        backend: 'builtin',
        url: 'https://en.wikipedia.org/wiki/Durango,_Colorado',
        title: 'Durango, Colorado - Wikipedia',
        navEpoch: 1,
        refs: createRefState(),
        secretTaintedNodes: new Map(),
        inFlightNetwork: createInFlightNetworkTracker(),
        getUrl: () => 'https://en.wikipedia.org/wiki/Durango,_Colorado',
        getTitle: () => 'Durango, Colorado - Wikipedia',
        isLoading: () => false,
        cdp: {
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame-wiki' } } };
            if (method === 'Page.createIsolatedWorld') return { executionContextId: 101 };
            if (method === 'Runtime.evaluate') {
              const val = vm.runInContext(params.expression, wikiIsolated);
              return { result: { value: val } };
            }
            if (method === 'Input.dispatchMouseEvent') {
              if (params.type === 'mousePressed') wikiClicks.push({ x: params.x, y: params.y });
              return {};
            }
            if (method === 'Input.insertText') {
              wikiTypedTexts.push(params.text);
              return {};
            }
            if (method === 'Input.dispatchKeyEvent') return {};
            return {};
          },
        },
      };

      // 4a. Text mode infobox formatting + `|` OR query preserves section header's sub-rows
      const wikiTextOr = await snapshotTab(wikiTab, { mode: 'text', query: 'Population|Elevation' });
      assert.match(wikiTextOr.text, /Elevation: 6,532 ft \(1,991 m\)/, 'key-value table row formatted cleanly');
      assert.match(wikiTextOr.text, /Population \(2020\)/, 'matched section header included');
      assert.match(wikiTextOr.text, /• Total: 19,071/, 'infobox sub-row value attached to matched Population header');
      assert.match(wikiTextOr.text, /• Density: 1,148\/sq mi/, 'sibling sub-row preserved');
      assert.doesNotMatch(wikiTextOr.text, /14\.8 sq mi/, 'unrelated Area section omitted');
      assert.doesNotMatch(wikiTextOr.text, /United States/, 'unrelated Country row omitted');

      // 4b. CDP AX tree fallback also formats tables and preserves section context on `|` OR query
      const cdpInfoboxText = buildReadableTextFromAXTree({
        tabId: 'c50',
        url: 'https://en.wikipedia.org/wiki/Durango,_Colorado',
        title: 'Durango, Colorado',
        nodes: [
          { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
          { nodeId: '2', parentId: '1', role: { value: 'table' }, childIds: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'] },
          { nodeId: 'r1', parentId: '2', role: { value: 'row' }, childIds: ['r1a', 'r1b'] },
          { nodeId: 'r1a', parentId: 'r1', role: { value: 'rowheader' }, name: { value: 'State' } },
          { nodeId: 'r1b', parentId: 'r1', role: { value: 'cell' }, name: { value: 'Colorado' } },
          { nodeId: 'r2', parentId: '2', role: { value: 'row' }, childIds: ['r2a', 'r2b'] },
          { nodeId: 'r2a', parentId: 'r2', role: { value: 'rowheader' }, name: { value: 'Elevation' } },
          { nodeId: 'r2b', parentId: 'r2', role: { value: 'cell' }, name: { value: '6,532 ft' } },
          { nodeId: 'r3', parentId: '2', role: { value: 'row' }, childIds: ['r3a'] },
          { nodeId: 'r3a', parentId: 'r3', role: { value: 'rowheader' }, name: { value: 'Population (2020)' } },
          { nodeId: 'r4', parentId: '2', role: { value: 'row' }, childIds: ['r4a', 'r4b'] },
          { nodeId: 'r4a', parentId: 'r4', role: { value: 'rowheader' }, name: { value: '• Total' } },
          { nodeId: 'r4b', parentId: 'r4', role: { value: 'cell' }, name: { value: '19,071' } },
          { nodeId: 'r5', parentId: '2', role: { value: 'row' }, childIds: ['r5a'] },
          { nodeId: 'r5a', parentId: 'r5', role: { value: 'rowheader' }, name: { value: 'Area' } },
          { nodeId: 'r6', parentId: '2', role: { value: 'row' }, childIds: ['r6a', 'r6b'] },
          { nodeId: 'r6a', parentId: 'r6', role: { value: 'rowheader' }, name: { value: '• Total' } },
          { nodeId: 'r6b', parentId: 'r6', role: { value: 'cell' }, name: { value: '14.8 sq mi' } },
        ],
        query: 'Population|Elevation',
      });
      assert.match(cdpInfoboxText.text, /Elevation: 6,532 ft/);
      assert.match(cdpInfoboxText.text, /Population \(2020\)\n• Total: 19,071/);
      assert.doesNotMatch(cdpInfoboxText.text, /14\.8 sq mi/);

      // 4c. Outline mode `|` OR query + `<select>` option_value exposure
      const wikiOutlineOr = await snapshotTab(wikiTab, { preserveRefs: true, query: 'Start|Choose option' });
      assert.match(wikiOutlineOr.text, /button "Start"/);
      assert.match(
        wikiOutlineOr.text,
        /combobox "Choose option" \[ref=e\d+\] \[value="Option 1"\] \[option_value="1"\]/,
        'distinct <select> option value exposed alongside visible label'
      );

      // 4d. Semantic targeting WITHOUT passing a ref:
      // Reset refs to prove semantic targeting works on a fresh tab with zero prior snapshot refs!
      wikiTab.refs = createRefState();
      wikiClicks.length = 0;
      const semClick = await clickAction(wikiTab, { query: 'Start' });
      assert.match(semClick, /Clicked e\d+ \(button "Start"\)/, 'semantic click prefers button "Start" over heading "Start"');
      assert.equal(wikiClicks.length, 1);
      assert.equal(wikiClicks[0].x, 60, 'clicked center of Start button (20 + 80/2)');

      // Semantic type prefers searchbox over "Search" button
      wikiTypedTexts.length = 0;
      const semType = await typeAction(wikiTab, { query: 'Search', text: 'Durango, Colorado' });
      assert.match(semType, /Typed "Durango, Colorado" into e\d+ \(searchbox "Search Wikipedia"\)/);
      assert.deepEqual(wikiTypedTexts, ['Durango, Colorado']);

      // Semantic select by role + reports underlying option value when different from label
      const semSelectDiff = await selectAction(wikiTab, { role: 'combobox', values: ['Option 2'] });
      assert.match(semSelectDiff, /Selected \["Option 2"\] \(value="2"\) in e\d+ \(combobox "Choose option"\)/);
      const afterSelectSnap = await snapshotTab(wikiTab, { preserveRefs: true, query: 'Choose option' });
      assert.match(afterSelectSnap.text, /\[value="Option 2"\] \[option_value="2"\]/);

      // Identical label & value omits redundant (value=...) and [option_value=...]
      const semSelectSame = await selectAction(wikiTab, { role: 'combobox', values: ['Medium'] });
      assert.match(semSelectSame, /Selected \["Medium"\] in e\d+ \(combobox "Choose option"\)/);
      assert.doesNotMatch(semSelectSame, /\(value=/);
      const afterSelectSameSnap = await snapshotTab(wikiTab, { preserveRefs: true, query: 'Choose option' });
      assert.match(afterSelectSameSnap.text, /\[value="Medium"\]/);
      assert.doesNotMatch(afterSelectSameSnap.text, /\[option_value=/);

      // Semantic fillAction (fields by query/role + submit_query, zero refs!)
      wikiClicks.length = 0;
      const semFill = await fillAction(wikiTab, {
        fields: [
          { query: 'Customer name', value: 'Test Agent' },
          { role: 'combobox', values: ['Option 2'] },
        ],
        submit_query: 'Submit order',
      });
      assert.match(semFill, /Filled 2 fields/);
      assert.match(semFill, /and clicked e\d+ \(button "Submit order"\)/);
      assert.equal(nameInput.value, 'Test Agent');
      assert.equal(opt2.selected, true);
      assert.equal(wikiClicks.length, 1);
      assert.equal(wikiClicks[0].x, 80, 'clicked Submit order button');

      // A failed semantic lookup must never be retried as a spatial guess.
      wikiClicks.length = 0;
      const remove = { role: 'button', name: 'Remove', spatial_fallback: true };
      await assert.rejects(
        () => clickAction(wikiTab, remove),
        /Ambiguous target: 2 elements.*e\d+.*Alpha task.*e\d+.*Beta task/
      );
      await assert.rejects(
        () => clickAction(wikiTab, { ...remove, within: { role: 'listitem', text: 'Unknown' } }),
        /No element matched.*within/
      );
      await assert.rejects(() => clickAction(wikiTab, { ...remove, within: { text: 'Beta' } }), /within needs/);
      await assert.rejects(() => clickAction(wikiTab, { ...remove, nth: -1 }), /zero-based/);
      await assert.rejects(() => clickAction(wikiTab, { query: 'Start', strict: true }), /Ambiguous target/);
      assert.equal(wikiClicks.length, 0);
      await clickAction(wikiTab, { ...remove, within: { role: 'listitem', text: 'BETA  task' } });
      await clickAction(wikiTab, { ...remove, strict: false });
      await clickAction(wikiTab, { ...remove, nth: 0, strict: true });
      assert.deepEqual(wikiClicks.map((pt) => pt.x), [160, 60, 60]);

      // Semantic nth disambiguation & helpful error messages
      wikiClicks.length = 0;
      const semNth = await clickAction(wikiTab, { query: 'Remove', nth: 1 });
      assert.match(semNth, /Clicked e\d+ \(button "Remove"\)/);
      assert.equal(wikiClicks[0].x, 160, 'nth=1 clicked second Remove button (120 + 80/2)');

      await assert.rejects(
        () => clickAction(wikiTab, { query: 'Remove', nth: 5 }),
        /Only 2 elements matched query "Remove"/
      );
      await assert.rejects(
        () => clickAction(wikiTab, { query: 'DefinitelyMissingControl' }),
        /No element matched query "DefinitelyMissingControl".*Visible controls:/
      );

      // 4e. Text-mode `query` trims long prose paragraphs to matching sentences while keeping structured infobox rows intact
      const longProseBody = [
        'Area\n• Total: 2,194 km 2 (847 sq mi)\n• Metro: 13,452 km 2 (5,194 sq mi)\n• Rank: 45th in Japan\nHighest elevation: 2,017 m\nPopulation (May 2025)\n• Total: 14,254,039\n• Density: 6,363/km 2',
        'Tokyo, officially the Tokyo Metropolis, is the capital and most populous city of Japan. The population of the city proper was over 14 million as of 2023. The Greater Tokyo Area, which includes Tokyo and parts of six neighboring prefectures, is the third-most populous metropolitan area in the world, with 33 million residents as of 2025. [13]',
        'Lying at the head of Tokyo Bay, Tokyo is part of the Kanto region, on the central coast of Honshu, Japan\'s largest island. It is Japan\'s economic center and the seat of the Japanese government and the Emperor of Japan. The Tokyo Metropolitan Government administers Tokyo\'s central 23 special wards, which formerly made up Tokyo City; various commuter towns and suburbs in its western area; and two outlying island chains, the Tokyo Islands. Although most of the world recognizes Tokyo as a city, since 1943 its governing structure has been more akin to that of a prefecture. Special wards in Tokyo include Chiyoda, Shinjuku, and Shibuya.',
      ].join('\n\n');
      const trimmedTextSnap = formatReadableTextSnapshot({
        tabId: 'c106',
        url: 'https://en.wikipedia.org/wiki/Tokyo',
        title: 'Tokyo - Wikipedia',
        bodyText: longProseBody,
        query: 'Population|Area',
        maxChars: 3000,
      });
      assert.match(trimmedTextSnap.text, /Area\n• Total: 2,194 km 2/);
      assert.match(trimmedTextSnap.text, /Population \(May 2025\)\n• Total: 14,254,039/);
      assert.match(trimmedTextSnap.text, /The population of the city proper was over 14 million/);
      assert.match(trimmedTextSnap.text, /western area/);
      assert.doesNotMatch(
        trimmedTextSnap.text,
        /Special wards in Tokyo include Chiyoda/,
        'unrelated trailing sentences of long prose paragraphs are trimmed'
      );
      assert.doesNotMatch(
        trimmedTextSnap.text,
        /Lying at the head of Tokyo Bay/,
        'unrelated leading sentences of long prose paragraphs are trimmed'
      );

      // Empty title omits noisy `· ""` in outline, text mode, and pageLine
      const emptyOutline = buildSnapshot({
        tabId: 'c107',
        url: 'https://httpbin.org/post',
        title: '',
        nodes: [
          { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
          { nodeId: '2', parentId: '1', role: { value: 'StaticText' }, name: { value: '{"form":{"size":"medium"}}' } },
        ],
        allocateRef: beginRefGeneration(createRefState()),
      });
      assert.match(emptyOutline.text, /^Tab c107 · https:\/\/httpbin\.org\/post\n/);
      assert.doesNotMatch(emptyOutline.text, /· ""/);

      const emptyTextSnap = formatReadableTextSnapshot({
        tabId: 'c107',
        url: 'https://httpbin.org/post',
        title: '',
        bodyText: '{"form":{"size":"medium"}}',
      });
      assert.match(emptyTextSnap.text, /^Tab c107 · https:\/\/httpbin\.org\/post \(text\)\n/);
      assert.doesNotMatch(emptyTextSnap.text, /· ""/);
      assert.equal(
        pageLine({ getUrl: () => 'https://httpbin.org/post', getTitle: () => '' }),
        'https://httpbin.org/post'
      );
      assert.equal(
        pageLine({ getUrl: () => 'https://example.com/', getTitle: () => 'Example' }),
        'https://example.com/ · "Example"'
      );

      // 4f. Unlabeled dropdown option previews, preceding unassociated <label>, and multi-dropdown option disambiguation
      const unlabeledDom = createSyntheticDom();
      const unlabMain = unlabeledDom.makeNode('main');
      const sizeOpt1 = { value: 'sm', label: 'Small', textContent: 'Small', selected: true };
      const sizeOpt2 = { value: 'md', label: 'Medium', textContent: 'Medium', selected: false };
      const sizeOpt3 = { value: 'lg', label: 'Large', textContent: 'Large', selected: false };
      const unlabeledSelect1 = unlabeledDom.makeNode('select', {
        options: [sizeOpt1, sizeOpt2, sizeOpt3],
        rect: box(20, 20, 160, 30),
      });
      const choiceOpt0 = { value: '', label: 'Please select an option', textContent: 'Please select an option', selected: true };
      const choiceOpt1 = { value: '1', label: 'Option 1', textContent: 'Option 1', selected: false };
      const choiceOpt2 = { value: '2', label: 'Option 2', textContent: 'Option 2', selected: false };
      const unlabeledSelect2 = unlabeledDom.makeNode('select', {
        options: [choiceOpt0, choiceOpt1, choiceOpt2],
        rect: box(20, 70, 160, 30),
      });
      const looseLabel = unlabeledDom.makeNode('label');
      looseLabel.appendChild(unlabeledDom.makeText('Category'));
      const catOpt1 = { value: 'news', label: 'News', textContent: 'News', selected: true };
      const catOpt2 = { value: 'tech', label: 'Tech', textContent: 'Tech', selected: false };
      const looseLabeledSelect = unlabeledDom.makeNode('select', {
        options: [catOpt1, catOpt2],
        rect: box(20, 120, 160, 30),
      });
      unlabMain.appendChild(unlabeledSelect1);
      unlabMain.appendChild(unlabeledSelect2);
      unlabMain.appendChild(looseLabel);
      unlabMain.appendChild(looseLabeledSelect);
      unlabeledDom.body.appendChild(unlabMain);

      const unlabWin = unlabeledDom.makeWindow();
      const unlabIsolated = vm.createContext({
        window: unlabWin,
        document: unlabeledDom.doc,
        location: { href: 'https://the-internet.herokuapp.com/dropdown' },
        MutationObserver: unlabeledDom.FakeMutationObserver,
        Event: class FakeEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
        InputEvent: class FakeInputEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
        HTMLInputElement: { prototype: {} },
        HTMLTextAreaElement: { prototype: {} },
        Element: { prototype: {} },
        Node: { prototype: {} },
        HTMLElement: { prototype: {} },
        NodeFilter: { SHOW_ELEMENT: 1 },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        requestAnimationFrame: (cb) => setTimeout(cb, 1),
        cancelAnimationFrame: (id) => clearTimeout(id),
      });
      const unlabTab = {
        id: 't102',
        backend: 'builtin',
        url: 'https://the-internet.herokuapp.com/dropdown',
        title: 'The Internet',
        navEpoch: 1,
        refs: createRefState(),
        secretTaintedNodes: new Map(),
        inFlightNetwork: createInFlightNetworkTracker(),
        getUrl: () => 'https://the-internet.herokuapp.com/dropdown',
        getTitle: () => 'The Internet',
        isLoading: () => false,
        cdp: {
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
            if (method === 'Page.createIsolatedWorld') return { executionContextId: 66 };
            if (method === 'Runtime.evaluate') {
              const res = vm.runInContext(params.expression, unlabIsolated);
              const resolved = res && typeof res.then === 'function' ? await res : res;
              return { result: { value: resolved } };
            }
            if (method === 'Runtime.releaseObject') return {};
            return {};
          },
        },
      };

      const unlabSnap = await snapshotTab(unlabTab, { preserveRefs: true });
      assert.match(
        unlabSnap.text,
        /combobox \[ref=e\d+\] \[value="Small"\] \[option_value="sm"\] \[options="Small, Medium, Large"\]/,
        'unlabeled <select> exposes option preview in outline'
      );
      assert.match(
        unlabSnap.text,
        /combobox \[ref=e\d+\] \[value="Please select an option"\] \[options="Please select an option, Option 1, Option 2"\]/,
        'second unlabeled <select> exposes its distinct option preview'
      );
      assert.match(
        unlabSnap.text,
        /combobox "Category" \[ref=e\d+\] \[value="News"\] \[option_value="news"\]/,
        'preceding unassociated <label> gives accessible name to <select>'
      );
      assert.doesNotMatch(
        unlabSnap.text,
        /combobox "Category"[^\n]*\[options=/,
        'labeled <select> stays compact without redundant [options=...]'
      );

      // Disambiguate TWO unlabeled dropdowns by role + requested option value/label (picks 2nd dropdown!)
      const disambigByRole = await selectAction(unlabTab, { role: 'combobox', values: ['Option 2'] });
      assert.match(disambigByRole, /Selected \["Option 2"\] \(value="2"\)/);
      assert.equal(choiceOpt2.selected, true, 'role=combobox auto-picked the 2nd unlabeled dropdown containing Option 2');
      assert.equal(sizeOpt1.selected, true, '1st unlabeled dropdown remained untouched');

      // Target unlabeled dropdown directly by query matching an option label
      const byOptionQuery = await selectAction(unlabTab, { query: 'Option 1', values: ['Option 1'] });
      assert.match(byOptionQuery, /Selected \["Option 1"\] \(value="1"\)/);
      assert.equal(choiceOpt1.selected, true);

      // Disambiguate by distinct raw option value ("2")
      const byRawOptValue = await selectAction(unlabTab, { role: 'combobox', values: ['2'] });
      assert.match(byRawOptValue, /Selected \["Option 2"\] \(value="2"\)/);
      assert.equal(choiceOpt2.selected, true);

      // waitForAction accepts `url` alias directly (used by browser_batch and browser_repl)
      const waitAliasRes = await waitForAction(unlabTab, { url: '/dropdown', timeout: 1000 });
      assert.match(waitAliasRes, /Condition met/);
    }

    // -------------------------------------------------------------------------
    // 5. Regression tests for Browser Fixes & Capabilities (Items 1-4, 6-7)
    // -------------------------------------------------------------------------
    {
      const box = (left, top, width, height) => ({ left, top, right: left + width, bottom: top + height, width, height });
      // Item 1: hoverAction invalidates Shadow Engine cache so pure CSS :hover reveals show up
      const hoverDom = createSyntheticDom();
      const hoverFig = hoverDom.makeNode('div', { id: 'fig-1', rect: box(40, 40, 120, 80) });
      const hoverImg = hoverDom.makeNode('button', { rect: box(40, 40, 120, 80) });
      hoverImg.appendChild(hoverDom.makeText('User Avatar'));
      const hoverCaption = hoverDom.makeNode('div', {
        id: 'caption-1',
        style: { display: 'none', visibility: 'visible', opacity: '1' },
        rect: box(40, 125, 120, 24),
      });
      hoverCaption.appendChild(hoverDom.makeText('name: user1'));
      hoverFig.appendChild(hoverImg);
      hoverFig.appendChild(hoverCaption);
      hoverDom.body.appendChild(hoverFig);

      const hoverWin = hoverDom.makeWindow();
      const hoverIsolated = vm.createContext({
        window: hoverWin,
        document: hoverDom.doc,
        location: { href: 'https://example.test/hovers' },
        MutationObserver: hoverDom.FakeMutationObserver,
        Event: class FakeEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
        InputEvent: class FakeInputEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
        HTMLInputElement: { prototype: {} },
        HTMLTextAreaElement: { prototype: {} },
        Element: { prototype: {} },
        Node: { prototype: {} },
        HTMLElement: { prototype: {} },
        NodeFilter: { SHOW_ELEMENT: 1 },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        requestAnimationFrame: (cb) => setTimeout(cb, 1),
        cancelAnimationFrame: (id) => clearTimeout(id),
      });
      const hoverTab = {
        id: 't201',
        backend: 'builtin',
        url: 'https://example.test/hovers',
        title: 'Hovers',
        navEpoch: 1,
        refs: createRefState(),
        secretTaintedNodes: new Map(),
        inFlightNetwork: createInFlightNetworkTracker(),
        getUrl: () => 'https://example.test/hovers',
        getTitle: () => 'Hovers',
        isLoading: () => false,
        cdp: {
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
            if (method === 'Page.createIsolatedWorld') return { executionContextId: 201 };
            if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') {
              // Simulate pure CSS :hover display flip WITHOUT firing MutationObserver!
              hoverCaption._style.display = 'block';
              return {};
            }
            if (method === 'Runtime.evaluate') {
              const res = vm.runInContext(params.expression, hoverIsolated);
              const resolved = res && typeof res.then === 'function' ? await res : res;
              return { result: { value: resolved } };
            }
            return {};
          },
        },
      };
      const beforeHoverSnap = await snapshotTab(hoverTab, { preserveRefs: true });
      assert.doesNotMatch(beforeHoverSnap.text, /name: user1/, 'hover caption hidden before hover');
      const hoverOut = await hoverAction(hoverTab, { query: 'User Avatar' });
      assert.match(hoverOut, /Hovered over/);
      assert.equal(hoverTab.shadowDirty, true, 'hoverAction marks shadowDirty=true');
      const afterHoverSnap = await snapshotTab(hoverTab, { preserveRefs: true });
      assert.match(afterHoverSnap.text, /name: user1/, 'immediate snapshot after hover reveals pure CSS :hover content');

      // Item 2: Exclude invisible / zero-size elements from semantic targeting
      const visDom = createSyntheticDom();
      const hiddenZeroCombo = visDom.makeNode('input', {
        type: 'text',
        attrs: { role: 'combobox', 'aria-label': 'Hidden Ghost' },
        rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
      });
      const srOnlyBtn = visDom.makeNode('button', {
        rect: { left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 },
        style: { display: 'block', visibility: 'visible', opacity: '1', overflow: 'hidden', clip: 'rect(0px, 0px, 0px, 0px)' },
      });
      srOnlyBtn.appendChild(visDom.makeText('Submit'));
      const realBtn = visDom.makeNode('button', { rect: box(20, 120, 100, 36) });
      realBtn.appendChild(visDom.makeText('Submit'));
      const realOptA = { value: 'a', label: 'Alpha', textContent: 'Alpha', selected: true };
      const realOptB = { value: 'b', label: 'Beta', textContent: 'Beta', selected: false };
      const realSelect = visDom.makeNode('select', {
        attrs: { 'aria-label': 'Visible Picker' },
        options: [realOptA, realOptB],
        rect: box(20, 60, 180, 32),
      });
      const hiddenFileInput = visDom.makeNode('input', {
        type: 'file',
        attrs: { 'aria-label': 'Upload Avatar' },
        rect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
      });
      visDom.body.appendChild(hiddenZeroCombo);
      visDom.body.appendChild(srOnlyBtn);
      visDom.body.appendChild(realSelect);
      visDom.body.appendChild(realBtn);
      visDom.body.appendChild(hiddenFileInput);

      const visWin = visDom.makeWindow();
      const visIsolated = vm.createContext({
        window: visWin,
        document: visDom.doc,
        location: { href: 'https://example.test/vis' },
        MutationObserver: visDom.FakeMutationObserver,
        Event: class FakeEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
        InputEvent: class FakeInputEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
        HTMLInputElement: { prototype: {} },
        HTMLTextAreaElement: { prototype: {} },
        Element: { prototype: {} },
        Node: { prototype: {} },
        HTMLElement: { prototype: {} },
        NodeFilter: { SHOW_ELEMENT: 1 },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        requestAnimationFrame: (cb) => setTimeout(cb, 1),
        cancelAnimationFrame: (id) => clearTimeout(id),
      });
      const visClicks = [];
      let uploadedFiles = null;
      const visTab = {
        id: 't202',
        backend: 'builtin',
        url: 'https://example.test/vis',
        title: 'Visibility',
        navEpoch: 1,
        fullAccess: true,
        refs: createRefState(),
        secretTaintedNodes: new Map(),
        inFlightNetwork: createInFlightNetworkTracker(),
        getUrl: () => 'https://example.test/vis',
        getTitle: () => 'Visibility',
        isLoading: () => false,
        cdp: {
          async send(method, params = {}) {
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
            if (method === 'Page.createIsolatedWorld') return { executionContextId: 202 };
            if (method === 'Runtime.evaluate') {
              const res = vm.runInContext(params.expression, visIsolated);
              const resolved = res && typeof res.then === 'function' ? await res : res;
              if (params.returnByValue === false) {
                return { result: { objectId: 'obj-file-input', type: 'object' } };
              }
              return { result: { value: resolved } };
            }
            if (method === 'DOM.describeNode') return { node: { backendNodeId: 777 } };
            if (method === 'DOM.setFileInputFiles') {
              uploadedFiles = params.files;
              return {};
            }
            if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
              visClicks.push({ x: params.x, y: params.y });
              return {};
            }
            return {};
          },
        },
      };
      const visSnap = await snapshotTab(visTab, { preserveRefs: true });
      const ghostRef = visSnap.text.match(/combobox "Hidden Ghost" \[ref=(e\d+)\]/)?.[1];
      const realComboRef = visSnap.text.match(/combobox "Visible Picker" \[ref=(e\d+)\]/)?.[1];
      assert.ok(ghostRef && realComboRef);
      assert.equal(visTab.refs.meta.get(ghostRef)?.visibleBox, false, 'zero-size combobox marked visibleBox=false');
      assert.equal(visTab.refs.meta.get(realComboRef)?.visibleBox, true, 'visible combobox marked visibleBox=true');

      // Semantic select { role: 'combobox' } skips zero-box combobox at top of page and selects visible one!
      const selVisRes = await selectAction(visTab, { role: 'combobox', values: ['Beta'] });
      assert.match(selVisRes, /Visible Picker/);
      assert.equal(realOptB.selected, true, 'visible select updated instead of failing on 0x0 combobox');

      // Semantic click { query: 'Submit' } skips 1x1 sr-only button and clicks visible Submit button at (70, 138)
      await clickAction(visTab, { query: 'Submit' });
      assert.deepEqual(visClicks[visClicks.length - 1], { x: 70, y: 138 }, 'clicked visible Submit button, not 1x1 sr-only button');

      // uploadAction still targets visually-hidden 0x0 <input type="file">
      const tmpUploadFile = path.join(testRoot, 'avatar.txt');
      await fs.writeFile(tmpUploadFile, 'hi');
      const uploadRes = await uploadAction(visTab, { query: 'Upload Avatar', files: [tmpUploadFile] });
      assert.match(uploadRes, /Uploaded 1 file/);
      assert.equal(uploadedFiles?.length, 1, 'file upload still allows visually-hidden 0x0 file inputs');

      // Item 3: Custom ARIA dropdown verification + react-select editable combobox fallback + error on stuck value
      const makeReactSelectMockTab = ({ clickSucceeds, enterSucceeds }) => {
        let currentValue = 'Ocean';
        let menuOpen = false;
        let typedSearch = '';
        let keyPresses = [];
        const tab = {
          id: 't203',
          backend: 'builtin',
          url: 'https://react-select.example/',
          title: 'React Select',
          navEpoch: 1,
          refs: createRefState(),
          secretTaintedNodes: new Map(),
          getUrl: () => 'https://react-select.example/',
          getTitle: () => 'React Select',
          isLoading: () => false,
          cdp: {
            async send(method, params = {}) {
              if (method === 'DOM.resolveNode') return { object: { objectId: 'rs-input' } };
              if (method === 'DOM.scrollIntoViewIfNeeded') return {};
              if (method === 'DOM.getContentQuads') return { quads: [[100, 100, 200, 100, 200, 130, 100, 130]] };
              if (method === 'Runtime.callFunctionOn') {
                const fn = String(params.functionDeclaration || '');
                if (fn.includes('isCustomDropdown')) {
                  return {
                    result: {
                      value: {
                        ok: false,
                        isCustomDropdown: true,
                        tag: 'input',
                        role: 'combobox',
                        expanded: menuOpen,
                        controlIds: menuOpen ? ['rs-listbox'] : [],
                        isEditableTrigger: true,
                        multiselectable: false,
                      },
                    },
                  };
                }
                if (fn.includes('extractNonMenuText')) {
                  return {
                    result: {
                      value: {
                        connected: true,
                        expanded: menuOpen,
                        controlIds: menuOpen ? ['rs-listbox'] : [],
                        inputValue: typedSearch,
                        text: '',
                        containerText: currentValue,
                        ariaLabel: 'Color',
                        selectedOptions: menuOpen ? [currentValue] : [],
                        hiddenInputValues: [],
                        visibleOptionCount: menuOpen ? 3 : 0,
                        isEditableTrigger: true,
                        hasEditableInput: true,
                      },
                    },
                  };
                }
                if (fn.includes('aria-controls')) {
                  return { result: { value: menuOpen ? ['rs-listbox'] : [] } };
                }
                if (fn.includes('RESOLVE_CLICK_POINT') || fn.includes('checkOcclusion')) {
                  return { result: { value: { ok: true, x: 150, y: 115 } } };
                }
                if (fn.includes('isContentEditable')) {
                  return { result: { value: { ok: true, isPassword: false } } };
                }
                return { result: { value: {} } };
              }
              if (method === 'Input.dispatchMouseEvent') {
                if (params.type === 'mousePressed' && params.y === 115) {
                  menuOpen = true;
                } else if (params.type === 'mousePressed' && params.y === 220) {
                  // Clicking "Purple" option at y=220
                  menuOpen = false;
                  if (clickSucceeds) currentValue = 'Purple';
                }
                return {};
              }
              if (method === 'Input.insertText') {
                typedSearch = String(params.text || '');
                menuOpen = true;
                return {};
              }
              if (method === 'Input.dispatchKeyEvent') {
                if (params.type === 'keyDown' || params.type === 'rawKeyDown') {
                  keyPresses.push(params.key);
                  if (params.key === 'Enter' && enterSucceeds && typedSearch.toLowerCase().includes('purple')) {
                    currentValue = 'Purple';
                    typedSearch = '';
                    menuOpen = false;
                  }
                }
                return {};
              }
              if (method === 'Runtime.evaluate') {
                const expr = String(params.expression || '');
                if (expr.includes('PRIMARY_OPTION_SELECTOR')) {
                  if (!menuOpen) {
                    return { result: { value: { matched: null, available: [], optionCount: 0, searchableInput: true, multiselectable: false } } };
                  }
                  return {
                    result: {
                      value: {
                        matched: { x: 150, y: 220, label: 'Purple', selected: currentValue === 'Purple' },
                        available: ['Ocean', 'Blue', 'Purple'],
                        optionCount: 3,
                        searchableInput: true,
                        multiselectable: false,
                      },
                    },
                  };
                }
                if (expr.includes('hadValue')) {
                  return { result: { value: { ok: true, hadValue: typedSearch.length > 0 } } };
                }
                return { result: { value: 'none' } };
              }
              return {};
            },
          },
          getCurrentValue: () => currentValue,
          getKeyPresses: () => keyPresses,
        };
        const alloc = beginRefGeneration(tab.refs);
        const ref = alloc(501, { role: 'combobox', name: 'Color', visibleBox: true });
        return { tab, ref };
      };

      // 3a: Direct option click succeeds and updates value Ocean -> Purple
      {
        const { tab, ref } = makeReactSelectMockTab({ clickSucceeds: true, enterSucceeds: false });
        const out = await selectAction(tab, { ref, values: ['Purple'] });
        assert.match(out, /Selected \["Purple"\]/);
        assert.equal(tab.getCurrentValue(), 'Purple');
      }
      // 3b: Click closes menu without changing value (stays Ocean), automatic type + Enter fallback succeeds!
      {
        const { tab, ref } = makeReactSelectMockTab({ clickSucceeds: false, enterSucceeds: true });
        const out = await selectAction(tab, { ref, values: ['Purple'] });
        assert.match(out, /Selected \["Purple"\]/);
        assert.equal(tab.getCurrentValue(), 'Purple', 'editable combobox fallback typed Purple + Enter');
        assert.ok(tab.getKeyPresses().includes('Enter'), 'fallback pressed Enter');
      }
      // 3c: Both click and type+Enter fail to change value (remains Ocean) -> throws clear error!
      {
        const { tab, ref } = makeReactSelectMockTab({ clickSucceeds: false, enterSucceeds: false });
        await assert.rejects(
          () => selectAction(tab, { ref, values: ['Purple'] }),
          /Failed to select "Purple".*did not change.*still "Ocean"/i,
          'never silently reports success when dropdown value remained Ocean'
        );
      }

      // Item 4: dragAction dispatches real mouseMoved -> mousePressed -> interpolated mouseMoved(buttons:1) -> mouseReleased
      {
        const dragEvents = [];
        const dragTab = {
          id: 't204',
          backend: 'builtin',
          url: 'https://example.test/drag',
          title: 'Drag',
          navEpoch: 1,
          refs: createRefState(),
          shadowDirty: false,
          getUrl: () => 'https://example.test/drag',
          getTitle: () => 'Drag',
          isLoading: () => false,
          cdp: {
            async send(method, params = {}) {
              if (method === 'Input.dispatchMouseEvent') {
                dragEvents.push(params);
                return {};
              }
              if (method === 'Runtime.evaluate') return { result: { value: 'none' } };
              return {};
            },
          },
        };
        const dragMsg = await dragAction(dragTab, { from_x: 100, from_y: 200, to_x: 300, to_y: 240, steps: 4 });
        assert.match(dragMsg, /Dragged \(100, 200\) to \(300, 240\) in tab t204/);
        assert.equal(dragTab.shadowDirty, true, 'dragAction marks shadowDirty=true');
        assert.equal(dragEvents[0].type, 'mouseMoved');
        assert.deepEqual({ x: dragEvents[0].x, y: dragEvents[0].y }, { x: 100, y: 200 });
        assert.equal(dragEvents[1].type, 'mousePressed');
        assert.equal(dragEvents[1].button, 'left');
        assert.equal(dragEvents[1].buttons, 1);
        const moveSteps = dragEvents.slice(2, -1);
        assert.equal(moveSteps.length, 4, 'dispatches exact requested interpolated steps');
        assert.ok(moveSteps.every((e) => e.type === 'mouseMoved' && e.buttons === 1), 'every drag move keeps buttons=1');
        assert.deepEqual({ x: moveSteps[3].x, y: moveSteps[3].y }, { x: 300, y: 240 });
        const release = dragEvents[dragEvents.length - 1];
        assert.equal(release.type, 'mouseReleased');
        assert.equal(release.buttons, 0);
        assert.deepEqual({ x: release.x, y: release.y }, { x: 300, y: 240 });
      }

      // Item 6: Screenshot pixel dimensions stay 1:1 with CSS viewport when vw <= 1280
      {
        const clipRetina1200 = computeShadowScreenshotClip({ width: 1200, height: 797, dpr: 2, scrollX: 0, scrollY: 50 });
        assert.deepEqual(
          clipRetina1200,
          { x: 0, y: 50, width: 1200, height: 797, scale: 0.5 },
          '2x Retina 1200x797 viewport scales by 0.5 to exact 1200x797 CSS pixels (not 1280x850)'
        );
        const clipWide1440 = computeShadowScreenshotClip({ width: 1440, height: 900, dpr: 2, scrollX: 0, scrollY: 0 });
        assert.ok(clipWide1440 && Math.abs(clipWide1440.scale - 1280 / 2880) < 1e-6, '1440px wide viewport still caps at 1280px');
        assert.equal(
          computeShadowScreenshotClip({ width: 1200, height: 797, dpr: 1, scrollX: 0, scrollY: 0 }),
          null,
          '1x 1200x797 viewport needs no downscale clip'
        );

        const cdpClipTab = {
          cdp: {
            async send(method) {
              if (method === 'Page.getLayoutMetrics') {
                return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1200, clientHeight: 797 } };
              }
              if (method === 'Runtime.evaluate') return { result: { value: 2 } };
              return {};
            },
          },
        };
        const cdpClip = await computeCdpScreenshotClip(cdpClipTab);
        assert.deepEqual(cdpClip, { x: 0, y: 0, width: 1200, height: 797, scale: 0.5 }, 'computeCdpScreenshotClip produces 1:1 CSS pixels');

        // Built-in capturePage resizes 2400x1594 backing capture on 1200x797 viewport down to 1200 (not 1280)
        let resizedTo = null;
        const builtinRetinaTab = {
          id: 't205',
          backend: 'builtin',
          viewport: { width: 1200, height: 797 },
          refs: createRefState(),
          secretTaintedNodes: new Map(),
          view: {
            webContents: {
              capturePage: async () => ({
                isEmpty: () => false,
                getSize: () => ({ width: 2400, height: 1594 }),
                resize: ({ width }) => {
                  resizedTo = width;
                  return {
                    getSize: () => ({ width, height: 797 }),
                    toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
                  };
                },
                toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
              }),
            },
          },
          cdp: { send: async () => ({}) },
        };
        const retinaShot = await captureScreenshot(builtinRetinaTab);
        assert.equal(resizedTo, 1200, 'built-in capturePage resizes 2x Retina 1200x797 viewport to 1200px (1:1 CSS)');
        assert.equal(retinaShot.viewportWidth, 1200);
        assert.equal(retinaShot.viewportHeight, 797);
      }

      // Item 7a: Region zoom / cropped screenshot validation, clamping, crop, CDP clip & secret refusal
      {
        assert.deepEqual(
          normalizeScreenshotRegion({ x: -20, y: 50, width: 500, height: 900 }, { width: 1200, height: 800 }),
          { x: 0, y: 50, width: 480, height: 750 },
          'region safely clamped to viewport bounds'
        );
        assert.throws(
          () => normalizeScreenshotRegion({ x: 0, y: 0, width: 0, height: 100 }, { width: 1200, height: 800 }),
          /Screenshot `region` needs finite numeric/
        );
        assert.throws(
          () => normalizeScreenshotRegion({ x: 1300, y: 0, width: 100, height: 100 }, { width: 1200, height: 800 }),
          /lies outside the current viewport/
        );
        const regionClip = computeRegionScreenshotClip(
          { x: 100, y: 50, width: 400, height: 300 },
          { width: 1200, height: 800, dpr: 2, scrollX: 0, scrollY: 120 }
        );
        assert.deepEqual(
          regionClip,
          { x: 100, y: 170, width: 400, height: 300, scale: 1 },
          'region clip adds scrollY and keeps native 2x DPR crispness (800px <= 1280px)'
        );

        let croppedRect = null;
        const cropBuiltinTab = {
          id: 't206',
          backend: 'builtin',
          viewport: { width: 1200, height: 800 },
          refs: createRefState(),
          secretTaintedNodes: new Map(),
          view: {
            webContents: {
              capturePage: async () => ({
                isEmpty: () => false,
                getSize: () => ({ width: 2400, height: 1600 }),
                crop: (rect) => {
                  croppedRect = rect;
                  return {
                    getSize: () => ({ width: rect.width, height: rect.height }),
                    resize: ({ width }) => ({
                      getSize: () => ({ width, height: rect.height }),
                      toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
                    }),
                    toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
                  };
                },
                toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
              }),
            },
          },
          cdp: { send: async () => ({}) },
        };
        const croppedShot = await captureScreenshot(cropBuiltinTab, { region: { x: 100, y: 50, width: 300, height: 200 } });
        assert.deepEqual(croppedRect, { x: 200, y: 100, width: 600, height: 400 }, 'NativeImage.crop scales CSS region to backing bitmap coordinates');
        assert.deepEqual(croppedShot.region, { x: 100, y: 50, width: 300, height: 200 });

        // Secret-tainted page STILL refuses region screenshots!
        cropBuiltinTab.secretTaintedByEval = true;
        await assert.rejects(
          () => captureScreenshot(cropBuiltinTab, { region: { x: 0, y: 0, width: 100, height: 100 } }),
          /Screenshot refused: a secret/i
        );
      }

      // Item 7b: Skip-nav noise stripping in mode: "text" query-filtered snapshots
      {
        const skipNavBody = [
          'Skip to content',
          'Skip to main content',
          'Skip navigation',
          'Jump to content',
          '# Main Content Guide',
          'This page documents the main content pipeline for modern web applications.',
        ].join('\n\n');
        const queriedContent = formatReadableTextSnapshot({
          tabId: 'c207',
          url: 'https://docs.example/guide',
          title: 'Guide',
          bodyText: skipNavBody,
          query: 'content',
        });
        assert.match(queriedContent.text, /# Main Content Guide/);
        assert.match(queriedContent.text, /main content pipeline/);
        assert.doesNotMatch(queriedContent.text, /Skip to content/i, 'Skip to content stripped when querying "content"');
        assert.doesNotMatch(queriedContent.text, /Skip to main content/i, 'Skip to main content stripped');
        assert.doesNotMatch(queriedContent.text, /Jump to content/i, 'Jump to content stripped');

        const queriedSkip = formatReadableTextSnapshot({
          tabId: 'c207',
          url: 'https://docs.example/guide',
          title: 'Guide',
          bodyText: skipNavBody,
          query: 'skip',
        });
        assert.match(queriedSkip.text, /Skip to content/, 'Skip-nav preserved when query explicitly asks for "skip"');

        const queriedJump = formatReadableTextSnapshot({
          tabId: 'c207',
          url: 'https://docs.example/guide',
          title: 'Guide',
          bodyText: skipNavBody,
          query: 'jump',
        });
        assert.match(queriedJump.text, /Jump to content/, 'Jump-to link preserved when query explicitly asks for "jump"');

        // Unfiltered mode: "text" ALSO strips skip-nav boilerplate consistently across sites
        const unfilteredText = formatReadableTextSnapshot({
          tabId: 'c207',
          url: 'https://the-internet.herokuapp.com/dynamic_loading/2',
          title: 'The Internet',
          bodyText: 'Skip to content\n\n#### Hello World!',
        });
        assert.match(unfilteredText.text, /Hello World!/);
        assert.doesNotMatch(unfilteredText.text, /Skip to content/i, 'unfiltered text mode strips Skip to content');
      }

      // Live-bench regression: react-select aria-live="polite" highlight announcement while menu stays expanded
      // must NOT trigger a false-positive selection; editable combobox must fall back to type + Enter and commit!
      {
        let menuOpen = true;
        let selectedValue = 'Ocean';
        let ariaLiveText = '';
        let typedFilter = '';
        let pressedEnter = false;

        const rsTab = {
          id: 'c208',
          backend: 'chrome',
          refs: createRefState(),
          cdp: {
            send: async (method, params) => {
              if (method === 'DOM.resolveNode') return { object: { objectId: 'rs-combo-obj' } };
              if (method === 'Runtime.releaseObject') return {};
              if (method === 'Runtime.callFunctionOn') {
                const fn = String(params?.functionDeclaration || '');
                if (fn.includes('isCustomDropdown')) {
                  return {
                    result: {
                      value: {
                        ok: false,
                        tag: 'input',
                        role: 'combobox',
                        isCustomDropdown: true,
                        isEditableTrigger: true,
                        expanded: menuOpen,
                        controlIds: ['react-select-3-listbox'],
                      },
                    },
                  };
                }
                if (fn.includes('hiddenInputValues')) {
                  // Simulate READ_CUSTOM_DROPDOWN_STATE AFTER fix: aria-live excluded from containerText,
                  // AND even if containerText somehow contained something, menuOpen + Ocean must reject!
                  return {
                    result: {
                      value: {
                        text: '',
                        containerText: selectedValue,
                        ariaLabel: '',
                        inputValue: typedFilter,
                        expanded: menuOpen,
                        isEditableTrigger: true,
                        hasEditableInput: true,
                        controlIds: ['react-select-3-listbox'],
                        hiddenInputValues: [],
                        selectedOptions: ariaLiveText ? ['Purple'] : [],
                        visibleOptionCount: menuOpen ? 10 : 0,
                      },
                    },
                  };
                }
                if (fn.includes('aria-controls') && fn.includes('aria-owns')) {
                  return { result: { value: ['react-select-3-listbox'] } };
                }
                if (fn.includes('isContentEditable') || fn.includes('select')) {
                  return { result: { value: { ok: true, hadValue: Boolean(typedFilter) } } };
                }
                return { result: { value: { ok: true } } };
              }
              if (method === 'Runtime.evaluate') {
                const expr = String(params?.expression || '');
                if (expr.includes('preferOptionsOnly')) {
                  return {
                    result: {
                      value: {
                        matched: { x: 200, y: 310, label: 'Purple', selected: false },
                        available: ['Ocean', 'Blue', 'Purple'],
                        optionCount: 3,
                        searchableInput: true,
                        multiselectable: false,
                      },
                    },
                  };
                }
                return { result: { value: { ok: true, hadValue: false } } };
              }
              if (method === 'Input.dispatchMouseEvent') {
                if (params?.type === 'mouseReleased') {
                  // Simulate flaky click that only highlights/focuses Purple (aria-live fires, menu stays open, value stays Ocean!)
                  ariaLiveText = 'option Purple focused, 3 of 10';
                  menuOpen = true;
                  selectedValue = 'Ocean';
                }
                return {};
              }
              if (method === 'Input.insertText') {
                typedFilter = String(params?.text || '');
                return {};
              }
              if (method === 'Input.dispatchKeyEvent') {
                if (params?.key === 'Enter' && params?.type === 'keyDown') {
                  pressedEnter = true;
                  if (typedFilter.toLowerCase() === 'purple') {
                    selectedValue = 'Purple';
                    menuOpen = false;
                  }
                }
                return {};
              }
              return {};
            },
          },
        };
        const alloc = beginRefGeneration(rsTab.refs);
        const rsRef = alloc(88, { role: 'combobox', name: '', visibleBox: true });

        const res = await selectAction(rsTab, { ref: rsRef, values: ['Purple'] });
        assert.match(res, /Selected \["Purple"\]/);
        assert.equal(pressedEnter, true, 'fell back to type + Enter when menu stayed expanded with competing Ocean value');
        assert.equal(selectedValue, 'Purple', 'actual react-select value committed to Purple');
        assert.equal(menuOpen, false, 'menu closed after Enter commit');
      }

      // Rough-edge polish regressions:
      // 1. Compact max_chars (< 2000, down to 400) and max_lines bounding in mode: "text"
      {
        const manyLines = Array.from({ length: 20 }, (_, i) => `${i + 1}. Story headline number ${i + 1} with extra details and points`).join('\n');
        const lineCapped = formatReadableTextSnapshot({
          tabId: 'c209',
          url: 'https://news.ycombinator.com/',
          title: 'Hacker News',
          bodyText: manyLines,
          maxLines: 5,
        });
        assert.match(lineCapped.text, /1\. Story headline number 1/);
        assert.match(lineCapped.text, /5\. Story headline number 5/);
        assert.doesNotMatch(lineCapped.text, /6\. Story headline number 6/);
        assert.match(lineCapped.text, /15 more lines/);
        const resumed = formatReadableTextSnapshot({
          tabId: 'c209', url: 'https://news.ycombinator.com/', title: 'Hacker News',
          bodyText: manyLines, maxLines: 5, cursor: lineCapped.nextCursor,
        });
        assert.match(resumed.text, /6\. Story headline number 6/);
        assert.doesNotMatch(resumed.text, /5\. Story headline number 5/);
        assert.throws(() => formatReadableTextSnapshot({
          tabId: 'c209', url: 'https://news.ycombinator.com/', title: 'Hacker News',
          bodyText: 'changed', maxLines: 5, cursor: resumed.nextCursor,
        }), /cursor expired/);
        let cursor;
        const chunks = [];
        const bodyText = '🧭'.repeat(1100);
        do {
          const result = formatReadableTextSnapshot({ tabId: 'c209', bodyText, maxChars: 400, cursor });
          assert.ok(result.lines[0].length && result.lines[0].length % 2 === 0);
          chunks.push(result.lines[0]);
          assert.ok(chunks.length < 20, 'cursor must make progress on an over-budget line');
          cursor = result.nextCursor;
        } while (cursor);
        assert.equal(chunks.join(''), bodyText);

        const charCapped = formatReadableTextSnapshot({
          tabId: 'c209',
          url: 'https://news.ycombinator.com/',
          title: 'Hacker News',
          bodyText: manyLines,
          maxChars: 600,
        });
        assert.match(charCapped.text, /truncated at 600 chars/, 'honors explicit compact max_chars below 2000');
      }

      // 2. Concurrent Chrome hover resilience: 2-step pointer entry + lastHoverPoint re-assertion in snapshotTab
      {
        const hoverEvents = [];
        let awakeCalls = 0;
        const concurrentHoverTab = {
          id: 'c210',
          backend: 'chrome',
          url: 'https://hover.example/page',
          title: 'Hover Test',
          refs: createRefState(),
          ensureAwake: async () => {
            awakeCalls += 1;
          },
          cdp: {
            send: async (method, params) => {
              if (method === 'Input.dispatchMouseEvent') {
                hoverEvents.push({ type: params.type, x: params.x, y: params.y });
                return {};
              }
              if (method === 'Runtime.evaluate') return { result: { value: true } };
              if (method === 'Accessibility.getFullAXTree') {
                return {
                  nodes: [
                    { nodeId: '1', backendDOMNodeId: 1, role: { value: 'RootWebArea' }, name: { value: 'Hover Test' }, childIds: ['2'] },
                    { nodeId: '2', backendDOMNodeId: 2, role: { value: 'heading' }, name: { value: 'name: user2' }, childIds: [] },
                  ],
                };
              }
              return {};
            },
          },
        };
        await hoverAction(concurrentHoverTab, { x: 200, y: 150 });
        assert.ok(hoverEvents.length >= 2, 'hover dispatches approach + target mouseMoved events');
        assert.deepEqual(hoverEvents.at(-1), { type: 'mouseMoved', x: 200, y: 150 });
        assert.ok(concurrentHoverTab.lastHoverPoint, 'hover records lastHoverPoint');

        const eventsBeforeSnap = hoverEvents.length;
        const awakeBeforeSnap = awakeCalls;
        const snapAfterHover = await snapshotTab(concurrentHoverTab, { preserveRefs: true });
        assert.ok(awakeCalls > awakeBeforeSnap, 'snapshotTab re-asserts ensureAwake for fresh Chrome hover');
        assert.ok(hoverEvents.length > eventsBeforeSnap, 'snapshotTab re-dispatches mouseMoved for fresh Chrome hover');
        assert.equal(concurrentHoverTab.lastHoverPoint, null, 'lastHoverPoint cleared after re-assertion');
        assert.match(snapAfterHover.text, /name: user2/);
      }

      // 3. POST 201 / text body capture eligibility + diagnostic reasons + background.js redirect/Take Over guards
      {
        assert.deepEqual(
          classifyBodyCaptureEligibility({ mimeType: '', contentType: 'application/json; charset=utf-8', url: 'https://api.test/items', type: 'Fetch', status: 201 }),
          { capturable: true, kind: 'json', reason: null }
        );
        assert.deepEqual(
          classifyBodyCaptureEligibility({ mimeType: 'text/csv', url: 'https://api.test/export', type: 'Fetch', status: 200 }),
          { capturable: true, kind: 'text', reason: null }
        );
        assert.deepEqual(
          classifyBodyCaptureEligibility({ mimeType: 'application/json', url: 'https://api.test/items/1', type: 'Fetch', status: 204 }),
          { capturable: false, kind: null, reason: 'no_content' }
        );
        assert.deepEqual(
          classifyBodyCaptureEligibility({ mimeType: 'text/event-stream', url: 'https://api.test/stream', type: 'Fetch', status: 200 }),
          { capturable: false, kind: null, reason: 'streaming' }
        );
        const fakeCsvTok = 'ghp_' + '1234567890abcdef'.repeat(2) + '1234';
        const textRes = parseAndScrubTextResponseBody(`id,secret\n1,${fakeCsvTok}`);
        assert.equal(textRes.ok, true);
        assert.ok(!textRes.text.includes(fakeCsvTok));
        assert.match(formatBodyUnavailableNote({ status: 204, bodyUnavailableReason: 'no_content' }), /HTTP 204 has no response body/);
        assert.match(formatBodyUnavailableNote({ status: 201, bodyUnavailableReason: 'body_too_large', bodyUnavailableDetail: '400 KiB' }), /exceeded 256 KiB capture cap \(400 KiB\)/);
        assert.match(formatBodyUnavailableNote({ status: 201, bodyUnavailableReason: 'page_navigated' }), /page navigated/);
      }

      // 4. Stale snapshot ref history hints & unambiguous recovery
      {
        const refs = createRefState();
        const alloc1 = beginRefGeneration(refs);
        const oldRef = alloc1(101, { role: 'button', name: 'Save Draft' });
        const alloc2 = beginRefGeneration(refs);
        alloc2(202, { role: 'button', name: 'Cancel' });
        const stale = resolveRef(refs, oldRef);
        assert.equal(stale.ok, false);
        assert.equal(stale.staleKind, 'older_snapshot');
        assert.equal(stale.lastKnownMeta?.role, 'button');
        assert.equal(stale.lastKnownMeta?.name, 'Save Draft');
        assert.match(stale.reason, /\(was button "Save Draft"\)/);
        assert.match(stale.reason, /\{ role: "button", name: "Save Draft" \}/);
        assert.match(stale.reason, /waitFor\(\{ textGone:/);
      }

      // 5. Sandboxed clipboard capture in-page interceptor (writeText unfocused fallback, write ClipboardItem,
      //    execCommand copy, copy event setData, zero enumerable window globals, secret redaction)
      {
        const bindingEvents = [];
        const listeners = {};
        const fakeTextarea = { tagName: 'TEXTAREA', value: 'col1,col2\n1,2', selectionStart: 0, selectionEnd: 13 };
        const fakeWin = {
          getSelection: () => ({ toString: () => 'selected text' }),
          [CLIPBOARD_BINDING_NAME]: (payload) => bindingEvents.push(payload),
        };
        const fakeDoc = {
          activeElement: fakeTextarea,
          addEventListener: (evt, fn) => {
            (listeners[evt] ||= []).push(fn);
          },
          execCommand: (cmd) => {
            if (cmd === 'copy') {
              // Simulate unfocused background tab where native execCommand('copy') returns false
              return false;
            }
            return false;
          },
        };
        const fakeNav = {
          clipboard: {
            writeText: () => Promise.reject(new Error('NotAllowedError: Document is not focused')),
            write: () => Promise.reject(new Error('NotAllowedError: Document is not focused')),
          },
        };
        const clipCtx = vm.createContext({
          globalThis: fakeWin,
          window: fakeWin,
          document: fakeDoc,
          navigator: fakeNav,
          Symbol,
          Object,
          Array,
          Promise,
          JSON,
          Date,
          String,
          Number,
          Boolean,
          RegExp,
        });
        const keysBefore = new Set(Object.keys(fakeWin));
        keysBefore.delete(CLIPBOARD_BINDING_NAME);
        const installed = vm.runInContext(CLIPBOARD_INSTALL_SOURCE, clipCtx);
        assert.equal(installed.ok, true);
        assert.equal(CLIPBOARD_BINDING_NAME in fakeWin, false, 'transient CDP binding deleted from globalThis');
        assert.deepEqual(Object.keys(fakeWin), [...keysBefore], 'zero enumerable globals leaked onto window');

        // 5a. writeText succeeds even when native navigator.clipboard.writeText rejects (unfocused tab)
        const fakeStripeTok = 'sk_live_' + 'clip_secret_1234567890';
        await fakeNav.clipboard.writeText(JSON.stringify({ rows: [1, 2, 3], token: fakeStripeTok }));
        assert.equal(bindingEvents.length, 1);
        const norm1 = normalizeCapturedClipboard(JSON.parse(bindingEvents[0]));
        assert.equal(norm1.captured, true);
        assert.equal(norm1.isJson, true);
        assert.deepEqual(norm1.json.rows, [1, 2, 3]);
        assert.equal(norm1.json.token, '[redacted]');
        assert.equal(norm1.source, 'clipboard.writeText');
        const formatted1 = formatClipboardResult(norm1, { tabId: 't1', path: 'rows', offset: 1, limit: 2 });
        assert.match(formatted1.text, /Captured clipboard \(clipboard\.writeText/);
        assert.deepEqual(formatted1.data.json, [2, 3]);

        // 5b. navigator.clipboard.write with ClipboardItem
        await fakeNav.clipboard.write([
          {
            types: ['text/plain'],
            getType: async () => ({ text: async () => 'a,b\n3,4' }),
          },
        ]);
        assert.equal(bindingEvents.length, 2);
        const norm2 = normalizeCapturedClipboard(JSON.parse(bindingEvents[1]));
        assert.equal(norm2.text, 'a,b\n3,4');
        assert.equal(norm2.source, 'clipboard.write');

        // 5c. execCommand('copy') fallback returns true & captures textarea selection even when unfocused
        const copiedOk = fakeDoc.execCommand('copy');
        assert.equal(copiedOk, true, 'execCommand copy reports true when sandbox captured text');
        assert.equal(bindingEvents.length, 3);
        const norm3 = normalizeCapturedClipboard(JSON.parse(bindingEvents[2]));
        assert.equal(norm3.text, 'col1,col2\n1,2');
        assert.equal(norm3.source, 'execCommand.copy');

        // 5d. copy event clipboardData.setData capture
        let customWritten = null;
        const fakeEvt = {
          clipboardData: {
            setData: (fmt, val) => {
              customWritten = { fmt, val };
            },
          },
        };
        for (const fn of listeners.copy || []) fn(fakeEvt);
        fakeEvt.clipboardData.setData('text/plain', '{"exported":true}');
        assert.equal(customWritten?.val, '{"exported":true}');
        assert.equal(bindingEvents.length, 4);
        const norm4 = normalizeCapturedClipboard(JSON.parse(bindingEvents[3]));
        assert.equal(norm4.isJson, true);
        assert.equal(norm4.json.exported, true);
        assert.equal(norm4.source, 'copy-event');
      }
    }
  }

  console.log('Browser Use Wave A unit tests passed.');
} finally {
  await fs.rm(testRoot, { recursive: true, force: true });
}
