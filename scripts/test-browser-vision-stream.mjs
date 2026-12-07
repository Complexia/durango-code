// Unit tests for Live Delta-Framed Compositor Frame Buffer (src/main/browser/compositor-stream.js)
// and Fast Spatial GUI Grounding (src/main/browser/spatial-grounding.js).
// Pure Node ESM, deterministic, offline, zero Electron dependency.
//
//   node --no-warnings scripts/test-browser-vision-stream.mjs
import assert from 'node:assert/strict';

import {
  COMPOSITOR_DEFAULT_EVERY_NTH_FRAME,
  COMPOSITOR_DEFAULT_IDLE_STOP_MS,
  COMPOSITOR_DEFAULT_MAX_AGE_MS,
  COMPOSITOR_DEFAULT_MAX_HEIGHT,
  COMPOSITOR_DEFAULT_MAX_WIDTH,
  COMPOSITOR_DEFAULT_QUALITY,
  COMPOSITOR_MAX_RING_FRAMES,
  createCompositorStreamState,
  ensureCompositorStreamState,
  getCompositorStreamStats,
  getLiveCompositorFrame,
  handleScreencastFrame,
  isTabSecretTaintedForStream,
  startCompositorStream,
  stopCompositorStream,
} from '../src/main/browser/compositor-stream.js';
import {
  SPATIAL_DEFAULT_TIMEOUT_MS,
  SPATIAL_MIN_CONFIDENCE,
  callSpatialGroundingVision,
  groundSpatialTarget,
  isVisualOrCanvasPage,
  parseSpatialGroundingResponse,
} from '../src/main/browser/spatial-grounding.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

const makeMockTab = ({ failCommands = new Set(), secretTaintedByEval = false, taintedNodes = [] } = {}) => {
  const calls = [];
  let attachCount = 0;
  return {
    id: 't1',
    secretTaintedByEval,
    secretTaintedNodes: new Map(taintedNodes.map((k) => [k, { tainted: true }])),
    calls,
    get attachCount() {
      return attachCount;
    },
    cdp: {
      async attach() {
        if (failCommands.has('attach')) throw new Error('attach failed');
        attachCount += 1;
      },
      async send(method, params = {}) {
        calls.push({ method, params });
        if (failCommands.has(method)) throw new Error(`${method} failed`);
        return {};
      },
    },
  };
};

// =============================================================================
// 1. Constants, state initialization, and secret-taint helper
// =============================================================================
{
  assert.equal(COMPOSITOR_DEFAULT_QUALITY, 68);
  assert.equal(COMPOSITOR_DEFAULT_MAX_WIDTH, 1280);
  assert.equal(COMPOSITOR_DEFAULT_MAX_HEIGHT, 900);
  assert.equal(COMPOSITOR_DEFAULT_EVERY_NTH_FRAME, 12);
  assert.equal(COMPOSITOR_DEFAULT_IDLE_STOP_MS, 20_000);
  assert.equal(COMPOSITOR_DEFAULT_MAX_AGE_MS, 1_500);
  assert.equal(COMPOSITOR_MAX_RING_FRAMES, 2);
  assert.equal(SPATIAL_MIN_CONFIDENCE, 0.35);
  assert.equal(SPATIAL_DEFAULT_TIMEOUT_MS, 8_000);

  const fresh = createCompositorStreamState();
  assert.deepEqual(fresh, {
    active: false,
    frames: [],
    frameSeq: 0,
    deltaSkippedCount: 0,
    lastFrameHash: null,
    idleTimer: null,
    idleStopMs: COMPOSITOR_DEFAULT_IDLE_STOP_MS,
    startedAt: 0,
    lastReadAt: 0,
  });

  const tab = makeMockTab();
  const s1 = ensureCompositorStreamState(tab);
  const s2 = ensureCompositorStreamState(tab);
  assert.equal(s1, s2);
  assert.equal(tab.compositorStream, s1);

  assert.equal(isTabSecretTaintedForStream(tab), false);
  assert.equal(isTabSecretTaintedForStream({ secretTaintedByEval: true }), true);
  assert.equal(
    isTabSecretTaintedForStream({ secretTaintedNodes: new Map([['n1', {}]]) }),
    true
  );
  assert.equal(isTabSecretTaintedForStream(null), false);
}

