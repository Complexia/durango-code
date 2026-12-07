// Live Delta-Framed Compositor Frame Buffer for low-latency visual browser grounding.
// Streams throttled JPEG frames from Chromium's compositor via CDP `Page.startScreencast`,
// deduplicates identical frames via fast SHA-1 digest, enforces a strict 2-frame ring cap,
// auto-stops on idle, and refuses/halts immediately whenever a tab is secret-tainted.
//
// Pure Node ESM (zero Electron / zero `bun` dependency).
import crypto from 'node:crypto';

export const COMPOSITOR_DEFAULT_QUALITY = 68;
export const COMPOSITOR_DEFAULT_MAX_WIDTH = 1280;
export const COMPOSITOR_DEFAULT_MAX_HEIGHT = 900;
export const COMPOSITOR_DEFAULT_EVERY_NTH_FRAME = 12;
export const COMPOSITOR_DEFAULT_IDLE_STOP_MS = 20_000;
export const COMPOSITOR_DEFAULT_MAX_AGE_MS = 1_500;
export const COMPOSITOR_MAX_RING_FRAMES = 2;
export const COMPOSITOR_MAX_CONCURRENT_STREAMS = 3;

const activeStreamTabs = new Set();

const jpegDimensions = (buf) => {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb)) {
      if (offset + 9 <= buf.length) {
        return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
      }
      break;
    }
    offset += 2 + segLen;
  }
  return null;
};

const isTabCdpAttached = (tab) =>
  typeof tab?.cdp?.isAttached === 'function' ? tab.cdp.isAttached() === true : true;

export const createCompositorStreamState = () => ({
  active: false,
  frames: [],
  frameSeq: 0,
  streamEpoch: 0,
  deltaSkippedCount: 0,
  lastFrameHash: null,
  idleTimer: null,
  idleStopMs: COMPOSITOR_DEFAULT_IDLE_STOP_MS,
  startedAt: 0,
  lastReadAt: 0,
});

export const ensureCompositorStreamState = (tab) => {
  if (!tab || typeof tab !== 'object') return createCompositorStreamState();
  if (!tab.compositorStream || typeof tab.compositorStream !== 'object') {
    tab.compositorStream = createCompositorStreamState();
  }
  return tab.compositorStream;
};

export const isTabSecretTaintedForStream = (tab) =>
  Boolean(
    tab?.secretTaintedByEval === true ||
      (tab?.secretTaintedNodes?.size ?? 0) > 0 ||
      tab?.hasPasswordInputs === true ||
      tab?.hasPasswordValue === true
  );

export const invalidateCompositorFrames = (tab) => {
  const state = tab?.compositorStream;
  if (!state || typeof state !== 'object') return false;
  state.frames = [];
  state.lastFrameHash = null;
  return true;
};

const evictOldestStreamIfNeeded = async (incomingTab) => {
  for (const candidate of [...activeStreamTabs]) {
    if (!candidate?.compositorStream?.active) {
      activeStreamTabs.delete(candidate);
    }
  }
  while (!activeStreamTabs.has(incomingTab) && activeStreamTabs.size >= COMPOSITOR_MAX_CONCURRENT_STREAMS) {
    let oldest = null;
    let oldestTs = Infinity;
    for (const candidate of activeStreamTabs) {
      if (candidate === incomingTab) continue;
      const st = candidate.compositorStream;
      const activityTs = Math.max(Number(st?.lastReadAt) || 0, Number(st?.startedAt) || 0);
      if (activityTs < oldestTs) {
        oldestTs = activityTs;
        oldest = candidate;
      }
    }
    if (!oldest) break;
    await stopCompositorStream(oldest).catch(() => {});
  }
};

