// Durango Code Browser Bridge — Manifest V3 background service worker.
// Connects to Durango Code over Native Messaging, isolates agent tabs in a
// "Durango" tab group, attaches chrome.debugger lazily on demand, and relays
// CDP commands/events and Take Over / Let Agent Use controls.

const NATIVE_HOST_NAME = 'com.complexia.orion.chrome_bridge';
const KEEPALIVE_ALARM = 'durango-bridge-keepalive';
const STORAGE_KEY = 'durango_bridge_tab_state_v1';
const AGENT_WINDOW_STORAGE_KEY = 'durango_bridge_agent_window_id_v1';
const PROFILE_ID_KEY = 'durango_bridge_profile_id_v1';
const TAB_GROUP_TITLE = 'Durango';
const TAB_GROUP_COLOR = 'blue';

const TELEMETRY_MAX = 100;
const NETWORK_CAPTURE_MAX_ENTRIES = 50;
const NETWORK_CAPTURE_MAX_BODY_BYTES = 256 * 1024;
const NETWORK_CAPTURE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_REDACT_DEPTH = 32;
const OPAQUE_PARAM_MIN_LEN = 60;

const SENSITIVE_QUERY_PARAM_NAMES = new Set([
  'code',
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'state',
  'sig',
  'signature',
  'key',
  'api_key',
  'apikey',
  'secret',
  'auth',
  'authorization',
  'bearer',
  'cookie',
  'cookies',
  'jwt',
  'session',
  'session_id',
  'nonce',
  'password',
  'passwd',
  'pwd',
  'credential',
  'credentials',
]);

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:oauth[_-].+|(?:[a-z0-9_-]+[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|csrf[_-]?token|xsrf[_-]?token|session[_-]?id|secret(?:[_-]?key)?|private[_-]?key|password|passwd|pwd|passphrase|credentials?|bearer|jwt|token|signature))$/i;

const SENSITIVE_JSON_KEY_RE =
  /^(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|csrf[_-]?token|xsrf[_-]?token|x[-_]?auth[-_]?token|session[_-]?id|(?:[a-z0-9_-]+[_-])?api[_-]?key|secret|secret[_-]?key|[a-z0-9_-]+_secret|(?:client|signing|webhook|token|app|shared|api|auth|jwt|oauth|hmac|master|encryption)[_-]?secret|private[_-]?key|password|passwd|pwd|passphrase|cookies?|set[-_]?cookie|authorization|bearer|jwt|credentials?)$/i;
const DSR_REF_RE = /dsr_[a-zA-Z0-9_-]+/g;
const BEARER_VALUE_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const ANALYTICS_OR_BEACON_RE =
  /(?:google-analytics\.com|googletagmanager\.com|analytics\.google\.com|doubleclick\.net|segment\.(?:io|com)|mixpanel\.com|amplitude\.com|hotjar\.com|clarity\.ms|facebook\.com\/tr\b|plausible\.io\/api\/event|posthog\.com\/(?:e|capture|batch)\b|sentry\.io\/api\/[^/]+\/envelope|\/(?:beacon|telemetry|metrics|ping|collect|analytics)(?:\/|\?|$))/i;
// Hosts and schemes that never carry page data, whatever their content type.
// The broader patterns above also match ordinary REST paths (/events,
// /analytics/summary), so a JSON content type overrides those.
const TRACKER_HOST_RE =
  /^https?:\/\/(?:[^/?#]*\.)?(?:google-analytics\.com|googletagmanager\.com|analytics\.google\.com|doubleclick\.net|segment\.(?:io|com)|mixpanel\.com|amplitude\.com|hotjar\.com|clarity\.ms|posthog\.com\/(?:e|capture|batch)\b|plausible\.io\/api\/event|sentry\.io\/api\/[^/]+\/envelope|facebook\.com\/tr\b)/i;
const NON_HTTP_STREAM_RE = /^(?:wss?|data|blob|chrome-extension):/i;
const STREAMING_URL_RE =
  /(?:^(?:wss?|data|blob|chrome-extension):|\/(?:events?|sse|stream|subscribe|socket\.io|sockjs|signalr|graphql-ws|live|updates|long-?poll)(?:\/|\?|$))/i;
const NON_JSON_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|css|m?js|cjs|map|mp4|webm|mp3|wav|ogg|pdf|zip)(?:\?|$)/i;
const NON_JSON_MIME_RE =
  /^(?:image\/|font\/|audio\/|video\/|text\/html|text\/css|text\/javascript|application\/javascript|application\/x-javascript|application\/octet-stream|application\/wasm|application\/pdf|application\/zip|application\/gzip|application\/x-gzip)/i;
const TEXT_LIKE_MIME_RE =
  /^(?:text\/plain|text\/csv|text\/tab-separated-values|text\/xml|application\/xml|application\/x-www-form-urlencoded|application\/x-ndjson|application\/ndjson|application\/json-seq)$/i;
const GRAPHQL_URL_RE = /\/graphql(?:\b|\/|\?|$)/i;
const BODY_FETCH_AWAIT_MS = 800;
const ON_DEMAND_BODY_FETCH_MAX = 5;
const CSRF_HEADER_NAME_RE =
  /^(?:x-csrf-token|x-xsrf-token|x-csrftoken|csrf-token|xsrf-token|x-requested-with|x-anti-forgery-token|x-security-token)$/i;
const GRAPHQL_OP_NAME_RE = /^[a-zA-Z0-9_.-]{1,80}$/;

const RECORDER_WORLD_NAME = 'durango_recorder_v1';
const RECORDER_BINDING_NAME = '__durangoRecordEvent';
const RECORDER_MAX_STEPS = 40;
const RECORDING_SAVE_TIMEOUT_MS = 4000;
const RECORDER_SENSITIVE_FIELD_RE =
  /(password|passwd|passcode|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|otp|2fa|mfa|cvv|cvc|credit.?card|card[_-]?num(?:ber)?|cardnumber|security.?code|verification|one[-_ ]?time|enter\s+code|auth\s+code|pin|ssn)/i;
const RECORDER_SECRET_VALUE_RE =
  /(?:dsr_[0-9a-f]{16,}|\bBearer\s+[A-Za-z0-9._~+/-]{12,}|\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b|\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bxox[baprs]-[A-Za-z0-9-]{12,}\b|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\bdgo_[A-Za-z0-9_-]{12,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----|\b\d{3}-\d{2}-\d{4}\b|(?<!\d)(?:\d[ -]?){12,18}\d(?!\d))/i;

const FORWARDED_CDP_EVENTS = new Set([
  'Page.frameRequestedNavigation',
  'Page.frameStartedLoading',
  'Page.frameStoppedLoading',
  'Page.frameNavigated',
  'Page.navigatedWithinDocument',
  'Page.loadEventFired',
  'Page.domContentEventFired',
  'Page.javascriptDialogOpening',
  'Page.javascriptDialogClosed',
  'Page.screencastFrame',
  'Target.attachedToTarget',
  'Target.detachedFromTarget',
]);

// CDP methods that only observe a page (or stop something we started). Every
// other method needs the agent's grant, checked in the extension against the
// in-memory Take Over / Revoke state right before it runs, so a method nobody
// thought about is refused on the user's own tabs instead of allowed.
const READ_ONLY_CDP_METHODS = new Set([
  'Accessibility.enable',
  'Accessibility.getFullAXTree',
  'DOM.describeNode',
  'DOM.enable',
  'DOM.getContentQuads',
  'DOM.getDocument',
  'DOM.getFrameOwner',
  'DOM.getNodeForLocation',
  'DOM.querySelectorAll',
  'DOM.resolveNode',
  'Network.enable',
  'Network.getResponseBody',
  'Page.captureScreenshot',
  'Page.enable',
  'Page.getFrameTree',
  'Page.getLayoutMetrics',
  'Page.getNavigationHistory',
  'Page.screencastFrameAck',
  'Page.stopScreencast',
  'Runtime.enable',
  'Runtime.releaseObject',
  'Target.setAutoAttach',
]);

function isMutatingCdpMethod(method) {
  return !READ_ONLY_CDP_METHODS.has(String(method || ''));
}

// State persisted in chrome.storage.session so MV3 service worker restarts
// preserve which tabs belong to Durango agents or were shared by the user.
// tabId (number) -> { agentOwned, sharedByUser, controller, ownerKey?, threadId?, agentId?, projectPath?, openerTabId? }
const trackedTabs = new Map();
const attachedTabs = new Set();
// Ref-count of temporary debugger attachments (e.g. get_domain_cookies) so
// concurrent operations never detach a tab while another caller is using it.
const tempAttachCount = new Map();
// Dedicated unfocused Chrome window ID for agent-opened tabs (persisted in session storage).
let agentWindowId = null;
// Serializes initial dedicated agent window creation across concurrent open_tab calls.
let agentWindowInitPromise = null;
// Per-tab console & network telemetry ring buffers (RAM-only — NEVER persisted
// to chrome.storage — to avoid flooding Native Messaging or disk on chatty pages).
// tabId (number) -> { console: [], network: [], networkById: Map, inFlight: Set, pendingJson: Map, capturedBodies: Map, capturedBytes: number }
const tabTelemetry = new Map();

// Active "Record Once" playbook recording session (RAM-only).
// null | { tabId, origin, startUrl, lastRecordedUrl, title, startedAt, steps: [], lastStepMeta, skippedSecretCount, bindingInstalled, scriptId, hadDebuggerAttached }
let recordingState = null;
let nextPlaybookAckId = 1;
const pendingPlaybookAcks = new Map(); // requestId -> { resolve, timer }

function utf8ByteLength(str) {
  const s = String(str ?? '');
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(s).length;
  }
  let bytes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function decodeBase64Utf8(b64) {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    if (typeof TextDecoder === 'function') {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
    return bin;
  }
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(b64, 'base64').toString('utf8');
  }
  return '';
}

const INLINE_SECRET_TOKEN_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk_(?:live|test)_[A-Za-z0-9_]{12,}|sk-(?:ant|proj)-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g;

function scrubStringSecrets(str) {
  let out = String(str ?? '');
  if (out.includes('dsr_')) out = out.replace(DSR_REF_RE, '[redacted]');
  if (/bearer\s/i.test(out)) out = out.replace(BEARER_VALUE_RE, '$1 [redacted]');
  out = out.replace(INLINE_SECRET_TOKEN_RE, '[redacted]');
  return out;
}

function isSensitiveParamName(name) {
  const lower = String(name ?? '').trim().toLowerCase();
  if (!lower) return false;
  return SENSITIVE_QUERY_PARAM_NAMES.has(lower) || SENSITIVE_QUERY_PARAM_RE.test(lower);
}

function isOpaqueLongValue(val) {
  const s = String(val ?? '');
  return s.length >= OPAQUE_PARAM_MIN_LEN && !/\s/.test(s);
}

function sanitizeQueryString(rawQuery) {
  if (!rawQuery) return '';
  return rawQuery
    .split('&')
    .map((part) => {
      if (!part) return part;
      const eq = part.indexOf('=');
      if (eq === -1) {
        let decodedKey = part;
        try {
          decodedKey = decodeURIComponent(part);
        } catch {}
        return isSensitiveParamName(decodedKey) ? `${part}=[redacted]` : scrubStringSecrets(part);
      }
      const rawKey = part.slice(0, eq);
      const rawVal = part.slice(eq + 1);
      let decodedKey = rawKey;
      let decodedVal = rawVal;
      try {
        decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      } catch {}
      try {
        decodedVal = decodeURIComponent(rawVal.replace(/\+/g, ' '));
      } catch {}
      if (isSensitiveParamName(decodedKey) || isOpaqueLongValue(decodedVal) || isOpaqueLongValue(rawVal)) {
        return `${rawKey}=[redacted]`;
      }
      return `${rawKey}=${scrubStringSecrets(rawVal)}`;
    })
    .join('&');
}

function sanitizeUrl(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  if (typeof URL === 'function') {
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
    try {
      const parsed = hasScheme ? new URL(raw) : new URL(raw, 'http://placeholder.invalid');
      if (parsed.username || parsed.password) {
        parsed.username = '';
        parsed.password = '';
      }
      const base = hasScheme ? `${parsed.protocol}//${parsed.host}${parsed.pathname}` : parsed.pathname;
      const search = parsed.search ? `?${sanitizeQueryString(parsed.search.slice(1))}` : '';
      let hash = parsed.hash || '';
      if (hash.length > 1) {
        const frag = hash.slice(1);
        hash = frag.includes('=') ? `#${sanitizeQueryString(frag)}` : `#${scrubStringSecrets(frag)}`;
      }
      return scrubStringSecrets(`${base}${search}${hash}`);
    } catch {}
  }
  const qIdx = raw.indexOf('?');
  if (qIdx !== -1) {
    const hashIdx = raw.indexOf('#', qIdx);
    const head = raw.slice(0, qIdx);
    const query = hashIdx === -1 ? raw.slice(qIdx + 1) : raw.slice(qIdx + 1, hashIdx);
    const hash = hashIdx === -1 ? '' : raw.slice(hashIdx);
    return scrubStringSecrets(`${head}?${sanitizeQueryString(query)}${hash}`);
  }
  return scrubStringSecrets(raw);
}

function normalizeMime(mimeType, contentType) {
  const primary = String(mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (primary) return primary;
  return String(contentType ?? '').split(';')[0].trim().toLowerCase();
}

function isJsonMime(mime) {
  return (
    mime === 'application/json' ||
    mime === 'text/json' ||
    mime === 'application/graphql-response+json' ||
    mime === 'application/x-ndjson' ||
    mime === 'application/ndjson' ||
    mime === 'application/json-seq' ||
    mime.endsWith('+json')
  );
}

function classifyBodyCaptureEligibility({ mimeType, contentType, url, type, status } = {}) {
  if (typeof status !== 'number' || !Number.isFinite(status) || status < 100) {
    return { capturable: false, kind: null, reason: 'pending' };
  }
  if (status === 204 || status === 304) {
    return { capturable: false, kind: null, reason: 'no_content' };
  }
  const resourceType = String(type ?? '').trim().toLowerCase();
  const isDocument = resourceType === 'document';
  const isFetchLike = !resourceType || resourceType === 'fetch' || resourceType === 'xhr';
  const isOther = resourceType === 'other';
  if (!isFetchLike && !isDocument && !isOther) {
    return { capturable: false, kind: null, reason: 'binary_or_non_text' };
  }
  const urlStr = String(url ?? '');
  const mime = normalizeMime(mimeType, contentType);
  if (urlStr) {
    const isJson = isJsonMime(mime);
    if (isJson ? TRACKER_HOST_RE.test(urlStr) : ANALYTICS_OR_BEACON_RE.test(urlStr)) {
      return { capturable: false, kind: null, reason: 'analytics_or_beacon' };
    }
    if (NON_JSON_EXT_RE.test(urlStr)) {
      return { capturable: false, kind: null, reason: 'binary_or_non_text' };
    }
    if (isJson ? NON_HTTP_STREAM_RE.test(urlStr) : STREAMING_URL_RE.test(urlStr)) {
      return { capturable: false, kind: null, reason: 'streaming' };
    }
  }

  if (mime === 'text/event-stream') {
    return { capturable: false, kind: null, reason: 'streaming' };
  }
  if (mime) {
    if (NON_JSON_MIME_RE.test(mime)) {
      return { capturable: false, kind: null, reason: 'binary_or_non_text' };
    }
    if (isJsonMime(mime)) {
      return { capturable: true, kind: 'json', reason: null };
    }
  }
  if (!isDocument && urlStr && GRAPHQL_URL_RE.test(urlStr)) {
    return { capturable: true, kind: 'json', reason: null };
  }
  if (isFetchLike && (!mime || TEXT_LIKE_MIME_RE.test(mime) || mime.startsWith('text/'))) {
    return { capturable: true, kind: 'text', reason: null };
  }
  return { capturable: false, kind: null, reason: 'binary_or_non_text' };
}

function isCapturableJsonResponse(opts = {}) {
  return classifyBodyCaptureEligibility(opts).kind === 'json';
}

function isInFlightTrackable(type, url) {
  const t = String(type ?? '').trim().toLowerCase();
  if (t && t !== 'fetch' && t !== 'xhr') return false;
  const u = String(url ?? '').trim();
  if (u) {
    if (STREAMING_URL_RE.test(u)) return false;
    if (ANALYTICS_OR_BEACON_RE.test(u)) return false;
  }
  return true;
}

function redactJsonSecrets(value) {
  const seen = new WeakSet();
  const walk = (node, depth) => {
    if (node === null || node === undefined) return node;
    const t = typeof node;
    if (t === 'string') return scrubStringSecrets(node);
    if (t === 'number' || t === 'boolean') return node;
    if (t !== 'object') return String(node);
    if (depth >= MAX_REDACT_DEPTH) return '[max-depth]';
    if (seen.has(node)) return '[circular]';
    seen.add(node);
    try {
      if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1));
      const out = {};
      for (const [rawKey, val] of Object.entries(node)) {
        const key = scrubStringSecrets(rawKey);
        if (SENSITIVE_JSON_KEY_RE.test(rawKey) && val !== null && val !== undefined) {
          out[key] = '[redacted]';
        } else {
          out[key] = walk(val, depth + 1);
        }
      }
      return out;
    } finally {
      seen.delete(node);
    }
  };
  return walk(value, 0);
}

