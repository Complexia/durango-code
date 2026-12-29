// Pure Node passive JSON/GraphQL network capture, secret redaction,
// querying/formatting, and in-flight XHR/Fetch activity tracking.
// Zero Electron imports so it runs in both Electron main and plain Node tests.

export const NETWORK_CAPTURE_MAX_ENTRIES = 50;
export const NETWORK_CAPTURE_MAX_BODY_BYTES = 256 * 1024;
export const NETWORK_CAPTURE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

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

const isSensitiveParamName = (name) => {
  const lower = String(name ?? '').trim().toLowerCase();
  if (!lower) return false;
  return SENSITIVE_QUERY_PARAM_NAMES.has(lower) || SENSITIVE_QUERY_PARAM_RE.test(lower);
};

const isOpaqueLongValue = (value) => {
  const s = String(value ?? '');
  return s.length >= OPAQUE_PARAM_MIN_LEN && !/\s/.test(s);
};

const INLINE_SECRET_TOKEN_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk_(?:live|test)_[A-Za-z0-9_]{12,}|sk-(?:ant|proj)-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g;

export const scrubCapturedText = (text, redactString) => {
  let out = String(text ?? '');
  if (out.includes('dsr_')) {
    out = out.replace(DSR_REF_RE, '[redacted]');
  }
  if (/bearer\s/i.test(out)) {
    out = out.replace(BEARER_VALUE_RE, '$1 [redacted]');
  }
  out = out.replace(INLINE_SECRET_TOKEN_RE, '[redacted]');
  if (typeof redactString === 'function') {
    const next = redactString(out);
    if (typeof next === 'string') out = next;
  }
  return out;
};

const scrubStringInternal = scrubCapturedText;

const sanitizeQueryPairs = (rawQuery, redactString) => {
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
        return isSensitiveParamName(decodedKey) ? `${part}=[redacted]` : scrubStringInternal(part, redactString);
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
      return `${rawKey}=${scrubStringInternal(rawVal, redactString)}`;
    })
    .join('&');
};

export const sanitizeCapturedUrl = (url, { redactString } = {}) => {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
  try {
    const parsed = hasScheme ? new URL(raw) : new URL(raw, 'http://placeholder.invalid');
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    const base = hasScheme
      ? `${parsed.protocol}//${parsed.host}${parsed.pathname}`
      : parsed.pathname;
    const rawSearch = parsed.search ? parsed.search.slice(1) : '';
    const sanitizedSearch = rawSearch ? `?${sanitizeQueryPairs(rawSearch, redactString)}` : '';
    let sanitizedHash = parsed.hash || '';
    if (sanitizedHash.length > 1) {
      const frag = sanitizedHash.slice(1);
      if (frag.includes('=')) {
        sanitizedHash = `#${sanitizeQueryPairs(frag, redactString)}`;
      } else {
        sanitizedHash = `#${scrubStringInternal(frag, redactString)}`;
      }
    }
    return scrubStringInternal(`${base}${sanitizedSearch}${sanitizedHash}`, redactString);
  } catch {
    const qIdx = raw.indexOf('?');
    if (qIdx !== -1) {
      const hashIdx = raw.indexOf('#', qIdx);
      const head = raw.slice(0, qIdx);
      const query = hashIdx === -1 ? raw.slice(qIdx + 1) : raw.slice(qIdx + 1, hashIdx);
      const hash = hashIdx === -1 ? '' : raw.slice(hashIdx);
      return scrubStringInternal(`${head}?${sanitizeQueryPairs(query, redactString)}${hash}`, redactString);
    }
    return scrubStringInternal(raw, redactString);
  }
};