const clearIdleTimer = (state) => {
  if (state?.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
};

const resetIdleTimer = (tab) => {
  const state = ensureCompositorStreamState(tab);
  clearIdleTimer(state);
  if (!state.active) return;
  const delay =
    Number.isFinite(Number(state.idleStopMs)) && Number(state.idleStopMs) > 0
      ? Math.round(Number(state.idleStopMs))
      : COMPOSITOR_DEFAULT_IDLE_STOP_MS;
  state.idleTimer = setTimeout(() => {
    void stopCompositorStream(tab).catch(() => {});
  }, delay);
  state.idleTimer.unref?.();
};

export const startCompositorStream = async (
  tab,
  {
    quality = COMPOSITOR_DEFAULT_QUALITY,
    maxWidth = COMPOSITOR_DEFAULT_MAX_WIDTH,
    maxHeight = COMPOSITOR_DEFAULT_MAX_HEIGHT,
    everyNthFrame = COMPOSITOR_DEFAULT_EVERY_NTH_FRAME,
    idleStopMs = COMPOSITOR_DEFAULT_IDLE_STOP_MS,
  } = {}
) => {
  if (!tab || typeof tab !== 'object' || !tab.cdp || typeof tab.cdp.send !== 'function') {
    return { ok: false, reason: 'no_cdp' };
  }
  const state = ensureCompositorStreamState(tab);

  if (isTabSecretTaintedForStream(tab)) {
    if (state.active || state.frames.length > 0) {
      await stopCompositorStream(tab);
    }
    return { ok: false, reason: 'secret_tainted' };
  }

  state.streamEpoch = (Number(state.streamEpoch) || 0) + 1;
  const myEpoch = state.streamEpoch;

  await evictOldestStreamIfNeeded(tab);
  if (state.streamEpoch !== myEpoch) {
    return { ok: false, active: false, reason: 'stopped' };
  }

  if (typeof tab.cdp.attach === 'function') {
    await tab.cdp.attach();
  }

  if (state.streamEpoch !== myEpoch) {
    return { ok: false, active: false, reason: 'stopped' };
  }

  if (isTabSecretTaintedForStream(tab)) {
    if (state.active || state.frames.length > 0) {
      await stopCompositorStream(tab);
    }
    return { ok: false, reason: 'secret_tainted' };
  }

  const normQuality = Number.isFinite(Number(quality))
    ? Math.min(100, Math.max(1, Math.round(Number(quality))))
    : COMPOSITOR_DEFAULT_QUALITY;
  const normMaxWidth =
    Number.isFinite(Number(maxWidth)) && Number(maxWidth) > 0
      ? Math.round(Number(maxWidth))
      : COMPOSITOR_DEFAULT_MAX_WIDTH;
  const normMaxHeight =
    Number.isFinite(Number(maxHeight)) && Number(maxHeight) > 0
      ? Math.round(Number(maxHeight))
      : COMPOSITOR_DEFAULT_MAX_HEIGHT;
  const normEveryNthFrame =
    Number.isFinite(Number(everyNthFrame)) && Number(everyNthFrame) >= 1
      ? Math.round(Number(everyNthFrame))
      : COMPOSITOR_DEFAULT_EVERY_NTH_FRAME;
  const normIdleStopMs =
    Number.isFinite(Number(idleStopMs)) && Number(idleStopMs) > 0
      ? Math.round(Number(idleStopMs))
      : COMPOSITOR_DEFAULT_IDLE_STOP_MS;

  await tab.cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: normQuality,
    maxWidth: normMaxWidth,
    maxHeight: normMaxHeight,
    everyNthFrame: normEveryNthFrame,
  });

  if (state.streamEpoch !== myEpoch) {
    if (!state.active && isTabCdpAttached(tab) && typeof tab.cdp.send === 'function') {
      try {
        await tab.cdp.send('Page.stopScreencast', {});
      } catch {}
    }
    return { ok: false, active: false, reason: 'stopped' };
  }

  if (isTabSecretTaintedForStream(tab)) {
    if (isTabCdpAttached(tab) && typeof tab.cdp.send === 'function') {
      try {
        await tab.cdp.send('Page.stopScreencast', {});
      } catch {}
    }
    await stopCompositorStream(tab, { skipRemoteStop: true });
    return { ok: false, reason: 'secret_tainted' };
  }

  await evictOldestStreamIfNeeded(tab);
  if (state.streamEpoch !== myEpoch) {
    if (!state.active && isTabCdpAttached(tab) && typeof tab.cdp.send === 'function') {
      try {
        await tab.cdp.send('Page.stopScreencast', {});
      } catch {}
    }
    return { ok: false, active: false, reason: 'stopped' };
  }

  state.active = true;
  state.startedAt = Date.now();
  state.idleStopMs = normIdleStopMs;
  activeStreamTabs.add(tab);
  resetIdleTimer(tab);

  return { ok: true, active: true };
};

export const stopCompositorStream = async (tab, { skipRemoteStop = false } = {}) => {
  activeStreamTabs.delete(tab);
  if (!tab || typeof tab !== 'object' || !tab.compositorStream) {
    return { ok: true, active: false };
  }
  const state = tab.compositorStream;
  const wasActive = state.active === true;
  state.streamEpoch = (Number(state.streamEpoch) || 0) + 1;
  clearIdleTimer(state);
  state.active = false;
  state.frames = [];
  state.lastFrameHash = null;

  const attached = isTabCdpAttached(tab);
  if (!skipRemoteStop && wasActive && attached && tab.cdp && typeof tab.cdp.send === 'function') {
    try {
      await tab.cdp.send('Page.stopScreencast', {});
    } catch {
      // Ignore detach/closed errors when stopping an already-closed tab.
    }
  }

  return { ok: true, active: false };
};