function summarizeJsonShape(parsed) {
  const sampleKeysOf = (arr) => {
    for (let i = 0; i < Math.min(arr.length, 5); i += 1) {
      const item = arr[i];
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        return Object.keys(item).slice(0, 8);
      }
    }
    return [];
  };
  if (Array.isArray(parsed)) {
    const sampleKeys = sampleKeysOf(parsed);
    return { kind: 'array', rowCount: parsed.length, ...(sampleKeys.length ? { sampleKeys } : {}) };
  }
  if (parsed && typeof parsed === 'object') {
    const allKeys = Object.keys(parsed);
    const keys = allKeys.slice(0, 12);
    const preferredNames = ['items', 'results', 'records', 'edges', 'nodes', 'rows', 'list', 'entries', 'data'];
    let best = null;
    const scan = (obj, prefix, depth) => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 2) return;
      for (const [k, v] of Object.entries(obj)) {
        const nextPath = prefix ? `${prefix}.${k}` : k;
        const prefIdx = preferredNames.indexOf(k.toLowerCase());
        const priority = prefIdx >= 0 ? preferredNames.length - prefIdx : 0;
        if (Array.isArray(v)) {
          const hasObjects = v.some((x) => x && typeof x === 'object' && !Array.isArray(x));
          const score = (hasObjects ? 1000 : 0) + priority * 10 + Math.min(v.length, 500);
          if (!best || score > best.score) best = { path: nextPath, arr: v, score };
        } else if (v && typeof v === 'object' && depth < 2) {
          scan(v, nextPath, depth + 1);
        }
      }
    };
    scan(parsed, '', 0);
    if (best) {
      const sampleKeys = sampleKeysOf(best.arr);
      return {
        kind: 'object',
        keys,
        ...(allKeys.length > keys.length ? { totalKeys: allKeys.length } : {}),
        collectionPath: best.path,
        rowCount: best.arr.length,
        ...(sampleKeys.length ? { sampleKeys } : {}),
      };
    }
    return {
      kind: 'object',
      keys,
      ...(allKeys.length > keys.length ? { totalKeys: allKeys.length } : {}),
    };
  }
  return { kind: parsed === null ? 'null' : typeof parsed };
}

function clearTabNetworkCaptures(store, reason = 'debugger_detached') {
  if (!store) return;
  store.captureEpoch = (store.captureEpoch || 0) + 1;
  store.inFlight.clear();
  store.pendingJson.clear();
  if (store.inFlightBodyFetches) store.inFlightBodyFetches.clear();
  store.capturedBodies.clear();
  store.capturedBytes = 0;
  for (const entry of store.network) {
    entry.hasJsonBody = false;
    entry.hasTextBody = false;
    entry.jsonShape = null;
    if (reason && !entry.bodyUnavailableReason) {
      entry.bodyUnavailableReason = reason;
    }
  }
}

function storeCapturedBody(store, requestId, payload) {
  const existing = store.capturedBodies.get(requestId);
  if (existing) {
    store.capturedBytes = Math.max(0, store.capturedBytes - (existing.byteLength || 0));
    store.capturedBodies.delete(requestId);
  }
  store.capturedBodies.set(requestId, payload);
  store.capturedBytes += payload.byteLength || 0;
  while (
    store.capturedBodies.size > NETWORK_CAPTURE_MAX_ENTRIES ||
    store.capturedBytes > NETWORK_CAPTURE_MAX_TOTAL_BYTES
  ) {
    const oldestKey = store.capturedBodies.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = store.capturedBodies.get(oldestKey);
    store.capturedBodies.delete(oldestKey);
    store.capturedBytes = Math.max(0, store.capturedBytes - (oldest?.byteLength || 0));
    const entry = store.networkById.get(oldestKey);
    if (entry) {
      entry.hasJsonBody = false;
      entry.hasTextBody = false;
      entry.jsonShape = null;
      entry.bodyUnavailableReason = 'evicted';
      entry.bodyUnavailableDetail = 'evicted from capture ring buffer (max 50 bodies / 4 MiB)';
    }
  }
}