// =============================================================================
// 2. startCompositorStream / stopCompositorStream CDP commands & idle auto-stop
// =============================================================================
{
  const tab = makeMockTab();
  const started = await startCompositorStream(tab);
  assert.deepEqual(started, { ok: true, active: true });
  assert.equal(tab.attachCount, 1);
  assert.equal(tab.calls.length, 1);
  assert.deepEqual(tab.calls[0], {
    method: 'Page.startScreencast',
    params: {
      format: 'jpeg',
      quality: COMPOSITOR_DEFAULT_QUALITY,
      maxWidth: COMPOSITOR_DEFAULT_MAX_WIDTH,
      maxHeight: COMPOSITOR_DEFAULT_MAX_HEIGHT,
      everyNthFrame: COMPOSITOR_DEFAULT_EVERY_NTH_FRAME,
    },
  });
  assert.equal(tab.compositorStream.active, true);
  assert.ok(tab.compositorStream.startedAt > 0);
  assert.ok(tab.compositorStream.idleTimer !== null);

  const stopped = await stopCompositorStream(tab);
  assert.deepEqual(stopped, { ok: true, active: false });
  assert.equal(tab.compositorStream.active, false);
  assert.equal(tab.compositorStream.idleTimer, null);
  assert.equal(tab.compositorStream.frames.length, 0);
  assert.equal(tab.compositorStream.lastFrameHash, null);
  assert.equal(tab.calls[1].method, 'Page.stopScreencast');

  // Stopping a tab whose CDP is detached/closed swallows errors cleanly
  const brokenTab = makeMockTab({ failCommands: new Set(['Page.stopScreencast']) });
  ensureCompositorStreamState(brokenTab).active = true;
  const brokenStop = await stopCompositorStream(brokenTab);
  assert.deepEqual(brokenStop, { ok: true, active: false });
  assert.equal(brokenTab.compositorStream.active, false);
}

{
  // Idle auto-stop timer fires automatically without consumer reads
  const tab = makeMockTab();
  await startCompositorStream(tab, {
    quality: 75,
    maxWidth: 1024,
    maxHeight: 768,
    everyNthFrame: 6,
    idleStopMs: 35,
  });
  assert.deepEqual(tab.calls[0].params, {
    format: 'jpeg',
    quality: 75,
    maxWidth: 1024,
    maxHeight: 768,
    everyNthFrame: 6,
  });
  assert.equal(tab.compositorStream.active, true);
  await sleep(75);
  assert.equal(tab.compositorStream.active, false);
  assert.ok(tab.calls.some((c) => c.method === 'Page.stopScreencast'));
}

{
  // Consumer reads via getLiveCompositorFrame reset the idle timer so active sessions stay warm
  const tab = makeMockTab();
  await startCompositorStream(tab, { idleStopMs: 60 });
  handleScreencastFrame(tab, {
    sessionId: 101,
    data: b64('frame-keepalive'),
    metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 2 },
  });
  await sleep(35);
  const hit = getLiveCompositorFrame(tab);
  assert.ok(hit && hit.fromLiveBuffer === true);
  assert.ok(tab.compositorStream.lastReadAt > 0);
  await sleep(35);
  // 70ms since start, but only 35ms since last read -> still active!
  assert.equal(tab.compositorStream.active, true);
  await sleep(50);
  // Now >60ms since last read -> auto-stopped
  assert.equal(tab.compositorStream.active, false);
}