export const handleScreencastFrame = (tab, params = {}) => {
  if (!tab || typeof tab !== 'object') {
    return { accepted: false, reason: 'no_tab' };
  }

  const attached = isTabCdpAttached(tab);
  // Always acknowledge immediately while CDP is attached so Chromium never stalls its screencast pipeline.
  if (
    attached &&
    params &&
    params.sessionId !== undefined &&
    tab.cdp &&
    typeof tab.cdp.send === 'function'
  ) {
    try {
      const ack = tab.cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId });
      if (ack && typeof ack.catch === 'function') {
        ack.catch(() => {});
      }
    } catch {
      // Swallow synchronous detach/closed errors.
    }
  }

  const state = ensureCompositorStreamState(tab);

  if (isTabSecretTaintedForStream(tab)) {
    const wasActive = state.active;
    state.frames = [];
    state.lastFrameHash = null;
    if (wasActive) {
      void stopCompositorStream(tab, { skipRemoteStop: !attached }).catch(() => {});
    }
    return { accepted: false, reason: 'secret_tainted' };
  }

  if (!state.active) {
    return { accepted: false, reason: 'inactive' };
  }

  if (typeof params?.data !== 'string' || params.data.length === 0) {
    return { accepted: false, reason: 'empty_frame' };
  }

  const hash = crypto.createHash('sha1').update(params.data).digest('hex').slice(0, 12);
  const now = Date.now();

  if (hash === state.lastFrameHash && state.frames.length > 0) {
    const latest = state.frames[state.frames.length - 1];
    latest.ts = now;
    state.deltaSkippedCount += 1;
    return { accepted: true, deduplicated: true, frameSeq: latest.frameSeq, hash };
  }

  const rawBuf = Buffer.from(params.data, 'base64');
  const dims = jpegDimensions(rawBuf);
  const imageWidth = Number(params.metadata?.imageWidth) || dims?.width || null;
  const imageHeight = Number(params.metadata?.imageHeight) || dims?.height || null;

  const frame = {
    frameSeq: ++state.frameSeq,
    ts: now,
    data: params.data,
    mimeType: 'image/jpeg',
    byteLength: rawBuf.byteLength,
    hash,
    viewportWidth: Number(params.metadata?.deviceWidth) || null,
    viewportHeight: Number(params.metadata?.deviceHeight) || null,
    imageWidth,
    imageHeight,
    pageScaleFactor: Number(params.metadata?.pageScaleFactor) || 1,
  };

  state.frames.push(frame);
  state.lastFrameHash = hash;
  while (state.frames.length > COMPOSITOR_MAX_RING_FRAMES) {
    state.frames.shift();
  }

  return { accepted: true, deduplicated: false, frameSeq: frame.frameSeq, hash };
};

export const getLiveCompositorFrame = (tab, { maxAgeMs = COMPOSITOR_DEFAULT_MAX_AGE_MS } = {}) => {
  if (!tab?.compositorStream) return null;

  if (isTabSecretTaintedForStream(tab)) {
    if (tab.compositorStream.active || tab.compositorStream.frames.length > 0) {
      void stopCompositorStream(tab).catch(() => {});
    }
    return null;
  }

  const state = tab.compositorStream;
  if (!state.active || !Array.isArray(state.frames) || state.frames.length === 0) {
    return null;
  }

  const latest = state.frames[state.frames.length - 1];
  const now = Date.now();
  const effectiveMaxAgeMs =
    Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) >= 0
      ? Number(maxAgeMs)
      : COMPOSITOR_DEFAULT_MAX_AGE_MS;

  if (now - latest.ts > effectiveMaxAgeMs) {
    return null;
  }

  state.lastReadAt = now;
  resetIdleTimer(tab);

  return {
    data: latest.data,
    mimeType: latest.mimeType,
    byteLength: latest.byteLength,
    viewportWidth: latest.viewportWidth,
    viewportHeight: latest.viewportHeight,
    ...(latest.imageWidth ? { imageWidth: latest.imageWidth } : {}),
    ...(latest.imageHeight ? { imageHeight: latest.imageHeight } : {}),
    pageScaleFactor: latest.pageScaleFactor || 1,
    ageMs: Math.max(0, now - latest.ts),
    frameSeq: latest.frameSeq,
    fromLiveBuffer: true,
  };
};

export const getCompositorStreamStats = (tab, { maxAgeMs = COMPOSITOR_DEFAULT_MAX_AGE_MS } = {}) => {
  const state = tab?.compositorStream;
  if (!state || typeof state !== 'object') {
    return {
      active: false,
      frameSeq: 0,
      bufferedFrames: 0,
      deltaSkippedCount: 0,
      hasFreshFrame: false,
    };
  }

  const tainted = isTabSecretTaintedForStream(tab);
  const frames = Array.isArray(state.frames) ? state.frames : [];
  const latest = frames.length > 0 ? frames[frames.length - 1] : null;
  const effectiveMaxAgeMs =
    Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) >= 0
      ? Number(maxAgeMs)
      : COMPOSITOR_DEFAULT_MAX_AGE_MS;
  const hasFreshFrame = Boolean(
    state.active && !tainted && latest && Date.now() - latest.ts <= effectiveMaxAgeMs
  );

  return {
    active: Boolean(state.active && !tainted),
    frameSeq: Number(state.frameSeq) || 0,
    bufferedFrames: tainted ? 0 : frames.length,
    deltaSkippedCount: Number(state.deltaSkippedCount) || 0,
    hasFreshFrame,
  };
};