function formatRemoteArg(arg) {
  if (!arg || typeof arg !== 'object') return String(arg ?? '');
  if ('value' in arg) {
    if (typeof arg.value === 'string') return arg.value;
    try {
      return JSON.stringify(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  if (typeof arg.description === 'string') return arg.description;
  if (typeof arg.unserializableValue === 'string') return arg.unserializableValue;
  return String(arg.type ?? '');
}

function getOrCreateTelemetry(tabId) {
  let store = tabTelemetry.get(tabId);
  if (!store) {
    store = {
      console: [],
      network: [],
      networkById: new Map(),
      inFlight: new Set(),
      pendingJson: new Map(),
      inFlightBodyFetches: new Map(),
      capturedBodies: new Map(),
      capturedBytes: 0,
      captureEpoch: 0,
      pageEpoch: 0,
      mainFrameId: null,
      currentLoaderId: null,
    };
    tabTelemetry.set(tabId, store);
  }
  return store;
}

function markTabNavigation(tabId, frame = {}) {
  const store = getOrCreateTelemetry(tabId);
  const frameId = typeof frame?.id === 'string' && frame.id ? frame.id : null;
  const loaderId = typeof frame?.loaderId === 'string' && frame.loaderId ? frame.loaderId : null;
  if (frameId) store.mainFrameId = frameId;
  if (!loaderId || loaderId !== store.currentLoaderId) {
    store.pageEpoch = (store.pageEpoch || 0) + 1;
    store.currentLoaderId = loaderId;
  }
  const curEpoch = store.pageEpoch || 0;
  for (const [reqId, pending] of [...store.pendingJson.entries()]) {
    const reqEpoch = typeof pending === 'number' ? pending : pending?.pageEpoch ?? 0;
    if (reqEpoch < curEpoch - 1) {
      store.pendingJson.delete(reqId);
    }
  }
  return curEpoch;
}

function recordConsole(tabId, params = {}) {
  const store = getOrCreateTelemetry(tabId);
  const args = Array.isArray(params.args) ? params.args : [];
  const text = args.map(formatRemoteArg).join(' ').slice(0, 2000);
  const frame = params.stackTrace?.callFrames?.[0];
  store.console.push({
    ts: Date.now(),
    level: String(params.type || 'log'),
    text,
    url: typeof frame?.url === 'string' ? frame.url : '',
    line: typeof frame?.lineNumber === 'number' ? frame.lineNumber + 1 : null,
  });
  if (store.console.length > TELEMETRY_MAX) {
    store.console = store.console.slice(store.console.length - TELEMETRY_MAX);
  }
}

function extractSafeHeadersMeta(headers) {
  let contentType = '';
  const csrfHeaderNames = [];
  const seenCsrf = new Set();
  if (headers && typeof headers === 'object') {
    for (const [rawKey, rawVal] of Object.entries(headers)) {
      const key = String(rawKey || '').trim();
      if (!key) continue;
      const lower = key.toLowerCase();
      if (lower === 'content-type' && !contentType && typeof rawVal === 'string') {
        contentType = rawVal.split(';')[0].trim().slice(0, 120);
      }
      if (CSRF_HEADER_NAME_RE.test(lower) && !seenCsrf.has(lower)) {
        seenCsrf.add(lower);
        csrfHeaderNames.push(key);
      }
    }
  }
  return { contentType, csrfHeaderNames };
}

function extractGraphqlOperationName(rawUrl, postData) {
  const urlStr = String(rawUrl || '');
  const isGraphqlUrl = GRAPHQL_URL_RE.test(urlStr);
  if (typeof postData === 'string' && postData.length > 0 && postData.length <= 65536) {
    if (isGraphqlUrl || postData.includes('operationName')) {
      try {
        const parsed = JSON.parse(postData);
        if (parsed && typeof parsed === 'object' && typeof parsed.operationName === 'string') {
          const op = parsed.operationName.trim();
          if (GRAPHQL_OP_NAME_RE.test(op)) return op;
        }
      } catch {
        const match = /"operationName"\s*:\s*"([a-zA-Z0-9_.-]{1,80})"/.exec(postData);
        if (match && GRAPHQL_OP_NAME_RE.test(match[1])) return match[1];
      }
    }
  }
  if (isGraphqlUrl && typeof URL === 'function') {
    try {
      const parsedUrl = new URL(urlStr);
      const op = String(parsedUrl.searchParams.get('operationName') || '').trim();
      if (GRAPHQL_OP_NAME_RE.test(op)) return op;
    } catch {}
  }
  return null;
}

function recordNetworkRequest(tabId, params = {}, sessionId = null) {
  const requestId = String(params.requestId ?? '');
  if (!requestId) return;
  const store = getOrCreateTelemetry(tabId);
  const rawUrl = String(params.request?.url || '');
  const cleanUrl = sanitizeUrl(rawUrl);
  const reqType = String(params.type || '');
  const { contentType, csrfHeaderNames } = extractSafeHeadersMeta(params.request?.headers);
  const graphqlOperation = extractGraphqlOperationName(rawUrl, params.request?.postData);
  const isDocument = reqType.toLowerCase() === 'document';
  const isRedirect = Boolean(params.redirectResponse) || store.networkById.has(requestId);
  const frameId = typeof params.frameId === 'string' && params.frameId ? params.frameId : null;
  const initiatorType = String(params.initiator?.type || '').toLowerCase();
  const isLikelySubframe =
    Boolean(sessionId) ||
    initiatorType === 'parser' ||
    initiatorType === 'script' ||
    (typeof params.documentURL === 'string' &&
      params.documentURL &&
      rawUrl &&
      params.documentURL !== rawUrl);
  const isMainFrame = store.mainFrameId
    ? (!frameId || frameId === store.mainFrameId) && !sessionId
    : !isLikelySubframe;
  if (isDocument && !isRedirect && isMainFrame) {
    if (!store.mainFrameId && frameId && (!initiatorType || initiatorType === 'other')) {
      store.mainFrameId = frameId;
    }
    const loaderId =
      typeof params.loaderId === 'string' && params.loaderId ? params.loaderId : requestId;
    if (loaderId !== store.currentLoaderId) {
      store.pageEpoch = (store.pageEpoch || 0) + 1;
      store.currentLoaderId = loaderId;
    }
  }
  const existing = store.networkById.get(requestId);
  const entry = {
    requestId,
    ts: Date.now(),
    pageEpoch: existing?.pageEpoch ?? (store.pageEpoch || 0),
    method: String(params.request?.method || 'GET'),
    url: cleanUrl,
    type: reqType,
    status: null,
    statusText: '',
    mimeType: '',
    contentType: contentType || existing?.contentType || '',
    responseContentType: existing?.responseContentType || '',
    ...(sessionId ? { sessionId } : existing?.sessionId ? { sessionId: existing.sessionId } : {}),
    ...(csrfHeaderNames.length > 0 ? { csrfHeaderNames } : existing?.csrfHeaderNames ? { csrfHeaderNames: existing.csrfHeaderNames } : {}),
    ...(graphqlOperation ? { graphqlOperation } : existing?.graphqlOperation ? { graphqlOperation: existing.graphqlOperation } : {}),
    ok: null,
    failed: false,
    finished: false,
    errorText: '',
    hasJsonBody: false,
    hasTextBody: false,
    jsonShape: null,
    bodyUnavailableReason: null,
    bodyUnavailableDetail: '',
  };
  if (existing) {
    Object.assign(existing, entry);
  } else {
    store.network.push(entry);
    store.networkById.set(requestId, entry);
    while (store.network.length > TELEMETRY_MAX) {
      const dropped = store.network.shift();
      if (dropped) {
        store.networkById.delete(dropped.requestId);
        const droppedBody = store.capturedBodies.get(dropped.requestId);
        if (droppedBody) {
          store.capturedBodies.delete(dropped.requestId);
          store.capturedBytes = Math.max(0, store.capturedBytes - (droppedBody.byteLength || 0));
        }
      }
    }
  }
  if (isInFlightTrackable(reqType, rawUrl)) {
    store.inFlight.add(requestId);
    postNative({
      event: 'net_activity',
      tabId,
      phase: 'start',
      requestId,
      method: entry.method,
      type: reqType,
      url: cleanUrl,
      ...(entry.contentType ? { contentType: entry.contentType } : {}),
      ...(Array.isArray(entry.csrfHeaderNames) && entry.csrfHeaderNames.length > 0
        ? { csrfHeaderNames: entry.csrfHeaderNames }
        : {}),
      ...(entry.graphqlOperation ? { graphqlOperation: entry.graphqlOperation } : {}),
    });
  }
}

function recordNetworkResponse(tabId, params = {}, sessionId = null) {
  const requestId = String(params.requestId ?? '');
  const response = params.response || {};
  const store = getOrCreateTelemetry(tabId);
  const rawUrl = String(response.url || '');
  let entry = store.networkById.get(requestId);
  if (!entry) {
    entry = {
      requestId,
      ts: Date.now(),
      pageEpoch: store.pageEpoch || 0,
      method: 'GET',
      url: sanitizeUrl(rawUrl),
      type: String(params.type || ''),
      status: null,
      statusText: '',
      mimeType: '',
      contentType: '',
      responseContentType: '',
      ...(sessionId ? { sessionId } : {}),
      ok: null,
      failed: false,
      finished: false,
      errorText: '',
      hasJsonBody: false,
      hasTextBody: false,
      jsonShape: null,
      bodyUnavailableReason: null,
      bodyUnavailableDetail: '',
    };
    store.network.push(entry);
    if (requestId) store.networkById.set(requestId, entry);
    while (store.network.length > TELEMETRY_MAX) {
      const dropped = store.network.shift();
      if (dropped) {
        store.networkById.delete(dropped.requestId);
        const droppedBody = store.capturedBodies.get(dropped.requestId);
        if (droppedBody) {
          store.capturedBodies.delete(dropped.requestId);
          store.capturedBytes = Math.max(0, store.capturedBytes - (droppedBody.byteLength || 0));
        }
      }
    }
  }
  const status = typeof response.status === 'number' ? response.status : null;
  entry.status = status;
  entry.statusText = String(response.statusText || '');
  entry.mimeType = String(response.mimeType || '');
  if (!entry.type && typeof params.type === 'string' && params.type) {
    entry.type = params.type;
  }
  if (sessionId && !entry.sessionId) {
    entry.sessionId = sessionId;
  }
  const respHeadersMeta = extractSafeHeadersMeta(response.headers);
  if (respHeadersMeta.contentType) {
    entry.responseContentType = respHeadersMeta.contentType;
    if (!entry.contentType) entry.contentType = respHeadersMeta.contentType;
  }
  if (respHeadersMeta.csrfHeaderNames.length > 0) {
    const merged = new Set(Array.isArray(entry.csrfHeaderNames) ? entry.csrfHeaderNames : []);
    for (const h of respHeadersMeta.csrfHeaderNames) merged.add(h);
    entry.csrfHeaderNames = [...merged];
  }
  if (status !== null) {
    entry.ok = status < 400;
    entry.failed = status >= 400;
  }
  if (requestId) {
    const elig = classifyBodyCaptureEligibility({
      mimeType: entry.mimeType,
      contentType: entry.responseContentType,
      url: rawUrl || entry.url,
      type: entry.type || params.type,
      status: entry.status,
    });
    if (elig.capturable) {
      entry.bodyUnavailableReason = null;
      entry.bodyUnavailableDetail = '';
      store.pendingJson.set(requestId, {
        pageEpoch: entry.pageEpoch ?? (store.pageEpoch || 0),
        kind: elig.kind,
        sessionId: entry.sessionId || sessionId || null,
      });
      while (store.pendingJson.size > 200) {
        const oldest = store.pendingJson.keys().next().value;
        if (oldest === undefined) break;
        store.pendingJson.delete(oldest);
      }
    } else if (elig.reason) {
      entry.bodyUnavailableReason = elig.reason;
      entry.bodyUnavailableDetail = '';
    }
  }
}

function classifyCdpBodyError(error) {
  const msg = String(error?.message || error || '').trim();
  const clean = scrubStringSecrets(msg).slice(0, 180);
  if (/no resource with given identifier|no data found for resource|resource.*evicted/i.test(msg)) {
    return { reason: 'evicted_or_pre_attach', detail: clean };
  }
  if (/detach|target closed|not attached/i.test(msg)) {
    return { reason: 'debugger_detached', detail: clean };
  }
  return { reason: 'cdp_unavailable', detail: clean };
}

function fetchAndStoreResponseBody(tabId, store, requestId, { reqPageEpoch, kind = 'json', sessionId = null } = {}) {
  const existing = store.inFlightBodyFetches.get(requestId);
  if (existing) return existing;
  const entry = store.networkById.get(requestId);
  if (!attachedTabs.has(tabId)) {
    if (entry && !entry.bodyUnavailableReason) {
      entry.bodyUnavailableReason = 'debugger_detached';
      entry.bodyUnavailableDetail = 'debugger not attached when response finished';
    }
    return Promise.resolve();
  }
  const epoch = store.captureEpoch || 0;
  const target = sessionId ? { tabId, sessionId } : { tabId };
  const fetchPromise = Promise.resolve(
    chrome.debugger.sendCommand(target, 'Network.getResponseBody', { requestId })
  )
    .then((res) => {
      const liveEntry = store.networkById.get(requestId);
      if (tabTelemetry.get(tabId) !== store || (store.captureEpoch || 0) !== epoch || !attachedTabs.has(tabId)) {
        if (liveEntry && !liveEntry.hasJsonBody && !liveEntry.hasTextBody) {
          liveEntry.bodyUnavailableReason = 'debugger_detached';
        }
        return;
      }
      if (typeof res?.body !== 'string' || res.body.length === 0) {
        if (liveEntry && !liveEntry.hasJsonBody && !liveEntry.hasTextBody) {
          liveEntry.bodyUnavailableReason = 'empty';
          liveEntry.bodyUnavailableDetail = '';
        }
        return;
      }
      let text = res.body;
      if (res.base64Encoded === true) {
        const estBytes = Math.ceil(text.length * 0.75);
        if (estBytes > NETWORK_CAPTURE_MAX_BODY_BYTES * 1.15) {
          if (liveEntry) {
            liveEntry.bodyUnavailableReason = 'body_too_large';
            liveEntry.bodyUnavailableDetail = `~${Math.round(estBytes / 1024)} KiB`;
          }
          return;
        }
        text = decodeBase64Utf8(text);
      }
      const rawBytes = utf8ByteLength(text);
      if (!text) {
        if (liveEntry) {
          liveEntry.bodyUnavailableReason = 'empty';
        }
        return;
      }
      if (rawBytes > NETWORK_CAPTURE_MAX_BODY_BYTES) {
        if (liveEntry) {
          liveEntry.bodyUnavailableReason = 'body_too_large';
          liveEntry.bodyUnavailableDetail = `${Math.round(rawBytes / 1024)} KiB`;
        }
        return;
      }
      let cleaned = text.trim();
      if (cleaned.startsWith(")]}'")) {
        const nl = cleaned.indexOf('\n');
        cleaned = nl !== -1 ? cleaned.slice(nl + 1).trim() : cleaned.slice(4).replace(/^,/, '').trim();
      }
      let parsedRaw;
      let parsedAsJson = false;
      if (cleaned) {
        const first = cleaned[0];
        const looksJson =
          first === '{' ||
          first === '[' ||
          first === '"' ||
          first === '-' ||
          (first >= '0' && first <= '9') ||
          cleaned === 'true' ||
          cleaned === 'false' ||
          cleaned === 'null';
        if (looksJson) {
          try {
            parsedRaw = JSON.parse(cleaned);
            parsedAsJson = true;
          } catch {
            parsedAsJson = false;
          }
        }
      }
      if (parsedAsJson) {
        const scrubbed = redactJsonSecrets(parsedRaw);
        let scrubbedJson;
        try {
          scrubbedJson = JSON.stringify(scrubbed);
        } catch {
          if (liveEntry) liveEntry.bodyUnavailableReason = 'invalid_json';
          return;
        }
        const byteLength = utf8ByteLength(scrubbedJson);
        if (byteLength > NETWORK_CAPTURE_MAX_BODY_BYTES) {
          if (liveEntry) {
            liveEntry.bodyUnavailableReason = 'body_too_large';
            liveEntry.bodyUnavailableDetail = `${Math.round(byteLength / 1024)} KiB`;
          }
          return;
        }
        const shape = summarizeJsonShape(scrubbed);
        storeCapturedBody(store, requestId, { kind: 'json', body: scrubbed, shape, byteLength });
        if (liveEntry) {
          liveEntry.hasJsonBody = true;
          liveEntry.hasTextBody = false;
          liveEntry.jsonShape = shape;
          liveEntry.byteLength = byteLength;
          liveEntry.bodyUnavailableReason = null;
          liveEntry.bodyUnavailableDetail = '';
        }
        return;
      }
      // Fallback: store scrubbed plain-text body for non-binary Fetch/XHR text responses.
      const resType = String(liveEntry?.type || '').toLowerCase();
      const isFetchOrXhr = !resType || resType === 'fetch' || resType === 'xhr';
      if ((kind === 'text' || isFetchOrXhr) && !text.includes('\u0000')) {
        const scrubbedText = scrubStringSecrets(text);
        const byteLength = utf8ByteLength(scrubbedText);
        if (byteLength > NETWORK_CAPTURE_MAX_BODY_BYTES) {
          if (liveEntry) {
            liveEntry.bodyUnavailableReason = 'body_too_large';
            liveEntry.bodyUnavailableDetail = `${Math.round(byteLength / 1024)} KiB`;
          }
          return;
        }
        storeCapturedBody(store, requestId, { kind: 'text', textBody: scrubbedText, byteLength });
        if (liveEntry) {
          liveEntry.hasJsonBody = false;
          liveEntry.hasTextBody = true;
          liveEntry.jsonShape = null;
          liveEntry.byteLength = byteLength;
          liveEntry.bodyUnavailableReason = null;
          liveEntry.bodyUnavailableDetail = '';
        }
        return;
      }
      if (liveEntry) {
        liveEntry.bodyUnavailableReason = text.includes('\u0000') ? 'binary_or_non_text' : 'non_json';
      }
    })
    .catch((err) => {
      const liveEntry = store.networkById.get(requestId);
      if (liveEntry && !liveEntry.hasJsonBody && !liveEntry.hasTextBody) {
        const diag = classifyCdpBodyError(err);
        liveEntry.bodyUnavailableReason =
          diag.reason === 'evicted_or_pre_attach' &&
          typeof reqPageEpoch === 'number' &&
          (store.pageEpoch || 0) !== reqPageEpoch
            ? 'page_navigated'
            : diag.reason;
        liveEntry.bodyUnavailableDetail = diag.detail;
      }
    })
    .finally(() => {
      if (store.inFlightBodyFetches.get(requestId) === fetchPromise) {
        store.inFlightBodyFetches.delete(requestId);
      }
    });
  store.inFlightBodyFetches.set(requestId, fetchPromise);
  return fetchPromise;
}

function recordNetworkFinished(tabId, params = {}, sessionId = null) {
  const requestId = String(params.requestId ?? '');
  if (!requestId) return;
  const store = tabTelemetry.get(tabId);
  if (!store) return;
  const entry = store.networkById.get(requestId);
  if (entry) entry.finished = true;
  if (store.inFlight.delete(requestId)) {
    postNative({
      event: 'net_activity',
      tabId,
      phase: 'end',
      requestId,
      ...(entry?.method ? { method: entry.method } : {}),
      ...(entry?.url ? { url: entry.url } : {}),
      ...(typeof entry?.status === 'number' ? { status: entry.status } : {}),
      ...(entry?.mimeType ? { mimeType: entry.mimeType } : {}),
    });
  }
  const pending = store.pendingJson.get(requestId);
  if (pending === undefined) return;
  store.pendingJson.delete(requestId);
  const reqPageEpoch = typeof pending === 'number' ? pending : pending.pageEpoch;
  const kind = typeof pending === 'object' && pending ? pending.kind : 'json';
  const reqSessionId = (typeof pending === 'object' && pending?.sessionId) || entry?.sessionId || sessionId || null;
  const encodedLen = Number(params.encodedDataLength);
  if (Number.isFinite(encodedLen) && encodedLen > NETWORK_CAPTURE_MAX_BODY_BYTES) {
    if (entry) {
      entry.bodyUnavailableReason = 'body_too_large';
      entry.bodyUnavailableDetail = `encoded ${Math.round(encodedLen / 1024)} KiB`;
    }
    return;
  }
  void fetchAndStoreResponseBody(tabId, store, requestId, {
    reqPageEpoch,
    kind,
    sessionId: reqSessionId,
  });
}

function recordNetworkFailed(tabId, params = {}) {
  const requestId = String(params.requestId ?? '');
  const store = tabTelemetry.get(tabId);
  if (!store) return;
  if (requestId && store.inFlight.delete(requestId)) {
    postNative({ event: 'net_activity', tabId, phase: 'end', requestId });
  }
  if (requestId) store.pendingJson.delete(requestId);
  const entry = store.networkById.get(requestId);
  if (!entry) return;
  entry.failed = true;
  entry.finished = true;
  entry.ok = false;
  entry.errorText = String(params.errorText || (params.canceled ? 'canceled' : 'failed'));
  if (!entry.bodyUnavailableReason) {
    entry.bodyUnavailableReason = 'failed';
    entry.bodyUnavailableDetail = entry.errorText;
  }
}

// Tracks in-flight agent open_tab calls so premature chrome.tabs.onCreated /
// onUpdated events cannot register the tab as a user tab before open_tab tags it.
let pendingAgentOpens = 0;
const deferredCreatedTabs = new Map(); // tabId -> chrome.tabs.Tab

let profileId = null;
let port = null;
let connected = false; // Only true after Durango Code sends authenticated hello_ack.
let reconnectTimer = null;
let reconnectDelayMs = 1000;
const RECONNECT_INITIAL_MS = 1000;
const RECONNECT_MAX_MS = 30000;

// Direct localhost WebSocket transport (high-throughput data channel, no 1 MiB cap).
let ws = null;
let wsReady = false;
let wsConfig = null; // { port, token }
let wsReconnectTimer = null;
let wsReconnectAttempts = 0;
const WS_MAX_RECONNECT_ATTEMPTS = 8;

const storageArea = () => chrome.storage.session || chrome.storage.local;

async function ensureProfileId() {
  if (profileId) return profileId;
  try {
    const data = await chrome.storage.local.get(PROFILE_ID_KEY);
    if (typeof data?.[PROFILE_ID_KEY] === 'string' && data[PROFILE_ID_KEY].trim()) {
      profileId = data[PROFILE_ID_KEY].trim();
      return profileId;
    }
  } catch {}
  const generated =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `prof-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  profileId = generated;
  try {
    await chrome.storage.local.set({ [PROFILE_ID_KEY]: profileId });
  } catch {}
  return profileId;
}

async function getLiveAgentWindowId() {
  if (typeof agentWindowId !== 'number') return null;
  if (typeof chrome.windows?.get !== 'function') return null;
  try {
    const win = await chrome.windows.get(agentWindowId);
    if (win && typeof win.id === 'number') return win.id;
  } catch {}
  agentWindowId = null;
  void saveState();
  return null;
}

async function isUserControllingActiveTabInWindow(windowId) {
  if (typeof windowId !== 'number') return false;
  try {
    const winTabs = await chrome.tabs.query({ windowId });
    const activeTab = winTabs.find((t) => t.windowId === windowId && t.active === true);
    if (!activeTab) return false;
    const meta = trackedTabs.get(activeTab.id);
    if (!meta || !meta.agentOwned || meta.controller === 'user') {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function clearAgentWindowIfEmpty() {
  if (agentWindowId === null) return false;
  const targetWinId = agentWindowId;
  try {
    const winTabs = await chrome.tabs.query({ windowId: targetWinId });
    const hasAgentTabInWindow = winTabs.some((t) => {
      if (typeof t.windowId === 'number' && t.windowId !== targetWinId) return false;
      const meta = trackedTabs.get(t.id);
      return Boolean(meta && meta.agentOwned);
    });
    if (!hasAgentTabInWindow && agentWindowId === targetWinId) {
      agentWindowId = null;
      return true;
    }
    return false;
  } catch {
    for (const meta of trackedTabs.values()) {
      if (meta.agentOwned) return false;
    }
    if (agentWindowId === targetWinId) {
      agentWindowId = null;
      return true;
    }
    return false;
  }
}

async function loadState() {
  await ensureProfileId();
  try {
    const data = await storageArea().get(STORAGE_KEY);
    const saved = data && data[STORAGE_KEY];
    if (saved && typeof saved === 'object') {
      trackedTabs.clear();
      for (const [key, value] of Object.entries(saved)) {
        const tabId = Number(key);
        if (Number.isInteger(tabId) && value && typeof value === 'object') {
          trackedTabs.set(tabId, {
            agentOwned: value.agentOwned === true,
            sharedByUser: value.sharedByUser === true,
            controller: value.controller === 'agent' ? 'agent' : 'user',
            ...(typeof value.ownerKey === 'string' ? { ownerKey: value.ownerKey } : {}),
            ...(typeof value.threadId === 'string' ? { threadId: value.threadId } : {}),
            ...(typeof value.agentId === 'string' ? { agentId: value.agentId } : {}),
            ...(typeof value.projectPath === 'string' ? { projectPath: value.projectPath } : {}),
            ...(typeof value.openerTabId === 'number' ? { openerTabId: value.openerTabId } : {}),
          });
        }
      }
    }
    const winData = await storageArea().get(AGENT_WINDOW_STORAGE_KEY);
    const savedWinId = winData && winData[AGENT_WINDOW_STORAGE_KEY];
    agentWindowId = typeof savedWinId === 'number' && Number.isInteger(savedWinId) ? savedWinId : null;
  } catch {
    // Storage unavailable; keep in-memory map.
  }
  // Prune any tabIds that no longer exist and validate persisted agentWindowId.
  try {
    const open = await chrome.tabs.query({});
    const openIds = new Set(open.map((t) => t.id));
    let changed = false;
    for (const tabId of [...trackedTabs.keys()]) {
      if (!openIds.has(tabId)) {
        trackedTabs.delete(tabId);
        changed = true;
      }
    }
    if (agentWindowId !== null) {
      if (typeof chrome.windows?.get === 'function') {
        try {
          await chrome.windows.get(agentWindowId);
        } catch {
          agentWindowId = null;
          changed = true;
        }
      }
      if (await clearAgentWindowIfEmpty()) changed = true;
    }
    if (changed) await saveState();
  } catch {}
  updateBadge();
}

async function saveState() {
  const serialized = {};
  for (const [tabId, meta] of trackedTabs.entries()) {
    serialized[String(tabId)] = meta;
  }
  try {
    await storageArea().set({
      [STORAGE_KEY]: serialized,
      [AGENT_WINDOW_STORAGE_KEY]: agentWindowId,
    });
  } catch {}
  updateBadge();
}

function updateBadge() {
  if (recordingState) {
    try {
      chrome.action.setBadgeText({ text: 'REC' });
      chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
    } catch {}
    return;
  }
  let activeCount = 0;
  for (const meta of trackedTabs.values()) {
    if (meta.agentOwned || meta.sharedByUser) activeCount += 1;
  }
  try {
    if (activeCount > 0) {
      chrome.action.setBadgeText({ text: String(activeCount) });
      chrome.action.setBadgeBackgroundColor({ color: connected ? '#3b82f6' : '#64748b' });
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  } catch {}
}

function serializeTab(tab) {
  const meta = trackedTabs.get(tab.id);
  const agentOwned = meta?.agentOwned === true;
  const sharedByUser = meta?.sharedByUser === true;
  const controller = meta ? meta.controller : 'user';
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    inAgentWindow: Boolean(agentWindowId !== null && tab.windowId === agentWindowId),
    url: tab.url || tab.pendingUrl || 'about:blank',
    title: tab.title || '',
    active: tab.active === true,
    loading: tab.status === 'loading',
    agentOwned,
    controller,
    sharedByUser,
    ...(meta?.ownerKey ? { ownerKey: meta.ownerKey } : {}),
    ...(meta?.threadId ? { threadId: meta.threadId } : {}),
    ...(meta?.agentId ? { agentId: meta.agentId } : {}),
    ...(meta?.projectPath ? { projectPath: meta.projectPath } : {}),
    ...(typeof meta?.openerTabId === 'number' ? { openerTabId: meta.openerTabId } : {}),
  };
}

function closeWs({ clearConfig = false } = {}) {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  wsReady = false;
  if (clearConfig) {
    wsConfig = null;
    wsReconnectAttempts = 0;
  }
  const oldWs = ws;
  ws = null;
  if (oldWs) {
    try {
      oldWs.close();
    } catch {}
  }
}

function scheduleWsReconnect() {
  if (!connected || !wsConfig || wsReconnectTimer) return;
  if (wsReconnectAttempts >= WS_MAX_RECONNECT_ATTEMPTS) return;
  const delay = Math.min(10000, 500 * Math.pow(2, wsReconnectAttempts));
  wsReconnectAttempts += 1;
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    if (connected && wsConfig) {
      connectWs(wsConfig.port, wsConfig.token);
    }
  }, delay);
}

function connectWs(wsPort, wsToken) {
  if (typeof WebSocket !== 'function') return;
  if (!Number.isInteger(wsPort) || wsPort <= 0 || wsPort > 65535) return;
  if (typeof wsToken !== 'string' || !wsToken) return;
  closeWs({ clearConfig: false });
  wsConfig = { port: wsPort, token: wsToken };
  let socket;
  try {
    socket = new WebSocket(`ws://127.0.0.1:${wsPort}`);
  } catch {
    scheduleWsReconnect();
    return;
  }
  ws = socket;

  const onOpen = () => {
    if (ws !== socket) return;
    try {
      socket.send(
        JSON.stringify({
          event: 'ws_auth',
          token: wsToken,
          extensionId: chrome.runtime.id,
          profileId,
        })
      );
    } catch {
      closeWs({ clearConfig: false });
      scheduleWsReconnect();
    }
  };

  const onMessage = (event) => {
    if (ws !== socket) return;
    let message;
    try {
      message = JSON.parse(String(event?.data ?? ''));
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.event === 'ws_auth_ack') {
      if (message.ok === true) {
        wsReady = true;
        wsReconnectAttempts = 0;
      } else {
        closeWs({ clearConfig: true });
      }
      return;
    }
    if (message.event === 'recorded_playbook_ack') {
      handleRecordedPlaybookAck(message);
      return;
    }
    void handleIncomingRpc(message);
  };

  const onClose = () => {
    if (ws !== socket) return;
    ws = null;
    wsReady = false;
    if (connected && wsConfig) {
      scheduleWsReconnect();
    }
  };

  if (typeof socket.addEventListener === 'function') {
    socket.addEventListener('open', onOpen);
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    socket.addEventListener('error', () => {
      if (ws === socket) wsReady = false;
    });
  } else {
    socket.onopen = onOpen;
    socket.onmessage = onMessage;
    socket.onclose = onClose;
    socket.onerror = () => {
      if (ws === socket) wsReady = false;
    };
  }
}

function postRaw(message, { preferWs = true } = {}) {
  if (preferWs && wsReady && ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      closeWs({ clearConfig: false });
      scheduleWsReconnect();
    }
  }
  if (!port) return false;
  try {
    port.postMessage(message);
    return true;
  } catch {
    handleDisconnect();
    return false;
  }
}

function postNative(message) {
  if (!connected) return false;
  if (!port && !(wsReady && ws && ws.readyState === 1)) return false;
  return postRaw(message, { preferWs: true });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(RECONNECT_MAX_MS, reconnectDelayMs * 2);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectNative();
  }, delay);
}