// =============================================================================
// 3. handleScreencastFrame: immediate ack, delta dedup, 2-frame ring cap
// =============================================================================
{
  const tab = makeMockTab();
  // Even while inactive, screencast frames are immediately acked so Chromium never stalls
  const inactiveRes = handleScreencastFrame(tab, { sessionId: 7, data: b64('ignored') });
  assert.equal(inactiveRes.accepted, false);
  assert.equal(inactiveRes.reason, 'inactive');
  assert.deepEqual(tab.calls[0], { method: 'Page.screencastFrameAck', params: { sessionId: 7 } });
  assert.equal(tab.compositorStream.frames.length, 0);

  await startCompositorStream(tab, { idleStopMs: 10_000 });
  tab.calls.length = 0;

  // Frame 1
  const data1 = b64('jpeg-frame-one');
  const r1 = handleScreencastFrame(tab, {
    sessionId: 11,
    data: data1,
    metadata: { deviceWidth: 1280, deviceHeight: 720, pageScaleFactor: 2 },
  });
  assert.equal(r1.accepted, true);
  assert.equal(r1.deduplicated, false);
  assert.equal(r1.frameSeq, 1);
  assert.deepEqual(tab.calls[0], { method: 'Page.screencastFrameAck', params: { sessionId: 11 } });
  assert.equal(tab.compositorStream.frames.length, 1);
  const ts1Before = tab.compositorStream.frames[0].ts;

  // Identical frame -> delta deduplicated (updates ts & increments deltaSkippedCount, no duplicate buffer)
  await sleep(10);
  const r1Dup = handleScreencastFrame(tab, {
    sessionId: 12,
    data: data1,
    metadata: { deviceWidth: 1280, deviceHeight: 720 },
  });
  assert.equal(r1Dup.accepted, true);
  assert.equal(r1Dup.deduplicated, true);
  assert.equal(r1Dup.frameSeq, 1);
  assert.equal(tab.calls[1].method, 'Page.screencastFrameAck');
  assert.equal(tab.calls[1].params.sessionId, 12);
  assert.equal(tab.compositorStream.frames.length, 1);
  assert.equal(tab.compositorStream.frameSeq, 1);
  assert.equal(tab.compositorStream.deltaSkippedCount, 1);
  assert.ok(tab.compositorStream.frames[0].ts >= ts1Before);

  // Frame 2 & Frame 3 -> 2-frame ring cap keeps only latest 2 frames (seq 2 and 3)
  const data2 = b64('jpeg-frame-two');
  const data3 = b64('jpeg-frame-three-longer');
  handleScreencastFrame(tab, {
    sessionId: 13,
    data: data2,
    metadata: { deviceWidth: 1000, deviceHeight: 600 },
  });
  handleScreencastFrame(tab, {
    sessionId: 14,
    data: data3,
    metadata: { deviceWidth: 1440, deviceHeight: 900, pageScaleFactor: 1.5 },
  });

  assert.equal(tab.compositorStream.frames.length, COMPOSITOR_MAX_RING_FRAMES);
  assert.equal(tab.compositorStream.frames[0].frameSeq, 2);
  assert.equal(tab.compositorStream.frames[0].data, data2);
  assert.equal(tab.compositorStream.frames[1].frameSeq, 3);
  assert.equal(tab.compositorStream.frames[1].data, data3);
  assert.equal(tab.compositorStream.frames[1].byteLength, Buffer.byteLength(data3, 'base64'));
  assert.equal(tab.compositorStream.frames[1].pageScaleFactor, 1.5);

  const stats = getCompositorStreamStats(tab);
  assert.deepEqual(stats, {
    active: true,
    frameSeq: 3,
    bufferedFrames: 2,
    deltaSkippedCount: 1,
    hasFreshFrame: true,
  });

  // Live hit returns latest frame with metadata
  const live = getLiveCompositorFrame(tab);
  assert.ok(live);
  assert.equal(live.data, data3);
  assert.equal(live.mimeType, 'image/jpeg');
  assert.equal(live.byteLength, Buffer.byteLength(data3, 'base64'));
  assert.equal(live.viewportWidth, 1440);
  assert.equal(live.viewportHeight, 900);
  assert.equal(live.frameSeq, 3);
  assert.equal(live.fromLiveBuffer, true);
  assert.ok(live.ageMs >= 0 && live.ageMs <= 1000);

  // Stale expiry -> returns null when older than maxAgeMs
  tab.compositorStream.frames[1].ts = Date.now() - 2_500;
  assert.equal(getLiveCompositorFrame(tab, { maxAgeMs: 1_500 }), null);
  assert.equal(getCompositorStreamStats(tab).hasFreshFrame, false);

  await stopCompositorStream(tab);
}