const normalizeMime = (mimeType, contentType) => {
  const primary = String(mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (primary) return primary;
  return String(contentType ?? '').split(';')[0].trim().toLowerCase();
};

const isJsonMime = (mime) =>
  mime === 'application/json' ||
  mime === 'text/json' ||
  mime === 'application/graphql-response+json' ||
  mime === 'application/x-ndjson' ||
  mime === 'application/ndjson' ||
  mime === 'application/json-seq' ||
  mime.endsWith('+json');

export const classifyBodyCaptureEligibility = ({ mimeType, contentType, url, type, status } = {}) => {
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

  // Only treat GraphQL URLs without a JSON MIME type as capturable for XHR/Fetch,
  // never for HTML Document navigations that happen to live at a /graphql path.
  if (!isDocument && urlStr && GRAPHQL_URL_RE.test(urlStr)) {
    return { capturable: true, kind: 'json', reason: null };
  }

  // Capture text-like or unspecified-MIME Fetch/XHR responses too (many APIs return
  // JSON with `text/plain` or omit `response.mimeType`, and non-JSON text/CSV responses
  // are useful when explicitly inspecting a request body).
  if (isFetchLike && (!mime || TEXT_LIKE_MIME_RE.test(mime) || mime.startsWith('text/'))) {
    return { capturable: true, kind: 'text', reason: null };
  }

  return { capturable: false, kind: null, reason: 'binary_or_non_text' };
};

export const isCapturableJsonResponse = ({ mimeType, contentType, url, type, status } = {}) =>
  classifyBodyCaptureEligibility({ mimeType, contentType, url, type, status }).kind === 'json';

export const isCapturableResponseBody = ({ mimeType, contentType, url, type, status } = {}) =>
  classifyBodyCaptureEligibility({ mimeType, contentType, url, type, status }).capturable === true;

export const redactJsonSecrets = (value, { redactString } = {}) => {
  const seen = new WeakSet();

  const walk = (node, depth) => {
    if (node === null || node === undefined) return node;
    const t = typeof node;
    if (t === 'string') return scrubStringInternal(node, redactString);
    if (t === 'number' || t === 'boolean') return node;
    if (t !== 'object') return String(node);
    if (depth >= MAX_REDACT_DEPTH) return '[max-depth]';
    if (seen.has(node)) return '[circular]';

    seen.add(node);
    try {
      if (Array.isArray(node)) {
        return node.map((item) => walk(item, depth + 1));
      }
      const out = {};
      for (const [rawKey, val] of Object.entries(node)) {
        const key = scrubStringInternal(rawKey, redactString);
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
};

const extractSampleKeys = (arr) => {
  if (!Array.isArray(arr) || arr.length === 0) return [];
  for (let i = 0; i < Math.min(arr.length, 5); i += 1) {
    const item = arr[i];
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.keys(item).slice(0, 8);
    }
  }
  return [];
};

const findPrimaryCollection = (obj, prefix = '', depth = 0) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 2) return null;
  const preferredNames = ['items', 'results', 'records', 'edges', 'nodes', 'rows', 'list', 'entries', 'data'];
  let best = null;
  const consider = (pathStr, arr, priority) => {
    const hasObjects = arr.some((x) => x && typeof x === 'object' && !Array.isArray(x));
    const score = (hasObjects ? 1000 : 0) + priority * 10 + Math.min(arr.length, 500);
    if (!best || score > best.score) {
      best = { path: pathStr, arr, score };
    }
  };

  for (const [k, v] of Object.entries(obj)) {
    const nextPath = prefix ? `${prefix}.${k}` : k;
    const prefIdx = preferredNames.indexOf(k.toLowerCase());
    const priority = prefIdx >= 0 ? preferredNames.length - prefIdx : 0;
    if (Array.isArray(v)) {
      consider(nextPath, v, priority);
    } else if (v && typeof v === 'object' && depth < 2) {
      const nested = findPrimaryCollection(v, nextPath, depth + 1);
      if (nested && (!best || nested.score > best.score)) {
        best = nested;
      }
    }
  }
  return best;
};

export const summarizeJsonShape = (parsed) => {
  if (Array.isArray(parsed)) {
    const sampleKeys = extractSampleKeys(parsed);
    return {
      kind: 'array',
      rowCount: parsed.length,
      ...(sampleKeys.length > 0 ? { sampleKeys } : {}),
    };
  }
  if (parsed && typeof parsed === 'object') {
    const allKeys = Object.keys(parsed);
    const keys = allKeys.slice(0, 12);
    const collection = findPrimaryCollection(parsed);
    if (collection) {
      const sampleKeys = extractSampleKeys(collection.arr);
      return {
        kind: 'object',
        keys,
        ...(allKeys.length > keys.length ? { totalKeys: allKeys.length } : {}),
        collectionPath: collection.path,
        rowCount: collection.arr.length,
        ...(sampleKeys.length > 0 ? { sampleKeys } : {}),
      };
    }
    return {
      kind: 'object',
      keys,
      ...(allKeys.length > keys.length ? { totalKeys: allKeys.length } : {}),
    };
  }
  return { kind: parsed === null ? 'null' : typeof parsed };
};

const stripJsonPrefix = (text) => {
  const trimmed = text.trim();
  if (trimmed.startsWith(")]}'")) {
    const nl = trimmed.indexOf('\n');
    if (nl !== -1) return trimmed.slice(nl + 1).trim();
    const rest = trimmed.slice(4);
    return rest.startsWith(',') ? rest.slice(1).trim() : rest.trim();
  }
  return trimmed;
};

export const parseAndScrubResponseBody = (
  rawText,
  { base64Encoded = false, redactString, maxBodyBytes = NETWORK_CAPTURE_MAX_BODY_BYTES } = {}
) => {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  let text = rawText;
  if (base64Encoded) {
    if (rawText.length * 0.75 > maxBodyBytes * 1.15) {
      return { ok: false, reason: 'oversized' };
    }
    try {
      const buf = Buffer.from(rawText, 'base64');
      if (buf.length > maxBodyBytes) return { ok: false, reason: 'oversized' };
      text = buf.toString('utf8');
    } catch {
      return { ok: false, reason: 'invalid_base64' };
    }
  } else if (Buffer.byteLength(text, 'utf8') > maxBodyBytes) {
    return { ok: false, reason: 'oversized' };
  }

  const cleaned = stripJsonPrefix(text);
  if (!cleaned) return { ok: false, reason: 'empty' };
  const first = cleaned[0];
  if (first !== '{' && first !== '[' && first !== '"' && first !== '-' && !(first >= '0' && first <= '9') && cleaned !== 'true' && cleaned !== 'false' && cleaned !== 'null') {
    return { ok: false, reason: 'non_json' };
  }

  let parsedRaw;
  try {
    parsedRaw = JSON.parse(cleaned);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }

  const parsed = redactJsonSecrets(parsedRaw, { redactString });
  let jsonText;
  try {
    jsonText = JSON.stringify(parsed);
  } catch {
    return { ok: false, reason: 'serialize_failed' };
  }
  const byteLength = Buffer.byteLength(jsonText, 'utf8');
  if (byteLength > maxBodyBytes) {
    return { ok: false, reason: 'oversized', byteLength };
  }
  const shape = summarizeJsonShape(parsed);
  return { ok: true, parsed, jsonText, byteLength, shape };
};

export const parseAndScrubTextResponseBody = (
  rawText,
  { base64Encoded = false, redactString, maxBodyBytes = NETWORK_CAPTURE_MAX_BODY_BYTES } = {}
) => {
  if (typeof rawText !== 'string' || rawText.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  let text = rawText;
  if (base64Encoded) {
    const estBytes = Math.ceil(rawText.length * 0.75);
    if (estBytes > maxBodyBytes * 1.15) {
      return { ok: false, reason: 'oversized', byteLength: estBytes };
    }
    try {
      const buf = Buffer.from(rawText, 'base64');
      if (buf.length > maxBodyBytes) return { ok: false, reason: 'oversized', byteLength: buf.length };
      text = buf.toString('utf8');
    } catch {
      return { ok: false, reason: 'invalid_base64' };
    }
  } else {
    const rawBytes = Buffer.byteLength(text, 'utf8');
    if (rawBytes > maxBodyBytes) {
      return { ok: false, reason: 'oversized', byteLength: rawBytes };
    }
  }
  // Reject binary payloads containing NUL bytes.
  if (text.includes('\u0000')) {
    return { ok: false, reason: 'binary_or_non_text' };
  }
  const scrubbed = scrubStringInternal(text, redactString);
  const byteLength = Buffer.byteLength(scrubbed, 'utf8');
  if (byteLength > maxBodyBytes) {
    return { ok: false, reason: 'oversized', byteLength };
  }
  return { ok: true, text: scrubbed, byteLength };
};

const parseJsonPathSegments = (dotPath) => {
  const raw = String(dotPath ?? '').trim().replace(/^\$\.?/, '');
  if (!raw) return [];
  const segments = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '.') {
      i += 1;
      continue;
    }
    if (raw[i] === '[') {
      const close = raw.indexOf(']', i + 1);
      if (close === -1) break;
      let token = raw.slice(i + 1, close).trim();
      if (
        (token.startsWith('"') && token.endsWith('"')) ||
        (token.startsWith("'") && token.endsWith("'"))
      ) {
        token = token.slice(1, -1);
      } else if (/^\d+$/.test(token)) {
        token = Number(token);
      }
      segments.push(token);
      i = close + 1;
      continue;
    }
    let end = i;
    while (end < raw.length && raw[end] !== '.' && raw[end] !== '[') {
      end += 1;
    }
    const part = raw.slice(i, end);
    if (part) segments.push(part);
    i = end;
  }
  return segments;
};