function detachAllDebuggers() {
  for (const tabId of [...attachedTabs]) {
    void detachDebugger(tabId);
  }
}

function handleDisconnect({ resetBackoff = false } = {}) {
  const wasConnected = connected;
  connected = false;
  closeWs({ clearConfig: true });
  const oldPort = port;
  port = null;
  if (oldPort) {
    try {
      oldPort.disconnect();
    } catch {}
  }
  detachAllDebuggers();
  recordingState = null;
  for (const [reqId, pending] of [...pendingPlaybookAcks.entries()]) {
    clearTimeout(pending.timer);
    pendingPlaybookAcks.delete(reqId);
    pending.resolve({ ok: false, error: 'Disconnected from Durango Code.' });
  }
  updateBadge();
  // Only reset backoff when a previously acknowledged connection drops.
  // Failed attempts (Durango Code closed / rejected) keep doubling up to 30s.
  if (wasConnected || resetBackoff) {
    reconnectDelayMs = RECONNECT_INITIAL_MS;
  }
  scheduleReconnect();
}

async function sendHello(targetPort) {
  try {
    const id = await ensureProfileId();
    const tabs = await chrome.tabs.query({});
    if (port !== targetPort) return;
    postRaw(
      {
        event: 'hello',
        version: chrome.runtime.getManifest().version,
        extensionId: chrome.runtime.id,
        profileId: id,
        tabs: tabs.map(serializeTab),
      },
      { preferWs: false }
    );
  } catch {}
}

function connectNative() {
  if (port) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    const nextPort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    port = nextPort;
    // Do NOT mark connected or reset reconnectDelayMs here — wait until
    // Durango Code acknowledges with an authenticated `hello_ack`.
    updateBadge();

    nextPort.onMessage.addListener((message) => {
      void handleNativeMessage(message, nextPort);
    });
    nextPort.onDisconnect.addListener(() => {
      // Access lastError so Chrome does not log an unchecked runtime.lastError.
      void chrome.runtime.lastError;
      if (port === nextPort) handleDisconnect();
    });

    void sendHello(nextPort);
  } catch {
    handleDisconnect();
  }
}

// ---- Tab group management --------------------------------------------------

async function addToDurangoGroup(tab) {
  if (!chrome.tabGroups || typeof chrome.tabs.group !== 'function') return;
  try {
    const existing = await chrome.tabGroups.query({
      windowId: tab.windowId,
      title: TAB_GROUP_TITLE,
    });
    if (existing && existing.length > 0) {
      await chrome.tabs.group({ groupId: existing[0].id, tabIds: [tab.id] });
      return;
    }
    const groupOpts = { tabIds: [tab.id] };
    if (typeof tab.windowId === 'number') {
      groupOpts.createProperties = { windowId: tab.windowId };
    }
    const groupId = await chrome.tabs.group(groupOpts);
    await chrome.tabGroups.update(groupId, {
      title: TAB_GROUP_TITLE,
      color: TAB_GROUP_COLOR,
    });
  } catch {
    // Tab groups may be unsupported in some Chromium forks or window types.
  }
}

// ---- Debugger management ---------------------------------------------------

async function ensureDebuggerAttached(tabId) {
  if (attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    attachedTabs.add(tabId);
  } catch (error) {
    const msg = String(error?.message || error || '');
    if (/already attached/i.test(msg)) {
      attachedTabs.add(tabId);
      return;
    }
    throw new Error(`Could not attach debugger to Chrome tab ${tabId}: ${msg}`);
  }
}

async function detachDebugger(tabId) {
  tempAttachCount.delete(tabId);
  const store = tabTelemetry.get(tabId);
  if (store) clearTabNetworkCaptures(store);
  if (!attachedTabs.has(tabId)) return;
  attachedTabs.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
}

// ---- In-memory Take Over / Revoke grant enforcement ------------------------

function assertMutatingGrant(tabId, actionName = 'action') {
  const meta = trackedTabs.get(tabId);
  if (!meta || (!meta.agentOwned && !meta.sharedByUser)) {
    throw new Error(
      `Tab ${tabId} belongs to the user in Chrome. Ask them to click "Let agent use this tab" in the Durango Chrome extension popup to allow ${actionName}.`
    );
  }
  if (meta.controller === 'user') {
    throw new Error(`The user is controlling tab ${tabId}; ${actionName} refused.`);
  }
}