// =============================================================================
// 4. Strict secret-taint refusal & auto-stop on secret taint
// =============================================================================
{
  // (a) startCompositorStream refuses when secretTaintedByEval is true
  const evalTainted = makeMockTab({ secretTaintedByEval: true });
  const rEval = await startCompositorStream(evalTainted);
  assert.deepEqual(rEval, { ok: false, reason: 'secret_tainted' });
  assert.equal(evalTainted.calls.length, 0);
  assert.equal(evalTainted.attachCount, 0);

  // (b) startCompositorStream refuses when secretTaintedNodes is non-empty
  const nodeTainted = makeMockTab({ taintedNodes: ['backend:42'] });
  const rNode = await startCompositorStream(nodeTainted);
  assert.deepEqual(rNode, { ok: false, reason: 'secret_tainted' });
  assert.equal(nodeTainted.calls.length, 0);

  // (c) Active stream auto-stops & drops buffer when handleScreencastFrame sees secret taint
  const tab1 = makeMockTab();
  await startCompositorStream(tab1, { idleStopMs: 10_000 });
  handleScreencastFrame(tab1, { sessionId: 21, data: b64('pre-secret-frame') });
  assert.equal(tab1.compositorStream.frames.length, 1);

  tab1.secretTaintedByEval = true;
  tab1.calls.length = 0;
  const taintFrameRes = handleScreencastFrame(tab1, { sessionId: 22, data: b64('secret-frame') });
  assert.equal(taintFrameRes.accepted, false);
  assert.equal(taintFrameRes.reason, 'secret_tainted');
  // Must still ack sessionId AND send Page.stopScreencast
  assert.ok(tab1.calls.some((c) => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 22));
  assert.ok(tab1.calls.some((c) => c.method === 'Page.stopScreencast'));
  assert.equal(tab1.compositorStream.active, false);
  assert.equal(tab1.compositorStream.frames.length, 0);
  assert.equal(getLiveCompositorFrame(tab1), null);

  // (d) Active stream auto-stops & refuses read when getLiveCompositorFrame sees secretTaintedNodes
  const tab2 = makeMockTab();
  await startCompositorStream(tab2, { idleStopMs: 10_000 });
  handleScreencastFrame(tab2, { sessionId: 31, data: b64('clean-frame') });
  assert.equal(tab2.compositorStream.frames.length, 1);

  tab2.secretTaintedNodes.set('shadow:99', { tainted: true });
  tab2.calls.length = 0;
  assert.equal(getLiveCompositorFrame(tab2), null);
  assert.equal(tab2.compositorStream.active, false);
  assert.equal(tab2.compositorStream.frames.length, 0);
  assert.ok(tab2.calls.some((c) => c.method === 'Page.stopScreencast'));
}