const resolveJsonPath = (value, dotPath) => {
  const segments = parseJsonPathSegments(dotPath);
  if (segments.length === 0) return { found: true, value };
  let current = value;
  for (const seg of segments) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return { found: false, value: undefined };
    }
    if (Array.isArray(current)) {
      const idx = typeof seg === 'number' ? seg : /^\d+$/.test(String(seg)) ? Number(seg) : -1;
      if (idx < 0 || idx >= current.length) return { found: false, value: undefined };
      current = current[idx];
    } else {
      const key = String(seg);
      if (!Object.prototype.hasOwnProperty.call(current, key)) {
        return { found: false, value: undefined };
      }
      current = current[key];
    }
  }
  return { found: true, value: current };
};

export const extractJsonPath = (value, dotPath) => resolveJsonPath(value, dotPath).value;

const formatByteSize = (bytes) => {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KiB`;
};

const formatShapeBadge = (shape, hasJsonBody, { hasTextBody = false, byteLength = null } = {}) => {
  if (!shape && !hasJsonBody) {
    if (hasTextBody) {
      const sz = formatByteSize(byteLength);
      return sz ? `[TEXT: ${sz}]` : '[TEXT]';
    }
    return '';
  }
  if (!shape) return '[JSON]';
  if (typeof shape.rowCount === 'number') {
    const unit = shape.rowCount === 1 ? 'row' : 'rows';
    const sample =
      Array.isArray(shape.sampleKeys) && shape.sampleKeys.length > 0
        ? ` (${shape.sampleKeys.slice(0, 5).join(', ')})`
        : '';
    const loc = shape.collectionPath ? ` @ ${shape.collectionPath}` : '';
    return `[JSON: ${shape.rowCount} ${unit}${sample}${loc}]`;
  }
  if (Array.isArray(shape.keys) && shape.keys.length > 0) {
    const suffix = shape.totalKeys && shape.totalKeys > shape.keys.length ? ',…' : '';
    return `[JSON: keys=${shape.keys.slice(0, 6).join(',')}${suffix}]`;
  }
  return `[JSON: ${shape.kind || 'value'}]`;
};

const getEntryBody = (entry, redactString) => {
  if (entry.jsonBody !== undefined) {
    return { hasBody: true, kind: 'json', value: redactJsonSecrets(entry.jsonBody, { redactString }) };
  }
  if (typeof entry.jsonText === 'string' && entry.jsonText) {
    const res = parseAndScrubResponseBody(entry.jsonText, { redactString });
    if (res.ok) return { hasBody: true, kind: 'json', value: res.parsed };
  }
  if (typeof entry.textBody === 'string') {
    return { hasBody: true, kind: 'text', text: scrubStringInternal(entry.textBody, redactString) };
  }
  return { hasBody: false, kind: null, value: undefined, text: undefined };
};

export const inferBodyUnavailableReason = (entry = {}) => {
  if (typeof entry.bodyUnavailableReason === 'string' && entry.bodyUnavailableReason.trim()) {
    return {
      reason: entry.bodyUnavailableReason.trim(),
      detail: typeof entry.bodyUnavailableDetail === 'string' ? entry.bodyUnavailableDetail.trim() : '',
    };
  }
  if (entry.failed && (entry.status === null || entry.status === undefined)) {
    return { reason: 'failed', detail: entry.errorText || 'network request failed' };
  }
  if (entry.status === null || entry.status === undefined) {
    return { reason: 'pending', detail: 'request is still in flight' };
  }
  const elig = classifyBodyCaptureEligibility({
    mimeType: entry.mimeType,
    contentType: entry.responseContentType || entry.contentType,
    url: entry.url,
    type: entry.type,
    status: entry.status,
  });
  if (!elig.capturable && elig.reason) {
    return { reason: elig.reason, detail: '' };
  }
  return { reason: 'unavailable', detail: '' };
};

export const formatBodyUnavailableNote = (entry = {}) => {
  const { reason, detail } = inferBodyUnavailableReason(entry);
  const mime = normalizeMime(entry.mimeType, entry.responseContentType || entry.contentType);
  const suffix = detail ? ` (${detail})` : '';
  switch (reason) {
    case 'body_too_large':
    case 'oversized':
      return `(response body not captured: exceeded ${Math.round(NETWORK_CAPTURE_MAX_BODY_BYTES / 1024)} KiB capture cap${suffix})`;
    case 'no_content':
      return `(response body not captured: HTTP ${entry.status ?? 204} has no response body)`;
    case 'empty':
      return `(response body empty: 0 bytes${suffix})`;
    case 'binary_or_non_text':
      return `(response body not captured: non-text/binary response${mime ? ` "${mime}"` : ''}${entry.type ? ` (${entry.type})` : ''}${suffix})`;
    case 'streaming':
      return `(response body not captured: streaming/SSE response${suffix})`;
    case 'analytics_or_beacon':
      return `(response body not captured: analytics/beacon endpoint skipped${suffix})`;
    case 'evicted':
      return `(response body not captured: evicted from in-memory capture ring buffer${suffix})`;
    case 'debugger_detached':
      return `(response body not captured: debugger was detached${suffix})`;
    case 'page_navigated':
      return `(response body not captured: page navigated while reading response body${suffix})`;
    case 'evicted_or_pre_attach':
      return `(response body not captured: unavailable in browser buffer — request may have completed before debugger attached or been evicted by Chrome${suffix})`;
    case 'cdp_unavailable':
      return `(response body not captured: CDP Network.getResponseBody failed${suffix})`;
    case 'pending':
      return `(response body not captured: request is still in flight${suffix})`;
    case 'failed':
      return `(response body not captured: request failed${suffix})`;
    case 'invalid_json':
    case 'non_json':
      return `(response body not captured: response was not valid JSON${suffix})`;
    default:
      return `(response body not captured${suffix ? `: ${detail}` : ': body was not buffered by the browser debugger'})`;
  }
};

export const queryCapturedNetwork = (
  entries = [],
  {
    failedOnly = false,
    urlIncludes = '',
    method = '',
    jsonOnly = false,
    query = '',
    requestId = '',
    path: dotPath = '',
    limit = null,
    offset = 0,
    includeBody = false,
    allPages = false,
    currentPageEpoch = null,
    redactString,
  } = {}
) => {
  const list = Array.isArray(entries) ? entries : [];
  const normUrlIncludes = typeof urlIncludes === 'string' ? urlIncludes.trim().toLowerCase() : '';
  const normMethod = typeof method === 'string' ? method.trim().toUpperCase() : '';
  const normQuery = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const normRequestId = requestId !== null && requestId !== undefined ? String(requestId).trim() : '';
  const normPath = typeof dotPath === 'string' ? dotPath.trim() : '';
  const startOffset = Number.isFinite(Number(offset)) && Number(offset) > 0 ? Math.floor(Number(offset)) : 0;
  const maxLimit =
    limit !== null && limit !== undefined && Number.isFinite(Number(limit)) && Number(limit) >= 0
      ? Math.floor(Number(limit))
      : null;

  let maxObservedPageEpoch = null;
  for (const rawEntry of list) {
    if (rawEntry && typeof rawEntry === 'object' && typeof rawEntry.pageEpoch === 'number' && Number.isFinite(rawEntry.pageEpoch)) {
      if (maxObservedPageEpoch === null || rawEntry.pageEpoch > maxObservedPageEpoch) {
        maxObservedPageEpoch = rawEntry.pageEpoch;
      }
    }
  }
  const explicitPageEpoch =
    currentPageEpoch !== null && currentPageEpoch !== undefined && Number.isFinite(Number(currentPageEpoch))
      ? Number(currentPageEpoch)
      : null;
  const effectivePageEpoch =
    explicitPageEpoch !== null && maxObservedPageEpoch !== null
      ? Math.max(explicitPageEpoch, maxObservedPageEpoch)
      : maxObservedPageEpoch;
  const scopeToCurrentPage = allPages !== true && !normRequestId && effectivePageEpoch !== null;

  const detailMode = Boolean(normRequestId || includeBody === true || normPath);
  const slicePayloadArray = Boolean(normRequestId || normPath);
  const filtered = [];
  let hiddenEarlierPageCount = 0;

  for (const rawEntry of list) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    if (
      scopeToCurrentPage &&
      typeof rawEntry.pageEpoch === 'number' &&
      Number.isFinite(rawEntry.pageEpoch) &&
      rawEntry.pageEpoch < effectivePageEpoch
    ) {
      hiddenEarlierPageCount += 1;
      continue;
    }
    if (failedOnly === true && rawEntry.failed !== true) continue;

    const sanitizedUrl = sanitizeCapturedUrl(rawEntry.url || '', { redactString });
    const entryMethod = String(rawEntry.method || 'GET').toUpperCase();
    const entryReqId = String(rawEntry.requestId ?? '');

    if (normRequestId && entryReqId !== normRequestId) continue;
    if (normMethod && entryMethod !== normMethod) continue;
    if (normUrlIncludes && !sanitizedUrl.toLowerCase().includes(normUrlIncludes)) continue;

    const hasJson =
      rawEntry.hasJsonBody === true ||
      rawEntry.jsonBody !== undefined ||
      typeof rawEntry.jsonText === 'string';
    const hasText =
      !hasJson &&
      (rawEntry.hasTextBody === true || typeof rawEntry.textBody === 'string');
    if (
      jsonOnly === true &&
      !hasJson &&
      !isCapturableJsonResponse({
        mimeType: rawEntry.mimeType,
        contentType: rawEntry.responseContentType || rawEntry.contentType,
        url: rawEntry.url,
        type: rawEntry.type,
        status: rawEntry.status,
      })
    ) {
      continue;
    }

    let cachedBody = null;
    const ensureBody = () => {
      if (!cachedBody) cachedBody = getEntryBody(rawEntry, redactString);
      return cachedBody;
    };

    if (normQuery) {
      const badge = formatShapeBadge(rawEntry.jsonShape, hasJson, {
        hasTextBody: hasText,
        byteLength: rawEntry.byteLength,
      });
      const metaHaystack = `${entryReqId} ${entryMethod} ${rawEntry.status ?? ''} ${sanitizedUrl} ${badge}`.toLowerCase();
      let matched = metaHaystack.includes(normQuery);
      if (!matched && (hasJson || hasText)) {
        const body = ensureBody();
        if (body.hasBody) {
          if (body.kind === 'text') {
            matched = String(body.text ?? '').toLowerCase().includes(normQuery);
          } else {
            try {
              matched = JSON.stringify(body.value).toLowerCase().includes(normQuery);
            } catch {
              matched = false;
            }
          }
        }
      }
      if (!matched) continue;
    }

    const sanitizedEntry = {
      ...rawEntry,
      requestId: entryReqId,
      method: entryMethod,
      url: sanitizedUrl,
      hasJsonBody: hasJson,
      hasTextBody: hasText,
      jsonShape: rawEntry.jsonShape ?? null,
    };
    delete sanitizedEntry.jsonBody;
    delete sanitizedEntry.jsonText;
    delete sanitizedEntry.textBody;

    if (detailMode) {
      const body = ensureBody();
      if (body.hasBody && body.kind === 'json') {
        let extracted = body.value;
        let pathFound = true;
        if (normPath) {
          const resolved = resolveJsonPath(body.value, normPath);
          pathFound = resolved.found;
          extracted = resolved.value;
        }
        let sliceMeta = null;
        if (slicePayloadArray && pathFound && Array.isArray(extracted) && (startOffset > 0 || maxLimit !== null)) {
          const totalItems = extracted.length;
          const sliced =
            maxLimit !== null ? extracted.slice(startOffset, startOffset + maxLimit) : extracted.slice(startOffset);
          sliceMeta = { totalItems, offset: startOffset, count: sliced.length };
          extracted = sliced;
        }
        sanitizedEntry.jsonBody = extracted;
        sanitizedEntry.pathFound = pathFound;
        if (sliceMeta) sanitizedEntry.slice = sliceMeta;
      } else if (body.hasBody && body.kind === 'text') {
        sanitizedEntry.textBody = body.text;
        if (normPath) sanitizedEntry.pathFound = false;
      } else {
        const diag = inferBodyUnavailableReason(rawEntry);
        sanitizedEntry.bodyUnavailableReason = diag.reason;
        if (diag.detail) sanitizedEntry.bodyUnavailableDetail = scrubStringInternal(diag.detail, redactString);
      }
    }

    filtered.push(sanitizedEntry);
  }

  let pageEntries = filtered;
  if (!slicePayloadArray && (startOffset > 0 || maxLimit !== null)) {
    pageEntries =
      maxLimit !== null ? filtered.slice(startOffset, startOffset + maxLimit) : filtered.slice(startOffset);
  }

  return {
    mode: detailMode ? 'detail' : 'list',
    entries: pageEntries,
    totalCount: list.length,
    matchedCount: filtered.length,
    hiddenEarlierPageCount,
    ...(effectivePageEpoch !== null ? { currentPageEpoch: effectivePageEpoch } : {}),
    filters: {
      failedOnly: failedOnly === true,
      urlIncludes: normUrlIncludes,
      method: normMethod,
      jsonOnly: jsonOnly === true,
      query: normQuery,
      requestId: normRequestId,
      path: normPath,
      limit: maxLimit,
      offset: startOffset,
      includeBody: includeBody === true,
      allPages: allPages === true,
    },
  };
};

const formatEntryLine = (entry) => {
  const status =
    entry.status !== null && entry.status !== undefined
      ? `${entry.status}${entry.statusText ? ` ${entry.statusText}` : ''}`
      : entry.failed
        ? 'FAILED'
        : 'pending';
  const extra = [entry.type, entry.errorText].filter(Boolean).join(' · ');
  const reqPrefix = entry.requestId ? `[${entry.requestId}] ` : '';
  const badge = formatShapeBadge(entry.jsonShape, entry.hasJsonBody, {
    hasTextBody: entry.hasTextBody === true || typeof entry.textBody === 'string',
    byteLength: entry.byteLength,
  });
  return `${reqPrefix}${entry.method} ${status} ${entry.url}${extra ? ` (${extra})` : ''}${badge ? ` ${badge}` : ''}`;
};

export const formatCapturedNetworkOutput = (
  input,
  { tabId = '', maxChars = 24_000, redactString } = {}
) => {
  const result = Array.isArray(input)
    ? queryCapturedNetwork(input, { redactString })
    : input && typeof input === 'object'
      ? input
      : { mode: 'list', entries: [], totalCount: 0, matchedCount: 0, filters: {} };

  const entries = Array.isArray(result.entries) ? result.entries : [];
  const filters = result.filters || {};
  const tabLabel = tabId ? ` in tab ${tabId}` : '';
  const hiddenEarlier = Number(result.hiddenEarlierPageCount) || 0;
  const hiddenHint =
    hiddenEarlier > 0
      ? ` (${hiddenEarlier} earlier-page request${hiddenEarlier === 1 ? '' : 's'} hidden; pass all_pages: true to include ${hiddenEarlier === 1 ? 'it' : 'them'})`
      : '';

  if (entries.length === 0) {
    if (filters.requestId) {
      return scrubStringInternal(`No network request ${filters.requestId} found${tabLabel}.`, redactString);
    }
    const hasExtraFilter = Boolean(filters.urlIncludes || filters.method || filters.jsonOnly || filters.query);
    if (filters.failedOnly && !hasExtraFilter) {
      return `No failed network requests recorded${tabLabel}${hiddenHint}.`;
    }
    if (hasExtraFilter) {
      return `No matching network requests recorded${tabLabel}${hiddenHint}.`;
    }
    return `No network requests recorded${tabLabel}${hiddenHint}.`;
  }

  let rawOutput;
  if (result.mode === 'detail') {
    const blocks = entries.map((entry) => {
      const header = formatEntryLine(entry);
      if (entry.jsonBody === undefined && typeof entry.textBody === 'string') {
        if (filters.path) {
          return `${header}\n(path "${filters.path}" cannot be extracted from non-JSON text response)\n${entry.textBody}`;
        }
        return `${header}\n${entry.textBody}`;
      }
      if (entry.jsonBody === undefined && entry.pathFound !== false) {
        return `${header}\n${formatBodyUnavailableNote(entry)}`;
      }
      if (entry.pathFound === false) {
        return `${header}\n(path "${filters.path}" not found in captured JSON body)`;
      }
      const notes = [];
      if (filters.path) notes.push(`path=${filters.path}`);
      if (entry.slice) {
        notes.push(`showing ${entry.slice.count} of ${entry.slice.totalItems} items from offset ${entry.slice.offset}`);
      }
      const metaLine = notes.length > 0 ? `# ${notes.join(' · ')}\n` : '';
      let pretty;
      try {
        pretty = JSON.stringify(entry.jsonBody, null, 2);
      } catch {
        pretty = String(entry.jsonBody);
      }
      return `${header}\n${metaLine}${pretty}`;
    });
    rawOutput = blocks.join('\n\n');
  } else {
    const countLabel =
      result.matchedCount > entries.length
        ? `${entries.length} of ${result.matchedCount}`
        : `${entries.length}`;
    const distinctEpochs = new Set(
      entries
        .map((e) => e.pageEpoch)
        .filter((epoch) => typeof epoch === 'number' && Number.isFinite(epoch))
    );
    const showPageBoundaries = filters.allPages === true && distinctEpochs.size > 1;
    const lines = [];
    let lastEpoch = null;
    for (const entry of entries) {
      if (showPageBoundaries && typeof entry.pageEpoch === 'number' && entry.pageEpoch !== lastEpoch) {
        const isCurrent =
          typeof result.currentPageEpoch === 'number' && entry.pageEpoch === result.currentPageEpoch;
        const pageLabel = isCurrent ? 'current page' : `earlier page #${entry.pageEpoch}`;
        lines.push(`--- ${pageLabel} ---`);
        lastEpoch = entry.pageEpoch;
      }
      lines.push(formatEntryLine(entry));
    }
    const earlierSuffix =
      hiddenEarlier > 0
        ? ` · ${hiddenEarlier} earlier-page request${hiddenEarlier === 1 ? '' : 's'} hidden (pass all_pages: true)`
        : '';
    rawOutput = [`Network requests${tabLabel} (${countLabel}${earlierSuffix}):`, ...lines].join('\n');
  }

  // Always scrub secrets BEFORE truncating so partial secret substrings never survive.
  const scrubbed = scrubStringInternal(rawOutput, redactString);
  const limitChars = Math.max(256, Number(maxChars) || 24_000);
  if (scrubbed.length <= limitChars) return scrubbed;
  const notice = `\n… (truncated at ${limitChars} chars; pass request_id, path, offset, or limit to narrow)`;
  return `${scrubbed.slice(0, Math.max(0, limitChars - notice.length))}${notice}`;
};