function clearFocusEmulationBestEffort(tabId) {
  if (!attachedTabs.has(tabId)) return;
  try {
    Promise.resolve(
      chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: false })
    ).catch(() => {});
  } catch {}
}

function stopActiveAgentSideEffectsBestEffort(tabId) {
  if (!attachedTabs.has(tabId)) return;
  try {
    Promise.resolve(chrome.debugger.sendCommand({ tabId }, 'Page.stopScreencast', {})).catch(() => {});
  } catch {}
  try {
    Promise.resolve(chrome.debugger.sendCommand({ tabId }, 'Network.setBlockedURLs', { urls: [] })).catch(() => {});
  } catch {}
}

function applyControllerChangeSync(tabId, controller) {
  const existing = trackedTabs.get(tabId);
  if (!existing || (!existing.agentOwned && !existing.sharedByUser)) {
    throw new Error(`Tab ${tabId} is not an agent or shared tab.`);
  }
  const next = controller === 'user' ? 'user' : 'agent';
  existing.controller = next;
  if (next === 'user') {
    clearFocusEmulationBestEffort(tabId);
    stopActiveAgentSideEffectsBestEffort(tabId);
  }
  // Notify Electron synchronously BEFORE awaiting storage so in-flight RPCs
  // see the Take Over immediately on both sides.
  postNative({ event: 'tab_controller_changed', tabId, controller: next });
  updateBadge();
  return next;
}

function applyShareChangeSync(tabId, shared) {
  const existing = trackedTabs.get(tabId);
  if (existing?.agentOwned) {
    const controller = shared ? 'agent' : 'user';
    existing.controller = controller;
    if (controller === 'user') {
      clearFocusEmulationBestEffort(tabId);
      stopActiveAgentSideEffectsBestEffort(tabId);
    }
    postNative({ event: 'tab_controller_changed', tabId, controller });
    updateBadge();
    return { tabId, sharedByUser: false, controller, shouldDetach: false };
  }
  const controller = shared ? 'agent' : 'user';
  if (shared) {
    trackedTabs.set(tabId, { agentOwned: false, sharedByUser: true, controller: 'agent' });
  } else {
    trackedTabs.delete(tabId);
    clearFocusEmulationBestEffort(tabId);
    stopActiveAgentSideEffectsBestEffort(tabId);
  }
  postNative({
    event: 'tab_shared_changed',
    tabId,
    sharedByUser: shared,
    controller,
  });
  updateBadge();
  return { tabId, sharedByUser: shared, controller, shouldDetach: !shared };
}

function cookieMatchesHostname(cookie, targetHost) {
  const rawDomain = String(cookie?.domain || '')
    .trim()
    .toLowerCase()
    .replace(/^\./, '');
  if (!rawDomain || !targetHost) return false;
  return targetHost === rawDomain || targetHost.endsWith(`.${rawDomain}`);
}

// ---- RPC handlers ----------------------------------------------------------