// =============================================================================
// 5. isVisualOrCanvasPage heuristics
// =============================================================================
{
  assert.equal(isVisualOrCanvasPage({ hasCanvas: true, interactiveCount: 40, outlineText: 'a'.repeat(500) }), true);
  assert.equal(isVisualOrCanvasPage({ outlineText: 'Figma WebGL viewport', interactiveCount: 2 }), true);
  assert.equal(isVisualOrCanvasPage({ outlineText: 'Interactive SVG diagram', interactiveCount: 3 }), true);
  assert.equal(isVisualOrCanvasPage({ outlineText: 'Canvas editor', interactiveCount: 0 }), true);
  // Normal web page with SVG icons and plenty of interactive controls -> false
  assert.equal(
    isVisualOrCanvasPage({
      outlineText: 'Dashboard with svg icons and buttons ' + 'x'.repeat(300),
      interactiveCount: 12,
    }),
    false
  );
  // Empty / tiny outline with 0 interactive elements -> true (likely visual/canvas)
  assert.equal(isVisualOrCanvasPage({ outlineText: 'Loading...', interactiveCount: 0 }), true);
  // Rich long text page with 0 interactive elements -> false
  assert.equal(isVisualOrCanvasPage({ outlineText: 'Article content '.repeat(30), interactiveCount: 0 }), false);
}

// =============================================================================
// 6. parseSpatialGroundingResponse: fenced JSON, clamping, confidence, not_found
// =============================================================================
{
  // Plain valid JSON
  const p1 = parseSpatialGroundingResponse(
    JSON.stringify({ found: true, x: 412.6, y: 289.2, confidence: 0.91, label: 'Play button' }),
    { viewportWidth: 1280, viewportHeight: 800 }
  );
  assert.deepEqual(p1, {
    ok: true,
    found: true,
    x: 413,
    y: 289,
    confidence: 0.91,
    label: 'Play button',
  });

  // Markdown fenced JSON + omitted confidence defaults to 0.7
  const p2 = parseSpatialGroundingResponse(
    '```json\n{"found": true, "x": 100, "y": 200, "label": "Tool icon"}\n```',
    { viewportWidth: 1280, viewportHeight: 800 }
  );
  assert.deepEqual(p2, {
    ok: true,
    found: true,
    x: 100,
    y: 200,
    confidence: 0.7,
    label: 'Tool icon',
  });

  // Out-of-bounds clamping (both below 1 and above viewport - 1)
  const pLow = parseSpatialGroundingResponse(
    'Here is the target: {"found": true, "x": -50, "y": 0, "confidence": 0.8, "label": "Corner"}',
    { viewportWidth: 1000, viewportHeight: 600 }
  );
  assert.equal(pLow.ok, true);
  assert.equal(pLow.found, true);
  assert.equal(pLow.x, 1);
  assert.equal(pLow.y, 1);

  const pHigh = parseSpatialGroundingResponse(
    JSON.stringify({ found: true, x: 1850, y: 1200, confidence: 0.85, label: 'Far right' }),
    { viewportWidth: 1000, viewportHeight: 600 }
  );
  assert.equal(pHigh.ok, true);
  assert.equal(pHigh.found, true);
  assert.equal(pHigh.x, 999);
  assert.equal(pHigh.y, 599);

  // Confidence threshold rejection
  const pLowConf = parseSpatialGroundingResponse(
    JSON.stringify({ found: true, x: 300, y: 200, confidence: 0.22, label: 'Uncertain' }),
    { viewportWidth: 1280, viewportHeight: 800, minConfidence: 0.35 }
  );
  assert.equal(pLowConf.ok, true);
  assert.equal(pLowConf.found, false);
  assert.equal(pLowConf.reason, 'low_confidence');

  // Explicit found: false
  const pNotFound = parseSpatialGroundingResponse(
    JSON.stringify({ found: false, reason: 'button_not_visible' }),
    { viewportWidth: 1280, viewportHeight: 800 }
  );
  assert.deepEqual(pNotFound, {
    ok: true,
    found: false,
    reason: 'button_not_visible',
  });

  // Malformed JSON
  const pInvalid = parseSpatialGroundingResponse('sorry I cannot help');
  assert.deepEqual(pInvalid, { ok: false, found: false, reason: 'invalid_json' });
}