const shouldTrackInFlight = (type, url) => {
  const t = String(type ?? '').trim().toLowerCase();
  if (t && t !== 'fetch' && t !== 'xhr') return false;
  const u = String(url ?? '').trim();
  if (u) {
    if (STREAMING_URL_RE.test(u)) return false;
    if (ANALYTICS_OR_BEACON_RE.test(u)) return false;
  }
  return true;
};

export const createInFlightNetworkTracker = ({ staleMs = 15_000 } = {}) => {
  const maxAgeMs = Math.max(500, Number(staleMs) || 15_000);
  const inFlight = new Map(); // requestId -> { startedAt, startSeq, url, type }
  const waiters = new Set(); // { afterSeq, resolve, timer }
  let seq = 0;
  let lastStartedAt = 0;
  let lastFinishedAt = 0;

  const pruneStale = (now = Date.now()) => {
    for (const [id, entry] of inFlight.entries()) {
      if (now - entry.startedAt >= maxAgeMs) {
        inFlight.delete(id);
      }
    }
  };

  const hasMatchingInFlight = (afterSeq) => {
    for (const entry of inFlight.values()) {
      if (entry.startSeq > afterSeq) return true;
    }
    return false;
  };

  const getState = () => {
    pruneStale();
    return {
      count: inFlight.size,
      seq,
      lastStartedAt,
      lastFinishedAt,
    };
  };

  const finishWaiter = (waiter, { quiet, timedOut }) => {
    if (!waiters.has(waiter)) return;
    waiters.delete(waiter);
    clearTimeout(waiter.timer);
    clearTimeout(waiter.quietTimer);
    waiter.resolve({ quiet, timedOut, state: getState() });
  };

  const settleWaiters = () => {
    pruneStale();
    for (const waiter of [...waiters]) {
      if (!hasMatchingInFlight(waiter.afterSeq)) {
        if (waiter.quietMs <= 0) {
          finishWaiter(waiter, { quiet: true, timedOut: false });
        } else if (!waiter.quietTimer) {
          waiter.quietTimer = setTimeout(() => {
            waiter.quietTimer = null;
            pruneStale();
            if (!hasMatchingInFlight(waiter.afterSeq)) {
              finishWaiter(waiter, { quiet: true, timedOut: false });
            }
          }, waiter.quietMs);
        }
      }
    }
  };

  const onRequestStart = (requestId, type = '', url = '') => {
    const id = String(requestId ?? '');
    if (!id || !shouldTrackInFlight(type, url)) return false;
    const now = Date.now();
    pruneStale(now);
    seq += 1;
    lastStartedAt = now;
    inFlight.set(id, {
      startedAt: now,
      startSeq: seq,
      type: String(type || ''),
      url: String(url || ''),
    });
    for (const waiter of waiters) {
      if (seq > waiter.afterSeq && waiter.quietTimer) {
        clearTimeout(waiter.quietTimer);
        waiter.quietTimer = null;
      }
    }
    return true;
  };

  const onRequestEnd = (requestId) => {
    const id = String(requestId ?? '');
    if (!id) return false;
    const existed = inFlight.delete(id);
    if (existed) {
      lastFinishedAt = Date.now();
      settleWaiters();
    }
    return existed;
  };

  const clear = () => {
    inFlight.clear();
    for (const waiter of [...waiters]) {
      finishWaiter(waiter, { quiet: true, timedOut: false });
    }
  };

  const waitForQuiet = ({ afterSeq = 0, maxWaitMs = 1_500, quietMs = 0 } = {}) => {
    const threshold = Number.isFinite(Number(afterSeq)) ? Number(afterSeq) : 0;
    const quietWindowMs = Math.max(0, Number.isFinite(Number(quietMs)) ? Number(quietMs) : 0);
    const waitMs = Math.max(0, Number(maxWaitMs) || 0);
    pruneStale();
    const active = hasMatchingInFlight(threshold);
    if (!active) {
      if (quietWindowMs <= 0 || seq <= threshold) {
        return Promise.resolve({ quiet: true, timedOut: false, state: getState() });
      }
      const elapsed = lastFinishedAt > 0 ? Date.now() - lastFinishedAt : quietWindowMs;
      const remainingQuiet = Math.max(0, quietWindowMs - elapsed);
      if (remainingQuiet <= 0) {
        return Promise.resolve({ quiet: true, timedOut: false, state: getState() });
      }
      if (waitMs <= 0) {
        return Promise.resolve({ quiet: true, timedOut: false, state: getState() });
      }
      return new Promise((resolve) => {
        const waiter = {
          afterSeq: threshold,
          quietMs: quietWindowMs,
          resolve,
          timer: null,
          quietTimer: null,
        };
        waiter.timer = setTimeout(() => {
          pruneStale();
          const quiet = !hasMatchingInFlight(threshold);
          finishWaiter(waiter, { quiet, timedOut: !quiet });
        }, waitMs);
        waiter.timer.unref?.();
        waiter.quietTimer = setTimeout(() => {
          waiter.quietTimer = null;
          pruneStale();
          if (!hasMatchingInFlight(threshold)) {
            finishWaiter(waiter, { quiet: true, timedOut: false });
          }
        }, Math.min(remainingQuiet, waitMs));
        waiters.add(waiter);
      });
    }
    if (waitMs <= 0) {
      return Promise.resolve({ quiet: false, timedOut: true, state: getState() });
    }
    return new Promise((resolve) => {
      const waiter = {
        afterSeq: threshold,
        quietMs: quietWindowMs,
        resolve,
        timer: null,
        quietTimer: null,
      };
      waiter.timer = setTimeout(() => {
        pruneStale();
        const quiet = !hasMatchingInFlight(threshold);
        finishWaiter(waiter, { quiet, timedOut: !quiet });
      }, waitMs);
      waiter.timer.unref?.();
      waiters.add(waiter);
    });
  };

  return {
    onRequestStart,
    onRequestEnd,
    clear,
    getState,
    waitForQuiet,
  };
};