async function handleRpc(method, params = {}, { fromPopup = false } = {}) {
  switch (method) {
    case 'ping':
      return { ok: true, version: chrome.runtime.getManifest().version, extensionId: chrome.runtime.id, profileId };

    case 'list_tabs': {
      const tabs = await chrome.tabs.query({});
      return { tabs: tabs.map(serializeTab) };
    }

    case 'open_tab': {
      const url = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : 'about:blank';
      const tabMeta = {
        agentOwned: true,
        sharedByUser: false,
        controller: 'agent',
        ...(typeof params.ownerKey === 'string' && params.ownerKey ? { ownerKey: params.ownerKey } : {}),
        ...(typeof params.threadId === 'string' && params.threadId ? { threadId: params.threadId } : {}),
        ...(typeof params.agentId === 'string' && params.agentId ? { agentId: params.agentId } : {}),
        ...(typeof params.projectPath === 'string' && params.projectPath ? { projectPath: params.projectPath } : {}),
      };
      pendingAgentOpens += 1;
      let createdTabId = null;
      try {
        let tab = null;
        // Wait if another concurrent open_tab is creating the initial dedicated agent window.
        while (agentWindowInitPromise) {
          await agentWindowInitPromise.catch(() => {});
        }
        let liveWindowId = await getLiveAgentWindowId();
        if (liveWindowId !== null) {
          const userActive = await isUserControllingActiveTabInWindow(liveWindowId);
          try {
            tab = await chrome.tabs.create({ windowId: liveWindowId, url, active: !userActive });
          } catch {
            if (agentWindowId === liveWindowId) agentWindowId = null;
          }
        }
        // Re-check after await in case a sibling open_tab started creating the window concurrently.
        if (!tab && agentWindowInitPromise) {
          await agentWindowInitPromise.catch(() => {});
          liveWindowId = await getLiveAgentWindowId();
          if (liveWindowId !== null) {
            const userActive = await isUserControllingActiveTabInWindow(liveWindowId);
            try {
              tab = await chrome.tabs.create({ windowId: liveWindowId, url, active: !userActive });
            } catch {
              if (agentWindowId === liveWindowId) agentWindowId = null;
            }
          }
        }
        if (!tab && typeof chrome.windows?.create === 'function') {
          let initTab = null;
          const initPromise = (async () => {
            try {
              const win = await chrome.windows.create({
                url,
                focused: false,
                type: 'normal',
                width: 1440,
                height: 900,
              });
              if (win && typeof win.id === 'number') {
                agentWindowId = win.id;
                if (Array.isArray(win.tabs) && win.tabs[0]) {
                  initTab = win.tabs[0];
                } else {
                  const winTabs = await chrome.tabs.query({ windowId: win.id }).catch(() => []);
                  initTab = winTabs[0] || null;
                }
                if (initTab) {
                  if (typeof initTab.windowId !== 'number') initTab.windowId = win.id;
                  // Register immediately before resolving initPromise so queued sibling open_tab
                  // calls and clearAgentWindowIfEmpty() observe this tab as agent-owned.
                  deferredCreatedTabs.delete(initTab.id);
                  trackedTabs.set(initTab.id, tabMeta);
                }
              }
            } catch {
              // Fall back cleanly when chrome.windows.create is unavailable or throws.
            }
          })();
          agentWindowInitPromise = initPromise;
          try {
            await initPromise;
          } finally {
            if (agentWindowInitPromise === initPromise) agentWindowInitPromise = null;
          }
          if (initTab) tab = initTab;
        }
        if (!tab) {
          // Never hijack the user's active tab when falling back without an agent window.
          tab = await chrome.tabs.create({ url, active: false });
        }
        createdTabId = tab.id;
        deferredCreatedTabs.delete(tab.id);
        trackedTabs.set(tab.id, tabMeta);
        await addToDurangoGroup(tab);
        await saveState();
        const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
        return { tab: serializeTab(fresh) };
      } finally {
        pendingAgentOpens = Math.max(0, pendingAgentOpens - 1);
        if (pendingAgentOpens === 0 && deferredCreatedTabs.size > 0) {
          for (const [id, deferredTab] of [...deferredCreatedTabs.entries()]) {
            deferredCreatedTabs.delete(id);
            if (id !== createdTabId) {
              postNative({
                event: 'tab_updated',
                tabId: deferredTab.id,
                changeInfo: { status: deferredTab.status || 'loading' },
                tab: serializeTab(deferredTab),
              });
            }
          }
        }
      }
    }

    case 'close_tab': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('close_tab requires a numeric tabId.');
      const meta = trackedTabs.get(tabId);
      // Reserve close strictly for agent-opened tabs; refuse closing user tabs
      // even when shared (suggest Revoke in the popup instead).
      if (!meta || !meta.agentOwned) {
        throw new Error(
          `Refusing to close user Chrome tab ${tabId}. Only agent-opened tabs can be closed; use Revoke in the Durango extension popup instead.`
        );
      }
      if (!fromPopup && meta.controller === 'user') {
        throw new Error(`The user is controlling tab ${tabId}; close refused.`);
      }
      await detachDebugger(tabId);
      // Await chrome.tabs.remove and propagate errors before removing state.
      await chrome.tabs.remove(tabId);
      trackedTabs.delete(tabId);
      tabTelemetry.delete(tabId);
      await clearAgentWindowIfEmpty();
      await saveState();
      return { closed: true, tabId };
    }

    case 'activate_tab': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('activate_tab requires a numeric tabId.');
      assertMutatingGrant(tabId, 'activate_tab');
      const current = await chrome.tabs.get(tabId);
      const inDedicatedAgentWindow = agentWindowId !== null && current?.windowId === agentWindowId;
      if (!inDedicatedAgentWindow && !fromPopup) {
        // NEVER switch tabs inside the user's own Chrome window!
        return { tabId, active: Boolean(current?.active), skippedUserWindow: true };
      }
      if (!current?.active) {
        if (!fromPopup && inDedicatedAgentWindow && (await isUserControllingActiveTabInWindow(current.windowId))) {
          return { tabId, active: false, skippedUserControlledTab: true };
        }
        await chrome.tabs.update(tabId, { active: true });
      }
      return { tabId, active: true };
    }

    case 'get_telemetry': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('get_telemetry requires a numeric tabId.');
      const kind = params.kind === 'network' ? 'network' : params.kind === 'console' ? 'console' : null;
      if (!kind) throw new Error('get_telemetry requires kind ("console" or "network").');
      const clear = params.clear === true;
      if (clear) assertMutatingGrant(tabId, 'clear telemetry');
      const store = tabTelemetry.get(tabId);
      if (!store) return { entries: [] };
      if (kind === 'console') {
        const normalized =
          typeof params.level === 'string' && params.level.trim()
            ? params.level.trim().toLowerCase()
            : null;
        const entries = normalized
          ? store.console.filter((entry) => entry.level.toLowerCase() === normalized)
          : [...store.console];
        if (clear) store.console = [];
        return { entries };
      }
      const failedOnly = params.failedOnly === true;
      const includeBody = params.includeBody === true;
      const targetRequestId =
        params.requestId !== undefined && params.requestId !== null && String(params.requestId).trim()
          ? String(params.requestId).trim()
          : null;
      // Wait briefly for any in-flight Network.getResponseBody calls so immediate
      // post-action queries see freshly captured JSON/text bodies without racing.
      if (store.inFlightBodyFetches && store.inFlightBodyFetches.size > 0) {
        const toWait = targetRequestId
          ? (store.inFlightBodyFetches.has(targetRequestId) ? [store.inFlightBodyFetches.get(targetRequestId)] : [])
          : [...store.inFlightBodyFetches.values()];
        if (toWait.length > 0) {
          let timer = null;
          await Promise.race([
            Promise.allSettled(toWait),
            new Promise((resolve) => {
              timer = setTimeout(resolve, BODY_FETCH_AWAIT_MS);
            }),
          ]).finally(() => {
            if (timer) clearTimeout(timer);
          });
        }
      }
      let rawEntries = failedOnly
        ? store.network.filter((entry) => entry.failed === true)
        : [...store.network];
      if (targetRequestId) {
        rawEntries = rawEntries.filter((entry) => entry.requestId === targetRequestId);
      }
      // On-demand body recovery when explicitly inspecting a body and debugger is still attached.
      if ((includeBody || targetRequestId) && attachedTabs.has(tabId)) {
        const TERMINAL_SKIP = new Set([
          'no_content',
          'binary_or_non_text',
          'streaming',
          'analytics_or_beacon',
          'body_too_large',
          'empty',
          'failed',
          'evicted_or_pre_attach',
        ]);
        const candidates = [];
        for (let i = rawEntries.length - 1; i >= 0 && candidates.length < ON_DEMAND_BODY_FETCH_MAX; i -= 1) {
          const entry = rawEntries[i];
          if (!entry?.requestId) continue;
          if (store.capturedBodies.has(entry.requestId)) continue;
          if (entry.status === null || entry.status === undefined) continue;
          if (entry.bodyUnavailableReason && TERMINAL_SKIP.has(entry.bodyUnavailableReason)) continue;
          const elig = classifyBodyCaptureEligibility({
            mimeType: entry.mimeType,
            contentType: entry.responseContentType,
            url: entry.url,
            type: entry.type,
            status: entry.status,
          });
          if (!elig.capturable) continue;
          candidates.push(
            fetchAndStoreResponseBody(tabId, store, entry.requestId, {
              reqPageEpoch: entry.pageEpoch,
              kind: elig.kind,
              sessionId: entry.sessionId || null,
            })
          );
        }
        if (candidates.length > 0) {
          let timer = null;
          await Promise.race([
            Promise.allSettled(candidates),
            new Promise((resolve) => {
              timer = setTimeout(resolve, BODY_FETCH_AWAIT_MS);
            }),
          ]).finally(() => {
            if (timer) clearTimeout(timer);
          });
        }
      }
      const entries = rawEntries.map((entry) => {
        const captured = store.capturedBodies.get(entry.requestId);
        const wantBody = includeBody || (targetRequestId !== null && entry.requestId === targetRequestId);
        const isJsonCaptured = Boolean(captured && captured.kind !== 'text');
        const isTextCaptured = Boolean(captured && captured.kind === 'text');
        const out = {
          ...entry,
          url: sanitizeUrl(entry.url || ''),
          hasJsonBody: Boolean(isJsonCaptured || entry.hasJsonBody),
          hasTextBody: Boolean(isTextCaptured || entry.hasTextBody),
          jsonShape: isJsonCaptured ? (captured.shape ?? entry.jsonShape ?? null) : (entry.jsonShape ?? null),
        };
        if (wantBody && captured) {
          if (captured.kind === 'text') {
            out.textBody = captured.textBody;
            out.byteLength = captured.byteLength;
          } else {
            out.jsonBody = captured.body;
            out.byteLength = captured.byteLength;
          }
        }
        return out;
      });
      if (clear) {
        store.network = [];
        store.networkById.clear();
        clearTabNetworkCaptures(store, null);
      }
      return { entries, pageEpoch: store.pageEpoch || 0 };
    }

    case 'navigate_tab': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('navigate_tab requires a numeric tabId.');
      assertMutatingGrant(tabId, 'navigation');
      if (params.action === 'back') {
        await chrome.tabs.goBack(tabId);
      } else if (params.action === 'forward') {
        await chrome.tabs.goForward(tabId);
      } else if (params.action === 'reload') {
        await chrome.tabs.reload(tabId);
      } else if (typeof params.url === 'string' && params.url.trim()) {
        await chrome.tabs.update(tabId, { url: params.url.trim() });
      } else {
        throw new Error('navigate_tab requires url or action (back, forward, reload).');
      }
      const fresh = await chrome.tabs.get(tabId).catch(() => null);
      return { tab: fresh ? serializeTab(fresh) : { tabId } };
    }

    case 'cdp_attach': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('cdp_attach requires a numeric tabId.');
      // Explicit CDP attach promotes any temporary attachment to persistent.
      tempAttachCount.delete(tabId);
      await ensureDebuggerAttached(tabId);
      return { attached: true, tabId };
    }

    case 'cdp_detach': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('cdp_detach requires a numeric tabId.');
      await detachDebugger(tabId);
      return { detached: true, tabId };
    }

    case 'cdp_send': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('cdp_send requires a numeric tabId.');
      const cdpMethod = String(params.method || '');
      if (!cdpMethod) throw new Error('cdp_send requires a CDP method.');
      const mutating = isMutatingCdpMethod(cdpMethod);
      if (mutating) assertMutatingGrant(tabId, cdpMethod);
      tempAttachCount.delete(tabId);
      await ensureDebuggerAttached(tabId);
      // Re-check synchronously right before executing in case Take Over / Revoke
      // happened while chrome.debugger.attach was awaiting.
      if (mutating) assertMutatingGrant(tabId, cdpMethod);
      const target =
        typeof params.sessionId === 'string' && params.sessionId
          ? { tabId, sessionId: params.sessionId }
          : { tabId };
      const result = await chrome.debugger.sendCommand(target, cdpMethod, params.params || {});
      if (!target.sessionId && cdpMethod === 'Page.getFrameTree' && typeof result?.frameTree?.frame?.id === 'string') {
        const store = getOrCreateTelemetry(tabId);
        store.mainFrameId = result.frameTree.frame.id;
      }
      return result ?? {};
    }

    case 'capture_tab': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('capture_tab requires a numeric tabId.');
      const format = params.format === 'png' ? 'png' : 'jpeg';
      const quality = format === 'jpeg' ? Math.max(10, Math.min(100, Number(params.quality) || 70)) : undefined;
      const clip = params.clip && typeof params.clip === 'object' ? params.clip : null;
      const preferVisibleTab = params.preferVisibleTab === true;
      const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';

      if (preferVisibleTab && !clip && typeof chrome.tabs?.captureVisibleTab === 'function') {
        try {
          const current = await chrome.tabs.get(tabId).catch(() => null);
          if (current?.active === true && agentWindowId !== null && current.windowId === agentWindowId) {
            const dataUrl = await chrome.tabs.captureVisibleTab(
              current.windowId,
              quality !== undefined ? { format, quality } : { format }
            );
            if (typeof dataUrl === 'string') {
              const comma = dataUrl.indexOf(',');
              const data = comma !== -1 ? dataUrl.slice(comma + 1) : '';
              if (data) return { data, mimeType };
            }
          }
        } catch {
          // Fall back immediately to CDP Page.captureScreenshot on occlusion/permission errors.
        }
      }

      await ensureDebuggerAttached(tabId);
      const shotParams = {
        format,
        ...(quality !== undefined ? { quality } : {}),
        ...(clip ? { clip } : {}),
        optimizeForSpeed: true,
        fromSurface: true,
      };
      const result = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', shotParams);
      return {
        data: result?.data || '',
        mimeType,
      };
    }

    case 'set_controller': {
      const tabId = Number(params.tabId);
      if (!Number.isInteger(tabId)) throw new Error('set_controller requires a numeric tabId.');
      const controller = applyControllerChangeSync(tabId, params.controller);
      await saveState();
      return { tabId, controller };
    }

    case 'share_tab': {
      const tabId = Number(params.tabId);
      const shared = params.shared !== false;
      if (!Number.isInteger(tabId)) throw new Error('share_tab requires a numeric tabId.');
      const applied = applyShareChangeSync(tabId, shared);
      if (applied.shouldDetach) await detachDebugger(tabId);
      await saveState();
      return { tabId, sharedByUser: applied.sharedByUser, controller: applied.controller };
    }

    case 'get_domain_cookies': {
      const rawOrigin = String(params.origin ?? '').trim();
      let parsedOrigin;
      try {
        parsedOrigin = new URL(rawOrigin);
      } catch {
        throw new Error('get_domain_cookies requires a valid http(s) origin.');
      }
      if (
        (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
        !parsedOrigin.hostname
      ) {
        throw new Error('get_domain_cookies requires a valid http(s) origin.');
      }
      const targetOrigin = parsedOrigin.origin;
      const targetHost = parsedOrigin.hostname.toLowerCase();

      let cookieUrls = [targetOrigin];
      if (Array.isArray(params.urls) && params.urls.length > 0) {
        const validUrls = [];
        const seenUrls = new Set();
        for (const rawU of params.urls) {
          try {
            const parsedU = new URL(String(rawU ?? '').trim());
            if (parsedU.origin === targetOrigin && !seenUrls.has(parsedU.href)) {
              seenUrls.add(parsedU.href);
              validUrls.push(parsedU.href);
            }
          } catch {}
        }
        if (validUrls.length > 0) {
          if (!seenUrls.has(targetOrigin) && !seenUrls.has(`${targetOrigin}/`)) {
            validUrls.push(targetOrigin);
          }
          cookieUrls = validUrls;
        }
      }

      const allTabs = await chrome.tabs.query({});
      let chosenTab = null;
      let chosenPriority = -1;
      for (const tab of allTabs) {
        if (typeof tab?.id !== 'number' || typeof tab.url !== 'string' || !tab.url) continue;
        // Never attach to incognito tabs.
        if (tab.incognito === true) continue;
        // Strictly restrict to agent-owned or user-shared tabs currently controlled by the agent.
        const meta = trackedTabs.get(tab.id);
        if (!meta || (!meta.agentOwned && !meta.sharedByUser) || meta.controller === 'user') {
          continue;
        }
        let tabUrl;
        try {
          tabUrl = new URL(tab.url);
        } catch {
          continue;
        }
        if (tabUrl.origin !== targetOrigin) continue;
        const isAttached = attachedTabs.has(tab.id);
        const priority = (isAttached ? 2 : 0) + (meta.agentOwned ? 1 : 0);
        if (priority > chosenPriority) {
          chosenTab = tab;
          chosenPriority = priority;
          if (priority === 3) break;
        }
      }

      if (!chosenTab) {
        return { ok: true, cookies: [], note: 'no_matching_tab' };
      }

      const tabId = chosenTab.id;
      const wasAttached = attachedTabs.has(tabId);
      const isAlreadyTemp = tempAttachCount.has(tabId);
      let usedTempAttach = false;
      if (!wasAttached || isAlreadyTemp) {
        tempAttachCount.set(tabId, (tempAttachCount.get(tabId) || 0) + 1);
        usedTempAttach = true;
      }
      try {
        if (!wasAttached) {
          await ensureDebuggerAttached(tabId);
        }
        // Re-check grant synchronously in case Take Over / Revoke occurred during attach.
        const liveMeta = trackedTabs.get(tabId);
        if (!liveMeta || (!liveMeta.agentOwned && !liveMeta.sharedByUser) || liveMeta.controller === 'user') {
          return { ok: true, cookies: [], note: 'no_matching_tab' };
        }
        const res = await chrome.debugger.sendCommand({ tabId }, 'Network.getCookies', {
          urls: cookieUrls,
        });
        const rawCookies = Array.isArray(res?.cookies) ? res.cookies : [];
        const cookies = rawCookies.filter((cookie) => cookieMatchesHostname(cookie, targetHost));
        return { ok: true, cookies };
      } finally {
        if (usedTempAttach && tempAttachCount.has(tabId)) {
          const remaining = (tempAttachCount.get(tabId) || 1) - 1;
          if (remaining <= 0) {
            tempAttachCount.delete(tabId);
            if (!recordingState || recordingState.tabId !== tabId) {
              await detachDebugger(tabId);
            }
          } else {
            tempAttachCount.set(tabId, remaining);
          }
        }
      }
    }

    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

async function handleIncomingRpc(message) {
  const { id, method, params } = message;
  if (typeof method !== 'string') return;
  try {
    const result = await handleRpc(method, params);
    if (id !== undefined) postRaw({ id, ok: true, result });
  } catch (error) {
    if (id !== undefined) {
      postRaw({ id, ok: false, error: error?.message || String(error) });
    }
  }
}

async function handleNativeMessage(message, sourcePort) {
  if (!message || typeof message !== 'object') return;
  if (port !== sourcePort) return;

  if (message.event === 'hello_ack') {
    if (message.ok === true) {
      connected = true;
      reconnectDelayMs = RECONNECT_INITIAL_MS;
      updateBadge();
      if (Number.isInteger(message.wsPort) && typeof message.wsToken === 'string' && message.wsToken) {
        connectWs(message.wsPort, message.wsToken);
      }
    } else {
      // Rejected (e.g. another Chrome profile is already active or auth failed):
      // disconnect cleanly and let exponential backoff continue.
      handleDisconnect({ resetBackoff: false });
    }
    return;
  }

  if (message.event === 'auth_error') {
    handleDisconnect({ resetBackoff: false });
    return;
  }

  if (message.event === 'recorded_playbook_ack') {
    handleRecordedPlaybookAck(message);
    return;
  }

  await handleIncomingRpc(message);
}

// ---- Isolated-World Interaction Recorder ("Record Once") -------------------

// Self-contained isolated-world script: zero page-JS globals, capture-phase
// listeners, durable semantic target extraction, and strict never-record-secrets.
const RECORDER_SCRIPT_SOURCE = `(() => {
  if (globalThis.__durangoRecorderV1) return;
  globalThis.__durangoRecorderV1 = true;

  const SENSITIVE_FIELD_RE = /(password|passwd|passcode|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|otp|2fa|mfa|cvv|cvc|credit.?card|card[_-]?num(?:ber)?|cardnumber|security.?code|verification|one[-_ ]?time|enter\\s+code|auth\\s+code|pin|ssn)/i;
  const SECRET_VALUE_RE = /(?:dsr_[0-9a-f]{16,}|\\bBearer\\s+[A-Za-z0-9._~+/-]{12,}|\\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\\b|\\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\\b|\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\\b|\\bgithub_pat_[A-Za-z0-9_]{20,}\\b|\\bxox[baprs]-[A-Za-z0-9-]{12,}\\b|\\bAKIA[0-9A-Z]{16}\\b|\\bAIza[0-9A-Za-z_-]{20,}\\b|\\bdgo_[A-Za-z0-9_-]{12,}\\b|\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b|-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----|\\b\\d{3}-\\d{2}-\\d{4}\\b|(?<!\\d)(?:\\d[ -]?){12,18}\\d(?!\\d))/i;
  const ALLOWED_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox',
    'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'option', 'listbox'
  ]);

  const clean = (val, max = 80) => String(val ?? '').replace(/\\s+/g, ' ').trim().slice(0, max);

  const emit = (step) => {
    try {
      const fn = globalThis['${RECORDER_BINDING_NAME}'];
      if (typeof fn === 'function') fn(JSON.stringify(step));
    } catch {}
  };

  const getRole = (el) => {
    if (!el || el.nodeType !== 1) return '';
    const explicit = clean(el.getAttribute('role') || '', 32).toLowerCase();
    if (explicit && ALLOWED_ROLES.has(explicit)) return explicit;
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'a' && (el.hasAttribute('href') || el.hasAttribute('onclick'))) return 'link';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'option') return 'option';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'search') return 'searchbox';
      if (type === 'hidden' || type === 'file') return '';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return '';
  };

  const findInteractive = (raw) => {
    let el = raw && raw.nodeType === 1 ? raw : raw?.parentElement || null;
    for (let depth = 0; el && depth < 7; depth += 1) {
      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      if (tag === 'html' || tag === 'body') return null;
      if (getRole(el)) return el;
      if (el.hasAttribute('onclick') || (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1')) {
        return el;
      }
      el = el.parentElement;
    }
    return null;
  };

  const getLabelText = (el) => {
    try {
      if (el.labels && el.labels.length > 0) {
        const text = Array.from(el.labels).map((l) => clean(l.innerText || l.textContent, 80)).filter(Boolean).join(' ');
        if (text) return clean(text, 80);
      }
    } catch {}
    const wrapping = el.closest ? el.closest('label') : null;
    if (wrapping) {
      const text = clean(wrapping.innerText || wrapping.textContent, 80);
      if (text) return text;
    }
    return '';
  };

  const getAccessibleName = (el, role) => {
    if (!el || el.nodeType !== 1) return '';
    const ariaLabel = clean(el.getAttribute('aria-label'), 80);
    if (ariaLabel) return ariaLabel;
    const labelledBy = clean(el.getAttribute('aria-labelledby'), 120);
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map((id) => {
        const ref = document.getElementById(id);
        return ref ? clean(ref.innerText || ref.textContent, 80) : '';
      }).filter(Boolean);
      if (parts.length > 0) return clean(parts.join(' '), 80);
    }
    const labelText = getLabelText(el);
    if (labelText) return labelText;
    const placeholder = clean(el.getAttribute('placeholder'), 80);
    if (placeholder) return placeholder;
    const title = clean(el.getAttribute('title') || el.getAttribute('alt'), 80);
    if (title) return title;
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') {
        const val = clean(el.value, 80);
        if (val) return val;
      }
      return '';
    }
    if (tag === 'textarea' || tag === 'select' || role === 'textbox' || role === 'searchbox' || role === 'combobox') {
      return '';
    }
    const text = clean(el.innerText || el.textContent, 80);
    return text;
  };

  const isSensitiveField = (el, name) => {
    if (!el || el.nodeType !== 1) return false;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'password') return true;
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (ac && /(password|cc-|one-time-code|current-password|new-password)/.test(ac)) return true;
    try {
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(el);
        const textSec =
          (cs && (cs.webkitTextSecurity || (typeof cs.getPropertyValue === 'function' ? cs.getPropertyValue('-webkit-text-security') : ''))) || '';
        if (textSec && textSec !== 'none') return true;
      }
    } catch {}
    const inputMode = (el.getAttribute('inputmode') || '').toLowerCase();
    const maxLen = Number(el.getAttribute('maxlength'));
    if (inputMode === 'numeric' && Number.isFinite(maxLen) && maxLen >= 4 && maxLen <= 8) {
      return true;
    }
    const meta = [
      el.getAttribute('name') || '',
      el.getAttribute('id') || '',
      el.getAttribute('placeholder') || '',
      el.getAttribute('aria-label') || '',
      name || '',
    ].join(' ');
    return SENSITIVE_FIELD_RE.test(meta);
  };

  const buildTarget = (el) => {
    const role = getRole(el);
    const name = getAccessibleName(el, role);
    const fallbackQuery = name ? '' : clean(el.getAttribute('name') || el.getAttribute('id') || '', 60);
    return { role, name, query: fallbackQuery };
  };

  const onClick = (event) => {
    if (!event || !event.isTrusted) return;
    if (event.button && event.button !== 0) return;
    const el = findInteractive(event.target);
    if (!el) return;
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag === 'select' || tag === 'option') return;
    const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    if (tag === 'input' && inputType === 'file') return;
    const { role, name, query } = buildTarget(el);
    if (!role && !name) return;
    if (!name && !query) return;
    emit({
      action: 'click',
      ...(role ? { role } : {}),
      ...(name ? { name } : { query }),
      tag,
      inputType,
      ts: Date.now(),
    });
  };

  const onChange = (event) => {
    if (!event || !event.isTrusted) return;
    const el = event.target && event.target.nodeType === 1 ? event.target : null;
    if (!el) return;
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return;
    const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    if (tag === 'input' && (inputType === 'file' || inputType === 'hidden' || inputType === 'submit' || inputType === 'button' || inputType === 'reset')) {
      return;
    }
    const { role, name, query } = buildTarget(el);
    if (tag === 'select') {
      const selected = el.selectedOptions && el.selectedOptions[0]
        ? clean(el.selectedOptions[0].textContent || el.selectedOptions[0].label || el.value, 120)
        : clean(el.value, 120);
      if (!selected) return;
      emit({
        action: 'select',
        role: 'combobox',
        ...(name ? { name } : { query: query || 'select' }),
        values: [selected],
        ts: Date.now(),
      });
      return;
    }
    if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
      if (!name && !query) return;
      emit({
        action: 'click',
        role: inputType,
        ...(name ? { name } : { query }),
        fromChange: true,
        ts: Date.now(),
      });
      return;
    }
    const rawVal = String(el.value ?? '');
    const sensitive = isSensitiveField(el, name) || SECRET_VALUE_RE.test(rawVal);
    if (!name && !query) return;
    if (sensitive) {
      emit({
        action: 'type',
        role: role || 'textbox',
        ...(name ? { name } : { query }),
        text: '{{secret_value}}',
        clear: true,
        skippedSecret: true,
        ts: Date.now(),
      });
      return;
    }
    emit({
      action: 'type',
      role: role || 'textbox',
      ...(name ? { name } : { query }),
      text: rawVal.slice(0, 200),
      clear: true,
      ts: Date.now(),
    });
  };

  const onKeydown = (event) => {
    if (!event || !event.isTrusted) return;
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    const el = event.target && event.target.nodeType === 1 ? event.target : null;
    if (!el) return;
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (tag !== 'input' && tag !== 'textarea') return;
    const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
    if (tag === 'input' && (inputType === 'button' || inputType === 'submit' || inputType === 'reset' || inputType === 'checkbox' || inputType === 'radio')) {
      return;
    }
    emit({
      action: 'press',
      key: 'Enter',
      ts: Date.now(),
    });
  };

  document.addEventListener('click', onClick, true);
  document.addEventListener('change', onChange, true);
  document.addEventListener('keydown', onKeydown, true);

  globalThis.__durangoStopRecorder = () => {
    try { document.removeEventListener('click', onClick, true); } catch {}
    try { document.removeEventListener('change', onChange, true); } catch {}
    try { document.removeEventListener('keydown', onKeydown, true); } catch {}
    globalThis.__durangoRecorderV1 = false;
  };
})();`;

function getRecordingSummary() {
  if (!recordingState) return null;
  return {
    tabId: recordingState.tabId,
    stepCount: recordingState.steps.length,
    origin: recordingState.origin,
    title: recordingState.title,
    startedAt: recordingState.startedAt,
    skippedSecretCount: recordingState.skippedSecretCount || 0,
  };
}

function sameStepTarget(a, b) {
  if (!a || !b) return false;
  const aKey = String(a.name || a.query || '').trim().toLowerCase();
  const bKey = String(b.name || b.query || '').trim().toLowerCase();
  if (!aKey || !bKey || aKey !== bKey) return false;
  if (a.role && b.role && a.role !== b.role) {
    const textRoles = new Set(['textbox', 'searchbox', 'combobox']);
    if (!(textRoles.has(a.role) && textRoles.has(b.role))) return false;
  }
  return true;
}

function handleRecordedBindingEvent(tabId, rawPayload) {
  if (!recordingState || recordingState.tabId !== tabId) return;
  if (typeof rawPayload !== 'string' || !rawPayload) return;
  let parsed;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.action !== 'string') return;
  const action = parsed.action.trim().toLowerCase();
  const ts = typeof parsed.ts === 'number' ? parsed.ts : Date.now();

  let step = null;
  let skippedSecret = parsed.skippedSecret === true;

  if (action === 'click') {
    const role = typeof parsed.role === 'string' && parsed.role.trim() ? parsed.role.trim().toLowerCase() : '';
    const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim().slice(0, 80) : '';
    const query = typeof parsed.query === 'string' && parsed.query.trim() ? parsed.query.trim().slice(0, 80) : '';
    if (!name && !query) return;
    step = {
      action: 'click',
      ...(role ? { role } : {}),
      ...(name ? { name } : { query }),
    };
  } else if (action === 'type') {
    const role = typeof parsed.role === 'string' && parsed.role.trim() ? parsed.role.trim().toLowerCase() : 'textbox';
    const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim().slice(0, 80) : '';
    const query = typeof parsed.query === 'string' && parsed.query.trim() ? parsed.query.trim().slice(0, 80) : '';
    if (!name && !query) return;
    let text = typeof parsed.text === 'string' ? parsed.text.slice(0, 200) : '';
    const targetHint = `${name} ${query}`;
    if (
      skippedSecret ||
      RECORDER_SENSITIVE_FIELD_RE.test(targetHint) ||
      (text && text !== '{{secret_value}}' && RECORDER_SECRET_VALUE_RE.test(text))
    ) {
      text = '{{secret_value}}';
      skippedSecret = true;
    }
    step = {
      action: 'type',
      role,
      ...(name ? { name } : { query }),
      text,
      clear: parsed.clear !== false,
    };
  } else if (action === 'select') {
    const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim().slice(0, 80) : '';
    const query = typeof parsed.query === 'string' && parsed.query.trim() ? parsed.query.trim().slice(0, 80) : '';
    const values = Array.isArray(parsed.values)
      ? parsed.values.map((v) => String(v ?? '').trim().slice(0, 120)).filter(Boolean)
      : [];
    if ((!name && !query) || values.length === 0) return;
    step = {
      action: 'select',
      role: 'combobox',
      ...(name ? { name } : { query }),
      values,
    };
  } else if (action === 'press') {
    const key = typeof parsed.key === 'string' && parsed.key.trim() ? parsed.key.trim().slice(0, 32) : '';
    if (!key) return;
    step = { action: 'press', key };
  } else {
    return;
  }

  if (skippedSecret) {
    recordingState.skippedSecretCount = (recordingState.skippedSecretCount || 0) + 1;
  }

  const steps = recordingState.steps;
  const lastStep = steps.length > 0 ? steps[steps.length - 1] : null;
  const lastMeta = recordingState.lastStepMeta || null;

  // Deduplicate rapid checkbox/radio click + change double-emission.
  if (
    step.action === 'click' &&
    parsed.fromChange === true &&
    lastStep?.action === 'click' &&
    sameStepTarget(lastStep, step) &&
    lastMeta &&
    ts - lastMeta.ts <= 1500
  ) {
    return;
  }

  // Deduplicate click-on-textbox immediately followed by change/type on the same textbox.
  if (
    step.action === 'type' &&
    lastStep?.action === 'click' &&
    sameStepTarget(lastStep, step) &&
    (lastStep.role === 'textbox' ||
      lastStep.role === 'searchbox' ||
      lastMeta?.tag === 'input' ||
      lastMeta?.tag === 'textarea')
  ) {
    steps[steps.length - 1] = step;
    recordingState.lastStepMeta = { ts, tag: parsed.tag || '', action: step.action };
    return;
  }

  // Collapse consecutive type edits on the exact same field into the latest value.
  if (step.action === 'type' && lastStep?.action === 'type' && sameStepTarget(lastStep, step)) {
    steps[steps.length - 1] = step;
    recordingState.lastStepMeta = { ts, tag: parsed.tag || '', action: step.action };
    return;
  }

  if (steps.length >= RECORDER_MAX_STEPS) return;
  steps.push(step);
  recordingState.lastStepMeta = { ts, tag: parsed.tag || '', action: step.action };
}