// =============================================================================
// 7. callSpatialGroundingVision: provider resolution, fallback, error handling
// =============================================================================
{
  // No provider configured -> clear error
  await assert.rejects(
    () =>
      callSpatialGroundingVision({
        target: 'Zoom in button',
        imageBase64: b64('img'),
        env: {},
        sources: {
          getDurangoCredentials: null,
          isDurangoSignedIn: async () => false,
          readGatewayApiKey: async () => null,
        },
      }),
    /No vision inference provider configured for spatial grounding\./
  );

  // Falls through on HTTP 500 to next model and returns raw assistant text
  const seenRequests = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seenRequests.push({ url, auth: init.headers.authorization, body });
    if (seenRequests.length === 1) {
      return { ok: false, status: 500, text: async () => 'upstream error' };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: '{"found":true,"x":512,"y":300,"confidence":0.88,"label":"Zoom"}' } }],
        }),
    };
  };

  const raw = await callSpatialGroundingVision({
    target: 'Zoom in button with token sk-proj-1234567890abcdefghij1234',
    imageBase64: b64('fake-jpeg-bytes'),
    mimeType: 'image/jpeg',
    viewportWidth: 1280,
    viewportHeight: 800,
    fetchImpl: mockFetch,
    env: {},
    sources: {
      getDurangoCredentials: async () => ({ baseUrl: 'https://durango.example', key: 'test-key' }),
      isDurangoSignedIn: async () => true,
      readGatewayApiKey: async () => null,
    },
  });

  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[0].url, 'https://durango.example/api/v1/chat/completions');
  assert.equal(seenRequests[0].auth, 'Bearer test-key');
  assert.equal(seenRequests[0].body.temperature, 0);
  assert.equal(seenRequests[0].body.max_tokens, 160);
  const userContent = seenRequests[0].body.messages[1].content;
  assert.equal(userContent[0].type, 'text');
  assert.ok(!userContent[0].text.includes('sk-proj-1234567890'));
  assert.ok(userContent[0].text.includes('[secret]'));
  assert.equal(userContent[1].type, 'image_url');
  assert.equal(userContent[1].image_url.url, `data:image/jpeg;base64,${b64('fake-jpeg-bytes')}`);
  assert.equal(raw, '{"found":true,"x":512,"y":300,"confidence":0.88,"label":"Zoom"}');
}

// =============================================================================
// 8. groundSpatialTarget: 0ms live-buffer hit, cold fallback + warming, secret taint
// =============================================================================
{
  // (a) Empty target rejected cleanly
  const emptyRes = await groundSpatialTarget({ tab: makeMockTab(), target: '   ' });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.found, false);
  assert.equal(emptyRes.reason, 'empty_target');

  // (b) Secret-tainted tab refused without calling captureFrame or complete
  let captureCalls = 0;
  let completeCalls = 0;
  const taintedTab = makeMockTab({ secretTaintedByEval: true });
  const taintedRes = await groundSpatialTarget({
    tab: taintedTab,
    target: 'Submit',
    captureFrame: async () => {
      captureCalls += 1;
      return { data: b64('should-not-capture'), viewportWidth: 1280, viewportHeight: 800 };
    },
    complete: async () => {
      completeCalls += 1;
      return '{"found":true,"x":10,"y":10}';
    },
  });
  assert.equal(taintedRes.ok, false);
  assert.equal(taintedRes.found, false);
  assert.equal(taintedRes.reason, 'secret_tainted');
  assert.equal(captureCalls, 0);
  assert.equal(completeCalls, 0);

  // Also refused when secretTaintedNodes is non-empty
  const nodeTaintedTab = makeMockTab({ taintedNodes: ['n:1'] });
  const nodeTaintedRes = await groundSpatialTarget({
    tab: nodeTaintedTab,
    target: 'Submit',
    captureFrame: async () => {
      captureCalls += 1;
      return { data: b64('nope') };
    },
    complete: async () => {
      completeCalls += 1;
      return '{"found":true,"x":10,"y":10}';
    },
  });
  assert.equal(nodeTaintedRes.ok, false);
  assert.equal(nodeTaintedRes.found, false);
  assert.equal(nodeTaintedRes.reason, 'secret_tainted');
  assert.equal(captureCalls, 0);
  assert.equal(completeCalls, 0);
}