function handleRecordedPlaybookAck(message) {
  const reqId = typeof message.requestId === 'string' ? message.requestId : null;
  if (reqId && pendingPlaybookAcks.has(reqId)) {
    const pending = pendingPlaybookAcks.get(reqId);
    pendingPlaybookAcks.delete(reqId);
    clearTimeout(pending.timer);
    pending.resolve({
      ok: message.ok === true,
      id: message.id || null,
      name: message.name || '',
      stepCount: typeof message.stepCount === 'number' ? message.stepCount : 0,
      reason: message.reason || null,
      error: message.error || null,
    });
  }
}

async function cleanupRecording({ detachIfTemporary = true } = {}) {
  const state = recordingState;
  recordingState = null;
  updateBadge();
  if (!state) return null;
  const tabId = state.tabId;
  if (attachedTabs.has(tabId)) {
    const contextIds = new Set();
    if (typeof state.isolatedContextId === 'number') contextIds.add(state.isolatedContextId);
    if (state.isolatedContextIds) {
      for (const cid of state.isolatedContextIds) {
        if (typeof cid === 'number') contextIds.add(cid);
      }
    }
    for (const contextId of contextIds) {
      await Promise.resolve(
        chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: 'try { globalThis.__durangoStopRecorder && globalThis.__durangoStopRecorder(); } catch {}',
          contextId,
        })
      ).catch(() => {});
    }
    if (state.scriptId) {
      await Promise.resolve(
        chrome.debugger.sendCommand({ tabId }, 'Page.removeScriptToEvaluateOnNewDocument', {
          identifier: state.scriptId,
        })
      ).catch(() => {});
    }
    if (state.bindingInstalled) {
      await Promise.resolve(
        chrome.debugger.sendCommand({ tabId }, 'Runtime.removeBinding', {
          name: RECORDER_BINDING_NAME,
        })
      ).catch(() => {});
    }
    if (detachIfTemporary && !state.hadDebuggerAttached) {
      const meta = trackedTabs.get(tabId);
      const isTracked = Boolean(meta && (meta.agentOwned || meta.sharedByUser));
      if (!isTracked) {
        await detachDebugger(tabId);
      }
    }
  }
  return state;
}

async function startRecording(rawTabId) {
  if (!connected) {
    throw new Error('Connect to Durango Code before recording a flow.');
  }
  const tabId = Number(rawTabId);
  if (!Number.isInteger(tabId)) {
    throw new Error('Recording requires a valid tab.');
  }
  const tab = await chrome.tabs.get(tabId);
  const rawUrl = String(tab?.url || '');
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error('Open an HTTP(S) page to record a flow.');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Recording is only supported on HTTP(S) pages.');
  }

  if (recordingState) {
    await cleanupRecording({ detachIfTemporary: true });
  }

  const hadDebuggerAttached = attachedTabs.has(tabId);
  await ensureDebuggerAttached(tabId);
  let bindingInstalled = false;
  let scriptId = null;
  let isolatedContextId = null;
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable', {});
    await chrome.debugger.sendCommand({ tabId }, 'Page.enable', {});
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Runtime.addBinding', {
        name: RECORDER_BINDING_NAME,
        executionContextName: RECORDER_WORLD_NAME,
      });
      bindingInstalled = true;
    } catch (bindError) {
      throw new Error(
        `Could not bind isolated recorder world (${bindError?.message || bindError}). Recording aborted.`
      );
    }
    const added = await chrome.debugger.sendCommand(
      { tabId },
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: RECORDER_SCRIPT_SOURCE,
        worldName: RECORDER_WORLD_NAME,
      }
    );
    scriptId = typeof added?.identifier === 'string' ? added.identifier : null;

    // Immediately inject into the currently loaded document's isolated world.
    try {
      const tree = await chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree', {});
      const frameId = tree?.frameTree?.frame?.id;
      if (frameId) {
        const world = await chrome.debugger.sendCommand({ tabId }, 'Page.createIsolatedWorld', {
          frameId,
          worldName: RECORDER_WORLD_NAME,
          grantUniveralAccess: false,
        });
        if (typeof world?.executionContextId === 'number') {
          isolatedContextId = world.executionContextId;
          await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: RECORDER_SCRIPT_SOURCE,
            contextId: isolatedContextId,
          });
        }
      }
    } catch {
      // If immediate injection fails on a navigating frame, addScriptToEvaluateOnNewDocument handles next load.
    }

    const cleanStartUrl = sanitizeUrl(rawUrl);
    recordingState = {
      tabId,
      origin: parsedUrl.origin,
      startUrl: cleanStartUrl,
      lastRecordedUrl: cleanStartUrl,
      title: String(tab.title || '').trim(),
      startedAt: Date.now(),
      steps: [],
      lastStepMeta: null,
      skippedSecretCount: 0,
      bindingInstalled,
      scriptId,
      isolatedContextId,
      isolatedContextIds: new Set(typeof isolatedContextId === 'number' ? [isolatedContextId] : []),
      mainWorldContextIds: new Set(),
      hadDebuggerAttached,
    };
    updateBadge();
    return { recording: getRecordingSummary() };
  } catch (error) {
    if (attachedTabs.has(tabId)) {
      if (typeof isolatedContextId === 'number') {
        await Promise.resolve(
          chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: 'try { globalThis.__durangoStopRecorder && globalThis.__durangoStopRecorder(); } catch {}',
            contextId: isolatedContextId,
          })
        ).catch(() => {});
      }
      if (scriptId) {
        await Promise.resolve(
          chrome.debugger.sendCommand({ tabId }, 'Page.removeScriptToEvaluateOnNewDocument', {
            identifier: scriptId,
          })
        ).catch(() => {});
      }
      if (bindingInstalled) {
        await Promise.resolve(
          chrome.debugger.sendCommand({ tabId }, 'Runtime.removeBinding', {
            name: RECORDER_BINDING_NAME,
          })
        ).catch(() => {});
      }
    }
    if (!hadDebuggerAttached) {
      const meta = trackedTabs.get(tabId);
      if (!meta || (!meta.agentOwned && !meta.sharedByUser)) {
        await detachDebugger(tabId);
      }
    }
    throw error;
  }
}

async function stopRecording({ name = '' } = {}) {
  const state = await cleanupRecording({ detachIfTemporary: true });
  if (!state) {
    return { ok: false, error: 'No active recording.' };
  }
  if (!Array.isArray(state.steps) || state.steps.length === 0) {
    return { ok: false, error: 'No interactions recorded yet.' };
  }
  const cleanName = String(name || '').trim() || state.title || 'Recorded Flow';
  const requestId = `rec-${Date.now().toString(36)}-${nextPlaybookAckId++}`;
  const ackPromise = new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingPlaybookAcks.delete(requestId);
      resolve({
        ok: true,
        pending: true,
        name: cleanName,
        stepCount: state.steps.length,
        skippedSecretCount: state.skippedSecretCount || 0,
      });
    }, RECORDING_SAVE_TIMEOUT_MS);
    pendingPlaybookAcks.set(requestId, { resolve, timer });
  });

  const sent = postNative({
    event: 'recorded_playbook',
    requestId,
    name: cleanName,
    origin: state.origin,
    startUrl: state.startUrl,
    title: state.title,
    steps: state.steps,
    skippedSecretCount: state.skippedSecretCount || 0,
  });

  if (!sent) {
    const pending = pendingPlaybookAcks.get(requestId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingPlaybookAcks.delete(requestId);
    }
    return { ok: false, error: 'Not connected to Durango Code.' };
  }

  const ack = await ackPromise;
  return {
    ...ack,
    skippedSecretCount: state.skippedSecretCount || 0,
  };
}

async function cancelRecording() {
  await cleanupRecording({ detachIfTemporary: true });
  return { ok: true };
}

// ---- Chrome listeners ------------------------------------------------------

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof source?.tabId !== 'number') return;
  if (method === 'Runtime.executionContextCreated') {
    if (recordingState && recordingState.tabId === source.tabId && params?.context) {
      const ctx = params.context;
      if (typeof ctx.id === 'number') {
        if (ctx.name === RECORDER_WORLD_NAME) {
          recordingState.isolatedContextId = ctx.id;
          recordingState.isolatedContextIds?.add(ctx.id);
        } else if (ctx.auxData?.isDefault === true) {
          recordingState.mainWorldContextIds?.add(ctx.id);
        }
      }
    }
    return;
  }
  if (method === 'Runtime.bindingCalled') {
    if (params?.name === RECORDER_BINDING_NAME) {
      if (recordingState && recordingState.tabId === source.tabId) {
        const ctxId = params?.executionContextId;
        if (typeof ctxId === 'number') {
          if (recordingState.mainWorldContextIds?.has(ctxId)) return;
          if (
            recordingState.isolatedContextIds &&
            recordingState.isolatedContextIds.size > 0 &&
            !recordingState.isolatedContextIds.has(ctxId)
          ) {
            return;
          }
        }
      }
      handleRecordedBindingEvent(source.tabId, params?.payload);
    } else if (params?.name === '__durangoShadowNotify') {
      postNative({
        event: 'cdp_event',
        tabId: source.tabId,
        sessionId: source.sessionId || null,
        method,
        params: params || {},
      });
    } else if (params?.name === '__durangoClipboardCapture' && !source.sessionId) {
      const meta = trackedTabs.get(source.tabId);
      if (!meta || (!meta.agentOwned && !meta.sharedByUser) || meta.controller === 'user') {
        return;
      }
      const rawPayload = typeof params?.payload === 'string' ? params.payload : '';
      if (!rawPayload) return;
      let safePayload = '';
      try {
        const parsed = JSON.parse(rawPayload);
        if (!parsed || typeof parsed !== 'object' || typeof parsed.text !== 'string') return;
        const scrubbedText = scrubStringSecrets(parsed.text);
        const truncated = Boolean(parsed.truncated) || scrubbedText.length > 262_144;
        const boundedText = scrubbedText.length > 262_144 ? scrubbedText.slice(0, 262_144) : scrubbedText;
        safePayload = JSON.stringify({
          ...parsed,
          text: boundedText,
          truncated,
        });
      } catch {
        return;
      }
      postNative({
        event: 'cdp_event',
        tabId: source.tabId,
        sessionId: null,
        method,
        params: {
          name: params.name,
          payload: safePayload,
          ...(typeof params.executionContextId === 'number'
            ? { executionContextId: params.executionContextId }
            : {}),
        },
      });
    }
    return;
  }
  if (method === 'Page.screencastFrame') {
    const meta = trackedTabs.get(source.tabId);
    if (!meta || (!meta.agentOwned && !meta.sharedByUser) || meta.controller === 'user') {
      if (params?.sessionId !== undefined) {
        Promise.resolve(
          chrome.debugger.sendCommand({ tabId: source.tabId }, 'Page.screencastFrameAck', {
            sessionId: params.sessionId,
          })
        ).catch(() => {});
      }
      Promise.resolve(
        chrome.debugger.sendCommand({ tabId: source.tabId }, 'Page.stopScreencast', {})
      ).catch(() => {});
      return;
    }
  }
  if (method === 'Runtime.consoleAPICalled') {
    recordConsole(source.tabId, params || {});
    return;
  }
  if (method === 'Network.requestWillBeSent') {
    recordNetworkRequest(source.tabId, params || {}, source.sessionId || null);
    return;
  }
  if (method === 'Network.responseReceived') {
    recordNetworkResponse(source.tabId, params || {}, source.sessionId || null);
    return;
  }
  if (method === 'Network.loadingFinished') {
    recordNetworkFinished(source.tabId, params || {}, source.sessionId || null);
    return;
  }
  if (method === 'Network.loadingFailed') {
    recordNetworkFailed(source.tabId, params || {});
    return;
  }
  if (method === 'Page.frameNavigated' && !source.sessionId && !params?.frame?.parentId) {
    markTabNavigation(source.tabId, params?.frame || {});
  }
  if (!FORWARDED_CDP_EVENTS.has(method)) return;
  postNative({
    event: 'cdp_event',
    tabId: source.tabId,
    sessionId: source.sessionId || null,
    method,
    params: params || {},
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (typeof source?.tabId !== 'number') return;
  const tabId = source.tabId;
  attachedTabs.delete(tabId);
  tempAttachCount.delete(tabId);
  if (recordingState && recordingState.tabId === tabId) {
    recordingState = null;
    updateBadge();
  }
  const store = tabTelemetry.get(tabId);
  if (store) clearTabNetworkCaptures(store);
  const reasonStr = String(reason || '');
  // If the user dismissed Chrome's debugging infobar ("Cancel"), treat it as
  // an explicit Take Over so the next agent action fails cleanly instead of
  // silently reattaching the debugger.
  if (reasonStr === 'canceled_by_user') {
    const meta = trackedTabs.get(tabId);
    if (meta && (meta.agentOwned || meta.sharedByUser) && meta.controller !== 'user') {
      meta.controller = 'user';
      postNative({ event: 'tab_controller_changed', tabId, controller: 'user' });
      void saveState();
    }
  }
  postNative({
    event: 'cdp_detached',
    tabId,
    reason: reasonStr,
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  tempAttachCount.delete(tabId);
  if (recordingState && recordingState.tabId === tabId) {
    recordingState = null;
    updateBadge();
  }
  deferredCreatedTabs.delete(tabId);
  tabTelemetry.delete(tabId);
  const existed = trackedTabs.delete(tabId);
  void (async () => {
    const winCleared = await clearAgentWindowIfEmpty();
    if (existed || winCleared) await saveState();
  })();
  postNative({ event: 'tab_removed', tabId });
});

chrome.windows?.onRemoved?.addListener?.((windowId) => {
  if (agentWindowId !== null && windowId === agentWindowId) {
    agentWindowId = null;
    void saveState();
  }
});

chrome.tabs.onAttached?.addListener?.((tabId, attachInfo) => {
  void (async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    if (typeof attachInfo?.newWindowId === 'number') {
      tab.windowId = attachInfo.newWindowId;
    }
    const winCleared = await clearAgentWindowIfEmpty();
    if (winCleared) await saveState();
    postNative({
      event: 'tab_updated',
      tabId,
      changeInfo: { windowId: tab.windowId },
      tab: serializeTab(tab),
    });
  })();
});

chrome.tabs.onActivated?.addListener?.((activeInfo) => {
  if (!activeInfo || typeof activeInfo.tabId !== 'number') return;
  postNative({
    event: 'tab_activated',
    tabId: activeInfo.tabId,
    windowId: activeInfo.windowId,
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && !changeInfo.title && !changeInfo.status) return;
  if (recordingState && recordingState.tabId === tabId) {
    if (typeof changeInfo.url === 'string' && /^https?:\/\//i.test(changeInfo.url)) {
      let sameOriginNav = false;
      try {
        sameOriginNav = new URL(changeInfo.url).origin === recordingState.origin;
      } catch {
        sameOriginNav = false;
      }
      if (sameOriginNav) {
        const cleanUrl = sanitizeUrl(changeInfo.url);
        if (cleanUrl && cleanUrl !== recordingState.lastRecordedUrl) {
          recordingState.lastRecordedUrl = cleanUrl;
          const lastStep = recordingState.steps[recordingState.steps.length - 1];
          if (
            recordingState.steps.length < RECORDER_MAX_STEPS &&
            !(lastStep?.action === 'navigate' && lastStep.url === cleanUrl)
          ) {
            recordingState.steps.push({ action: 'navigate', url: cleanUrl });
            recordingState.lastStepMeta = { ts: Date.now(), tag: '', action: 'navigate' };
          }
        }
      }
    }
    if (typeof changeInfo.title === 'string' && changeInfo.title.trim() && !recordingState.title) {
      recordingState.title = changeInfo.title.trim();
    }
  }
  if (deferredCreatedTabs.has(tabId)) {
    deferredCreatedTabs.set(tabId, tab);
    return;
  }
  postNative({
    event: 'tab_updated',
    tabId,
    changeInfo,
    tab: serializeTab(tab),
  });
});

chrome.tabs.onCreated.addListener((tab) => {
  // Agent-opened popups (window.open / target=_blank from an agent-controlled
  // tab) inherit agent ownership, metadata, and the "Durango" tab group.
  if (typeof tab.openerTabId === 'number') {
    const opener = trackedTabs.get(tab.openerTabId);
    if (opener && opener.agentOwned && opener.controller === 'agent') {
      trackedTabs.set(tab.id, {
        agentOwned: true,
        sharedByUser: false,
        controller: 'agent',
        ...(opener.ownerKey ? { ownerKey: opener.ownerKey } : {}),
        ...(opener.threadId ? { threadId: opener.threadId } : {}),
        ...(opener.agentId ? { agentId: opener.agentId } : {}),
        ...(opener.projectPath ? { projectPath: opener.projectPath } : {}),
        openerTabId: tab.openerTabId,
      });
      void addToDurangoGroup(tab);
      void saveState();
      postNative({
        event: 'tab_updated',
        tabId: tab.id,
        changeInfo: { status: tab.status || 'loading' },
        tab: serializeTab(tab),
      });
      return;
    }
  }

  // Suppress premature user onCreated emission while open_tab is awaiting
  // chrome.tabs.create so the tab cannot race in as a user tab.
  if (pendingAgentOpens > 0) {
    deferredCreatedTabs.set(tab.id, tab);
    return;
  }

  postNative({
    event: 'tab_updated',
    tabId: tab.id,
    changeInfo: { status: tab.status || 'loading' },
    tab: serializeTab(tab),
  });
});

// ---- Popup messaging -------------------------------------------------------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void (async () => {
    try {
      switch (message?.type) {
        case 'popup_get_state': {
          const all = await chrome.tabs.query({});
          const serialized = all.map(serializeTab);
          const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
          const activeTab = activeTabs[0] ? serializeTab(activeTabs[0]) : null;
          const agentTabs = serialized.filter((t) => t.agentOwned || t.sharedByUser);
          sendResponse({
            ok: true,
            connected,
            activeTab,
            agentTabs,
            recording: getRecordingSummary(),
          });
          return;
        }
        case 'popup_start_recording': {
          const res = await startRecording(message.tabId);
          sendResponse({ ok: true, ...res });
          return;
        }
        case 'popup_stop_recording': {
          const res = await stopRecording({ name: message.name });
          sendResponse(res);
          return;
        }
        case 'popup_cancel_recording': {
          const res = await cancelRecording();
          sendResponse(res);
          return;
        }
        case 'popup_set_controller': {
          const res = await handleRpc('set_controller', {
            tabId: message.tabId,
            controller: message.controller,
          }, { fromPopup: true });
          sendResponse({ ok: true, ...res });
          return;
        }
        case 'popup_share_tab': {
          const res = await handleRpc('share_tab', {
            tabId: message.tabId,
            shared: message.shared,
          }, { fromPopup: true });
          sendResponse({ ok: true, ...res });
          return;
        }
        case 'popup_close_tab': {
          const res = await handleRpc('close_tab', { tabId: message.tabId }, { fromPopup: true });
          sendResponse({ ok: true, ...res });
          return;
        }
        case 'popup_focus_tab': {
          const tab = await chrome.tabs.update(message.tabId, { active: true });
          if (tab?.windowId !== undefined) {
            await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
          }
          sendResponse({ ok: true });
          return;
        }
        case 'popup_reconnect': {
          reconnectDelayMs = RECONNECT_INITIAL_MS;
          if (!port) connectNative();
          sendResponse({ ok: true, connected });
          return;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown message' });
      }
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || String(error) });
    }
  })();
  return true;
});

// ---- Keepalive & startup ---------------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (!connected) {
    if (!port && !reconnectTimer) connectNative();
  } else {
    postNative({ event: 'keepalive', ts: Date.now() });
  }
});

async function init() {
  await loadState();
  try {
    await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  } catch {}
  connectNative();
}

chrome.runtime.onInstalled.addListener(() => {
  void init();
});

chrome.runtime.onStartup.addListener(() => {
  void init();
});

void init();