{
  // (c) 0ms live-buffer hit -> zero captureFrame calls!
  const tab = makeMockTab();
  await startCompositorStream(tab, { idleStopMs: 10_000 });
  handleScreencastFrame(tab, {
    sessionId: 50,
    data: b64('live-buffer-jpeg'),
    metadata: { deviceWidth: 1200, deviceHeight: 750 },
  });

  let captureCount = 0;
  let receivedArgs = null;
  const res = await groundSpatialTarget({
    tab,
    target: 'Blue rectangle node',
    captureFrame: async () => {
      captureCount += 1;
      return { data: b64('cold-capture') };
    },
    complete: async (args) => {
      receivedArgs = args;
      return '```json\n{"found":true,"x":600,"y":375,"confidence":0.95,"label":"Blue node"}\n```';
    },
  });

  assert.equal(captureCount, 0);
  assert.equal(receivedArgs.imageBase64, b64('live-buffer-jpeg'));
  assert.equal(receivedArgs.viewportWidth, 1200);
  assert.equal(receivedArgs.viewportHeight, 750);
  assert.equal(res.ok, true);
  assert.equal(res.found, true);
  assert.equal(res.x, 600);
  assert.equal(res.y, 375);
  assert.equal(res.confidence, 0.95);
  assert.equal(res.label, 'Blue node');
  assert.equal(res.fromLiveBuffer, true);
  assert.equal(res.viewportWidth, 1200);
  assert.equal(res.viewportHeight, 750);
  assert.ok(res.elapsedMs >= 0);

  await stopCompositorStream(tab);
}

{
  // (d) Cold on-demand fallback warms the live stream so the next step hits 0ms buffer
  const tab = makeMockTab();
  let captureCount = 0;

  const coldRes = await groundSpatialTarget({
    tab,
    target: 'Canvas Start Button',
    warmStream: true,
    captureFrame: async () => {
      captureCount += 1;
      return {
        data: b64('cold-on-demand-jpeg'),
        mimeType: 'image/jpeg',
        viewportWidth: 1280,
        viewportHeight: 800,
      };
    },
    complete: async () => JSON.stringify({ found: true, x: 640, y: 400, confidence: 0.89, label: 'Start' }),
  });

  assert.equal(captureCount, 1);
  assert.equal(coldRes.ok, true);
  assert.equal(coldRes.found, true);
  assert.equal(coldRes.fromLiveBuffer, false);
  assert.equal(coldRes.x, 640);
  assert.equal(coldRes.y, 400);

  // Wait a microtask/tick for background startCompositorStream warming to settle
  await sleep(10);
  assert.equal(tab.compositorStream.active, true);
  assert.ok(tab.calls.some((c) => c.method === 'Page.startScreencast'));

  // Chromium pushes a frame into the now-warmed live buffer
  handleScreencastFrame(tab, {
    sessionId: 61,
    data: b64('warmed-live-frame'),
    metadata: { deviceWidth: 1280, deviceHeight: 800 },
  });

  // Next visual grounding call hits 0ms live buffer with zero captureFrame invocations!
  const warmRes = await groundSpatialTarget({
    tab,
    target: 'Canvas Next Button',
    captureFrame: async () => {
      captureCount += 1;
      return { data: b64('should-not-be-called') };
    },
    complete: async (args) => {
      assert.equal(args.imageBase64, b64('warmed-live-frame'));
      return JSON.stringify({ found: true, x: 720, y: 420, confidence: 0.92, label: 'Next' });
    },
  });

  assert.equal(captureCount, 1);
  assert.equal(warmRes.ok, true);
  assert.equal(warmRes.found, true);
  assert.equal(warmRes.fromLiveBuffer, true);
  assert.equal(warmRes.x, 720);
  assert.equal(warmRes.y, 420);

  await stopCompositorStream(tab);
}

console.log('test-browser-vision-stream: all assertions passed');
