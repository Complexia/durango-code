// Pure Node Authenticated Same-Origin API Shortcut + WebMCP/OpenAPI Discovery.
// Zero Electron imports so it runs in both Electron main and plain Node tests.
import {
  extractJsonPath,
  parseAndScrubResponseBody,
  redactJsonSecrets,
  sanitizeCapturedUrl,
} from './network-capture.js';
import { redactSecrets } from '../secret-requests.js';

export const API_INDEX_MAX_ENDPOINTS_PER_ORIGIN = 100;
export const API_INDEX_MAX_ORIGINS = 50;
export const API_INDEX_MAX_GRAPHQL_OPS = 10;
export const API_INDEX_MAX_BODY_KEYS = 12;
export const API_DEFAULT_TIMEOUT_MS = 15_000;
export const API_MAX_TIMEOUT_MS = 30_000;
export const API_DISCOVERY_DEFAULT_TIMEOUT_MS = 4_000;
export const API_RESPONSE_MAX_BYTES = 256 * 1024;
export const API_REQUEST_BODY_MAX_BYTES = 512 * 1024;

export const ALLOWED_API_METHODS = Object.freeze(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_METHOD_SET = new Set(ALLOWED_API_METHODS);
const MUTATING_METHOD_SET = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const CSRF_HEADER_NAME_RE =
  /^(?:x-csrf-token|x-xsrf-token|csrf-token|x-requested-with|x-apollo-operation-name|apollo-require-preflight)$/i;
const CSRF_TOKEN_CARRYING_HEADER_RE = /^(?:x-csrf-token|x-xsrf-token|csrf-token|x-xsrf|x-csrf)$/i;

const FORBIDDEN_REQUEST_HEADER_EXACT = new Set([
  'cookie',
  'cookie2',
  'set-cookie',
  'host',
  'origin',
  'referer',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'dnt',
  'expect',
  'date',
  'via',
]);
const FORBIDDEN_REQUEST_HEADER_PREFIXES = ['sec-', 'proxy-', 'access-control-request-'];

const SENSITIVE_BODY_KEY_RE =
  /^(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|csrf[_-]?token|xsrf[_-]?token|x[-_]?auth[-_]?token|session[_-]?id|(?:[a-z0-9_-]+[_-])?api[_-]?key|secret|secret[_-]?key|[a-z0-9_-]+_secret|(?:client|signing|webhook|token|app|shared|api|auth|jwt|oauth|hmac|master|encryption)[_-]?secret|private[_-]?key|password|passwd|pwd|passphrase|cookies?|set[-_]?cookie|authorization|bearer|jwt|credentials?)$/i;

const UNSAFE_RESPONSE_HEADER_RE =
  /^(?:set-cookie2?|cookie|authorization|proxy-authenticate|www-authenticate)$|(?:token|secret|password|credential|session|api-?key|auth)/i;

const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OBJECT_ID_SEGMENT_RE = /^[0-9a-f]{24}$/i;
const NUMERIC_SEGMENT_RE = /^\d+$/;

const GRAPHQL_OP_RE = /\b(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
const VALID_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const DSR_REF_RE = /dsr_[a-zA-Z0-9_-]+/g;
const BEARER_VALUE_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const BASIC_AUTH_VALUE_RE = /\b(Basic)\s+[A-Za-z0-9+/=]{6,}/gi;
const COOKIE_HEADER_LINE_RE = /\b((?:Set-)?Cookie2?)\s*:\s*[^\r\n]+/gi;
const JSON_SENSITIVE_KV_RE =
  /("(?:access_token|refresh_token|id_token|auth_token|session_token|api_key|apikey|client_secret|secret_key|secret|password|passwd|pwd|passphrase|csrf_token|xsrf_token|session_id|private_key|signing_secret|webhook_secret|authorization|cookie|cookies|set-cookie|set_cookie|token|bearer|jwt|credential|credentials)"\s*:\s*)"(?:\\.|[^"\\])*"/gi;
const JSON_SENSITIVE_KV_TRUNCATED_RE =
  /("(?:access_token|refresh_token|id_token|auth_token|session_token|api_key|apikey|client_secret|secret_key|secret|password|passwd|pwd|passphrase|csrf_token|xsrf_token|session_id|private_key|signing_secret|webhook_secret|authorization|cookie|cookies|set-cookie|set_cookie|token|bearer|jwt|credential|credentials)"\s*:\s*)"(?:\\.|[^"\\])*$/gi;
const VENDOR_SECRET_RE =
  /(?:\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{12,}\b|\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\bdgo_[A-Za-z0-9_-]{8,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?\b|-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?(?:-----END [^\r\n]+-----|$))/g;

export const scrubUnparsedResponseText = (text, redactString) => {
  let out = String(text ?? '');
  if (!out) return '';
  out = out.replace(JSON_SENSITIVE_KV_RE, '$1"[redacted]"');
  out = out.replace(JSON_SENSITIVE_KV_TRUNCATED_RE, '$1"[redacted]');
  out = out.replace(BEARER_VALUE_RE, '$1 [redacted]');
  out = out.replace(BASIC_AUTH_VALUE_RE, '$1 [redacted]');
  out = out.replace(COOKIE_HEADER_LINE_RE, '$1: [redacted]');
  out = out.replace(VENDOR_SECRET_RE, '[redacted]');
  return makeCombinedRedactor(redactString)(out);
};

const clampTimeout = (value, fallback, max, min = 500) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

const makeCombinedRedactor = (redactString) => (text) => {
  let out = String(text ?? '');
  if (out.includes('dsr_')) {
    out = out.replace(DSR_REF_RE, '[redacted]');
  }
  if (/bearer\s/i.test(out)) {
    out = out.replace(BEARER_VALUE_RE, '$1 [redacted]');
  }
  const afterSecrets = redactSecrets(out);
  if (typeof afterSecrets === 'string') out = afterSecrets;
  if (typeof redactString === 'function') {
    const next = redactString(out);
    if (typeof next === 'string') out = next;
  }
  return out;
};

const scrubText = (text, redactString) => makeCombinedRedactor(redactString)(text);

const normalizeOrigin = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
};

const normalizeMime = (value) => {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  return raw.split(';')[0].trim().toLowerCase();
};

const isForbiddenHeaderName = (name) => {
  const lower = String(name ?? '').trim().toLowerCase();
  if (!lower) return true;
  if (FORBIDDEN_REQUEST_HEADER_EXACT.has(lower)) return true;
  return FORBIDDEN_REQUEST_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
};

const iterHeaderEntries = (headers) => {
  if (!headers) return [];
  if (Array.isArray(headers)) {
    const out = [];
    for (const item of headers) {
      if (Array.isArray(item) && item.length >= 2) {
        out.push([String(item[0] ?? ''), item[1]]);
      } else if (item && typeof item === 'object' && 'name' in item) {
        out.push([String(item.name ?? ''), item.value]);
      }
    }
    return out;
  }
  if (typeof headers === 'object') {
    return Object.entries(headers);
  }
  return [];
};

const extractSamplePath = (rawUrl, origin, redactString) => {
  const sanitized = sanitizeCapturedUrl(rawUrl, { redactString: makeCombinedRedactor(redactString) });
  if (!sanitized) return '/';
  if (origin && sanitized.startsWith(origin)) {
    const rest = sanitized.slice(origin.length);
    return (rest.startsWith('/') ? rest : `/${rest}`).slice(0, 240);
  }
  try {
    const u = new URL(sanitized);
    return `${u.pathname}${u.search}`.slice(0, 240) || '/';
  } catch {
    return sanitized.slice(0, 240);
  }
};

export const normalizeApiPathPattern = (pathname) => {
  const raw = String(pathname ?? '').trim();
  if (!raw || raw === '/') return '/';
  const normalized = raw
    .split('/')
    .map((segment) => {
      if (!segment) return '';
      if (UUID_SEGMENT_RE.test(segment)) return ':id';
      if (OBJECT_ID_SEGMENT_RE.test(segment)) return ':id';
      if (NUMERIC_SEGMENT_RE.test(segment)) return ':id';
      return segment;
    })
    .join('/');
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
};

const extractGraphqlOpNameFromItem = (item, redactString) => {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  if (typeof item.operationName === 'string' && item.operationName.trim()) {
    return scrubText(item.operationName.trim(), redactString).slice(0, 80);
  }
  if (typeof item.query === 'string' && item.query.trim()) {
    const match = GRAPHQL_OP_RE.exec(item.query);
    if (match?.[1]) {
      return scrubText(match[1], redactString).slice(0, 80);
    }
  }
  return null;
};

const extractSafeBodyMetadata = (method, postData, redactString) => {
  const graphqlOperations = [];
  const requestBodyKeys = [];
  if (postData === null || postData === undefined) {
    return { graphqlOperations, requestBodyKeys };
  }
  let parsed = null;
  if (typeof postData === 'string') {
    const trimmed = postData.trim();
    if (!trimmed || trimmed.length > API_RESPONSE_MAX_BYTES) {
      return { graphqlOperations, requestBodyKeys };
    }
    const first = trimmed[0];
    if (first !== '{' && first !== '[') {
      return { graphqlOperations, requestBodyKeys };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { graphqlOperations, requestBodyKeys };
    }
  } else if (typeof postData === 'object') {
    parsed = postData;
  } else {
    return { graphqlOperations, requestBodyKeys };
  }

  if (method === 'POST') {
    const items = Array.isArray(parsed) ? parsed.slice(0, API_INDEX_MAX_GRAPHQL_OPS) : [parsed];
    for (const item of items) {
      const op = extractGraphqlOpNameFromItem(item, redactString);
      if (op && !graphqlOperations.includes(op) && graphqlOperations.length < API_INDEX_MAX_GRAPHQL_OPS) {
        graphqlOperations.push(op);
      }
    }
  }

  if (
    (method === 'POST' || method === 'PUT' || method === 'PATCH') &&
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed)
  ) {
    for (const rawKey of Object.keys(parsed)) {
      if (requestBodyKeys.length >= API_INDEX_MAX_BODY_KEYS) break;
      const key = String(rawKey).trim();
      if (!key || SENSITIVE_BODY_KEY_RE.test(key)) continue;
      const safeKey = scrubText(key, redactString).slice(0, 64);
      if (safeKey && !requestBodyKeys.includes(safeKey)) {
        requestBodyKeys.push(safeKey);
      }
    }
  }

  return { graphqlOperations, requestBodyKeys };
};

const addUniqueCaseInsensitive = (list, value, maxLen = 16) => {
  if (!value || list.length >= maxLen) return;
  const lower = value.toLowerCase();
  if (list.some((item) => item.toLowerCase() === lower)) return;
  list.push(value);
};

const sortCsrfHeaderNames = (names) =>
  [...names].sort((a, b) => {
    const aToken = CSRF_TOKEN_CARRYING_HEADER_RE.test(a) ? 0 : 1;
    const bToken = CSRF_TOKEN_CARRYING_HEADER_RE.test(b) ? 0 : 1;
    if (aToken !== bToken) return aToken - bToken;
    return a.toLowerCase().localeCompare(b.toLowerCase());
  });

// ---- 1. Passive Same-Origin API Endpoint Index -------------------------------

export const createApiEndpointIndex = ({
  maxEndpointsPerOrigin = API_INDEX_MAX_ENDPOINTS_PER_ORIGIN,
  maxOrigins = API_INDEX_MAX_ORIGINS,
  redactString,
} = {}) => {
  const capPerOrigin = Math.max(1, Number(maxEndpointsPerOrigin) || API_INDEX_MAX_ENDPOINTS_PER_ORIGIN);
  const capOrigins = Math.max(1, Number(maxOrigins) || API_INDEX_MAX_ORIGINS);
  // Map<origin, Map<signature, entry>>
  const byOrigin = new Map();

  const touchOriginMap = (origin) => {
    let map = byOrigin.get(origin);
    if (map) {
      byOrigin.delete(origin);
      byOrigin.set(origin, map);
      return map;
    }
    map = new Map();
    byOrigin.set(origin, map);
    while (byOrigin.size > capOrigins) {
      const oldestOrigin = byOrigin.keys().next().value;
      if (oldestOrigin === undefined) break;
      byOrigin.delete(oldestOrigin);
    }
    return map;
  };

  const cloneEntry = (entry) => ({
    origin: entry.origin,
    method: entry.method,
    pattern: entry.pattern,
    samplePath: entry.samplePath,
    count: entry.count,
    lastSeenTs: entry.lastSeenTs,
    lastPageEpoch: entry.lastPageEpoch,
    contentType: entry.contentType,
    csrfHeaderNames: [...entry.csrfHeaderNames],
    graphqlOperations: [...entry.graphqlOperations],
    requestBodyKeys: [...entry.requestBodyKeys],
    lastStatus: entry.lastStatus,
    responseMimeType: entry.responseMimeType,
    responseShape: entry.responseShape,
  });

  const recordRequest = ({ method, url, type, requestHeaders, postData, pageEpoch = null } = {}) => {
    const resourceType = String(type ?? '').trim().toLowerCase();
    if (resourceType !== 'fetch' && resourceType !== 'xhr') return null;

    let parsedUrl;
    try {
      parsedUrl = new URL(String(url ?? '').trim());
    } catch {
      return null;
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null;

    const origin = parsedUrl.origin;
    const normMethod = String(method || 'GET').trim().toUpperCase();
    const pattern = normalizeApiPathPattern(parsedUrl.pathname);
    const key = `${normMethod} ${pattern}`;
    const samplePath = extractSamplePath(parsedUrl.toString(), origin, redactString);

    let contentType = '';
    const observedCsrf = [];
    for (const [rawName, rawValue] of iterHeaderEntries(requestHeaders)) {
      const headerName = String(rawName ?? '').trim();
      if (!headerName) continue;
      const lower = headerName.toLowerCase();
      if (lower === 'content-type' && typeof rawValue === 'string' && !contentType) {
        contentType = normalizeMime(rawValue);
      }
      // Strictly record CSRF header NAMES only — never read or store values.
      if (CSRF_HEADER_NAME_RE.test(headerName)) {
        addUniqueCaseInsensitive(observedCsrf, headerName, 12);
      }
    }

    const { graphqlOperations, requestBodyKeys } = extractSafeBodyMetadata(normMethod, postData, redactString);
    const originMap = touchOriginMap(origin);
    const now = Date.now();
    let entry = originMap.get(key);

    if (entry) {
      originMap.delete(key);
      entry.count += 1;
      entry.lastSeenTs = now;
      if (typeof pageEpoch === 'number' && Number.isFinite(pageEpoch)) {
        entry.lastPageEpoch = pageEpoch;
      }
      entry.samplePath = samplePath;
      if (contentType) entry.contentType = contentType;
      for (const h of observedCsrf) addUniqueCaseInsensitive(entry.csrfHeaderNames, h, 12);
      for (const op of graphqlOperations) {
        if (!entry.graphqlOperations.includes(op) && entry.graphqlOperations.length < API_INDEX_MAX_GRAPHQL_OPS) {
          entry.graphqlOperations.push(op);
        }
      }
      for (const k of requestBodyKeys) {
        if (!entry.requestBodyKeys.includes(k) && entry.requestBodyKeys.length < API_INDEX_MAX_BODY_KEYS) {
          entry.requestBodyKeys.push(k);
        }
      }
      originMap.set(key, entry);
    } else {
      entry = {
        origin,
        method: normMethod,
        pattern,
        samplePath,
        count: 1,
        lastSeenTs: now,
        lastPageEpoch: typeof pageEpoch === 'number' && Number.isFinite(pageEpoch) ? pageEpoch : null,
        contentType,
        csrfHeaderNames: observedCsrf,
        graphqlOperations,
        requestBodyKeys,
        lastStatus: null,
        responseMimeType: '',
        responseShape: null,
      };
      originMap.set(key, entry);
      while (originMap.size > capPerOrigin) {
        const oldestKey = originMap.keys().next().value;
        if (oldestKey === undefined) break;
        originMap.delete(oldestKey);
      }
    }

    return cloneEntry(entry);
  };

  const recordResponse = ({ method, url, status, mimeType, jsonShape } = {}) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(String(url ?? '').trim());
    } catch {
      return false;
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return false;

    const originMap = byOrigin.get(parsedUrl.origin);
    if (!originMap) return false;

    const normMethod = String(method || 'GET').trim().toUpperCase();
    const pattern = normalizeApiPathPattern(parsedUrl.pathname);
    const key = `${normMethod} ${pattern}`;
    const entry = originMap.get(key);
    if (!entry) return false;

    if (typeof status === 'number' && Number.isFinite(status)) {
      entry.lastStatus = status;
    }
    const normMime = normalizeMime(mimeType);
    if (normMime) {
      entry.responseMimeType = normMime;
    }
    if (jsonShape && typeof jsonShape === 'object') {
      entry.responseShape = jsonShape;
    }
    entry.lastSeenTs = Date.now();
    originMap.delete(key);
    originMap.set(key, entry);
    return true;
  };

  const list = ({ origin = '', method = '', urlIncludes = '', limit = 40 } = {}) => {
    const normOrigin = origin ? normalizeOrigin(origin) || String(origin).trim().replace(/\/+$/, '') : '';
    const normMethod = typeof method === 'string' ? method.trim().toUpperCase() : '';
    const normSub = typeof urlIncludes === 'string' ? urlIncludes.trim().toLowerCase() : '';
    const maxLimit =
      limit !== null && limit !== undefined && Number.isFinite(Number(limit)) && Number(limit) >= 0
        ? Math.floor(Number(limit))
        : 40;

    const results = [];
    const targetMaps = normOrigin
      ? byOrigin.has(normOrigin)
        ? [byOrigin.get(normOrigin)]
        : []
      : [...byOrigin.values()];

    for (const originMap of targetMaps) {
      for (const entry of originMap.values()) {
        if (normMethod && entry.method !== normMethod) continue;
        if (normSub) {
          const haystack = `${entry.origin}${entry.pattern} ${entry.samplePath} ${entry.graphqlOperations.join(' ')}`.toLowerCase();
          if (!haystack.includes(normSub)) continue;
        }
        results.push(cloneEntry(entry));
      }
    }

    results.sort((a, b) => {
      if (b.lastSeenTs !== a.lastSeenTs) return b.lastSeenTs - a.lastSeenTs;
      if (b.count !== a.count) return b.count - a.count;
      return a.pattern.localeCompare(b.pattern);
    });

    return results.slice(0, maxLimit);
  };

  const getCsrfHintsForOrigin = (origin) => {
    const normOrigin = normalizeOrigin(origin) || String(origin ?? '').trim().replace(/\/+$/, '');
    if (!normOrigin) return [];
    const originMap = byOrigin.get(normOrigin);
    if (!originMap) return [];
    const names = [];
    for (const entry of originMap.values()) {
      for (const name of entry.csrfHeaderNames) {
        addUniqueCaseInsensitive(names, name, 12);
      }
    }
    return sortCsrfHeaderNames(names);
  };

  const clear = () => {
    byOrigin.clear();
  };

  return {
    recordRequest,
    recordResponse,
    list,
    getCsrfHintsForOrigin,
    clear,
  };
};

// ---- 2. In-Page Structured Interface Discovery -------------------------------

const DISCOVERY_PAGE_SCRIPT = `(async () => {
  const out = {
    url: String(location.href || ''),
    origin: String(location.origin || ''),
    webMcpAvailable: false,
    webMcpTools: [],
    apiLinks: [],
    jsonLdActions: [],
    csrf: {
      hasMetaCsrf: false,
      metaNames: [],
      hasXsrfCookie: false,
      cookieNames: [],
    },
  };

  const clip = (s, max) => {
    const str = typeof s === 'string' ? s.trim() : '';
    return str.length > max ? str.slice(0, max) : str;
  };

  const cloneBounded = (val, depth = 0) => {
    if (val === null || val === undefined) return val;
    const t = typeof val;
    if (t === 'string') return clip(val, 400);
    if (t === 'number' || t === 'boolean') return val;
    if (t !== 'object') return undefined;
    if (depth >= 5) return '[max-depth]';
    if (Array.isArray(val)) return val.slice(0, 25).map((item) => cloneBounded(item, depth + 1));
    const res = {};
    const keys = Object.keys(val).slice(0, 25);
    for (const k of keys) {
      const next = cloneBounded(val[k], depth + 1);
      if (next !== undefined) res[k] = next;
    }
    return res;
  };

  // 1. WebMCP (navigator.modelContext)
  try {
    const mc = navigator && navigator.modelContext;
    if (mc && typeof mc === 'object') {
      out.webMcpAvailable = true;
      let rawTools = null;
      if (typeof mc.getTools === 'function') {
        rawTools = await mc.getTools();
      } else if (typeof mc.listTools === 'function') {
        rawTools = await mc.listTools();
      } else if (mc.tools !== undefined) {
        rawTools = mc.tools;
      }
      if (rawTools && typeof rawTools === 'object' && Array.isArray(rawTools.tools)) {
        rawTools = rawTools.tools;
      }
      const list = [];
      if (Array.isArray(rawTools)) {
        for (const item of rawTools) list.push(item);
      } else if (rawTools instanceof Map) {
        for (const [k, v] of rawTools.entries()) {
          list.push(v && typeof v === 'object' ? { name: v.name || k, ...v } : { name: String(k) });
        }
      } else if (rawTools && typeof rawTools === 'object') {
        for (const [k, v] of Object.entries(rawTools)) {
          list.push(v && typeof v === 'object' ? { name: v.name || k, ...v } : { name: String(k) });
        }
      }
      const seenTools = new Set();
      for (const tool of list) {
        if (out.webMcpTools.length >= 40) break;
        if (!tool || typeof tool !== 'object') continue;
        const name = clip(String(tool.name || ''), 120);
        if (!name || seenTools.has(name)) continue;
        seenTools.add(name);
        const description = clip(String(tool.description || ''), 400);
        const schema = tool.inputSchema ?? tool.parameters ?? tool.schema ?? null;
        out.webMcpTools.push({
          name,
          description,
          inputSchema: schema && typeof schema === 'object' ? cloneBounded(schema, 0) : null,
        });
      }
    }
  } catch {}

  // 2. OpenAPI / API Links (same-origin only)
  try {
    const linkRelTargets = new Set(['describedby', 'service-desc', 'api', 'openapi']);
    const apiAnchorRe = /(?:^|\\/)((?:openapi|swagger)(?:\\.json|\\.ya?ml)?|api-docs)(?:\\/|$)/i;
    const seenLinks = new Set();
    const pushLink = (href, rel, type, title) => {
      if (out.apiLinks.length >= 10 || !href) return;
      try {
        const u = new URL(href, location.href);
        if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin !== location.origin) return;
        const key = u.pathname + u.search;
        if (seenLinks.has(key)) return;
        seenLinks.add(key);
        out.apiLinks.push({
          url: u.toString(),
          path: key,
          rel: clip(String(rel || ''), 40),
          type: clip(String(type || ''), 80),
          title: clip(String(title || ''), 120),
        });
      } catch {}
    };

    const linkEls = document.querySelectorAll('link[rel][href]');
    for (const el of linkEls) {
      if (out.apiLinks.length >= 10) break;
      const relTokens = String(el.getAttribute('rel') || '')
        .toLowerCase()
        .split(/\\s+/)
        .filter(Boolean);
      const matchedRel = relTokens.find((token) => linkRelTargets.has(token));
      if (matchedRel) {
        pushLink(el.getAttribute('href'), matchedRel, el.getAttribute('type'), el.getAttribute('title'));
      }
    }

    const anchorEls = document.querySelectorAll('a[href]');
    for (const el of anchorEls) {
      if (out.apiLinks.length >= 10) break;
      const href = el.getAttribute('href');
      if (!href) continue;
      try {
        const u = new URL(href, location.href);
        if (u.origin === location.origin && apiAnchorRe.test(u.pathname)) {
          pushLink(href, 'openapi-link', '', el.textContent || el.getAttribute('title') || '');
        }
      } catch {}
    }
  } catch {}

  // 3. JSON-LD potentialAction discovery
  try {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    const seenActions = new Set();
    const isSameOriginHttpTarget = (raw) => {
      if (!raw) return false;
      try {
        const u = new URL(raw, location.href);
        return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === location.origin;
      } catch {
        return false;
      }
    };
    const collectAction = (act) => {
      if (out.jsonLdActions.length >= 15 || !act || typeof act !== 'object') return;
      if (Array.isArray(act)) {
        for (const item of act) collectAction(item);
        return;
      }
      const rawType = Array.isArray(act['@type']) ? act['@type'].join(',') : String(act['@type'] || '');
      const name = clip(String(act.name || ''), 120);
      const rawTarget = act.target;
      let target = '';
      let urlTemplate = '';
      let httpMethod = clip(String(act.httpMethod || ''), 16).toUpperCase();
      if (typeof rawTarget === 'string') {
        target = clip(rawTarget, 300);
      } else if (rawTarget && typeof rawTarget === 'object') {
        const tObj = Array.isArray(rawTarget) ? rawTarget[0] : rawTarget;
        if (tObj && typeof tObj === 'object') {
          urlTemplate = clip(String(tObj.urlTemplate || ''), 300);
          target = clip(String(tObj.url || urlTemplate || ''), 300);
          if (!httpMethod && tObj.httpMethod) {
            httpMethod = clip(String(tObj.httpMethod), 16).toUpperCase();
          }
        }
      }
      if (!target && !urlTemplate) return;
      if (target && !isSameOriginHttpTarget(target)) return;
      if (urlTemplate && !isSameOriginHttpTarget(urlTemplate)) return;
      const sig = rawType + '|' + name + '|' + target + '|' + urlTemplate + '|' + httpMethod;
      if (seenActions.has(sig)) return;
      seenActions.add(sig);
      out.jsonLdActions.push({
        type: clip(rawType || 'Action', 80),
        name,
        target,
        ...(urlTemplate ? { urlTemplate } : {}),
        ...(httpMethod ? { httpMethod } : {}),
      });
    };

    const walkLd = (node, depth = 0) => {
      if (!node || typeof node !== 'object' || depth > 8 || out.jsonLdActions.length >= 15) return;
      if (Array.isArray(node)) {
        for (const item of node) walkLd(item, depth + 1);
        return;
      }
      if (node.potentialAction) collectAction(node.potentialAction);
      if (node['@graph']) walkLd(node['@graph'], depth + 1);
      for (const key of Object.keys(node)) {
        if (key === 'potentialAction' || key === '@graph') continue;
        const val = node[key];
        if (val && typeof val === 'object') walkLd(val, depth + 1);
      }
    };

    let scriptCount = 0;
    for (const script of scripts) {
      if (scriptCount >= 20 || out.jsonLdActions.length >= 15) break;
      scriptCount += 1;
      const raw = (script.textContent || '').trim();
      if (!raw || raw.length > 200_000) continue;
      try {
        walkLd(JSON.parse(raw), 0);
      } catch {}
    }
  } catch {}

  // 4. Same-Origin CSRF presence (METADATA ONLY — NEVER read or return values!)
  try {
    const metaRe = /^(?:csrf-token|xsrf-token|x-csrf-token|x-xsrf-token|_csrf|csrf-param|authenticity-token)$/i;
    const metaSet = new Set();
    const metas = document.querySelectorAll('meta[name]');
    for (const el of metas) {
      const name = String(el.getAttribute('name') || '').trim();
      if (!name || !metaRe.test(name)) continue;
      const hasVal = Boolean(el.getAttribute('content') && el.getAttribute('content').trim().length > 0);
      if (hasVal && !metaSet.has(name.toLowerCase())) {
        metaSet.add(name.toLowerCase());
        out.csrf.metaNames.push(name);
        if (out.csrf.metaNames.length >= 10) break;
      }
    }
    out.csrf.hasMetaCsrf = out.csrf.metaNames.length > 0;
  } catch {}

  try {
    const cookieRe = /^(?:xsrf-token|csrf-token|csrftoken|csrf_token|_csrf|__host-csrf|__secure-csrf|x-csrf-token|x-xsrf-token|authenticity_token)$/i;
    const cookieSet = new Set();
    const rawCookie = String(document.cookie || '');
    if (rawCookie) {
      for (const pair of rawCookie.split(';')) {
        const cookieName = pair.split('=')[0].trim();
        if (!cookieName || !cookieRe.test(cookieName)) continue;
        if (!cookieSet.has(cookieName.toLowerCase())) {
          cookieSet.add(cookieName.toLowerCase());
          out.csrf.cookieNames.push(cookieName);
          if (out.csrf.cookieNames.length >= 10) break;
        }
      }
    }
    out.csrf.hasXsrfCookie = out.csrf.cookieNames.length > 0;
  } catch {}

  return out;
})()`;

const emptyDiscoveryResult = ({ origin = '', url = '', error = '' } = {}) => ({
  ok: !error,
  ...(error ? { error } : {}),
  origin,
  url,
  webMcpAvailable: false,
  webMcpTools: [],
  apiLinks: [],
  jsonLdActions: [],
  csrf: {
    hasMetaCsrf: false,
    metaNames: [],
    hasXsrfCookie: false,
    cookieNames: [],
  },
});

const getTabUrlSafe = (tab) => {
  if (typeof tab?.getUrl === 'function') return String(tab.getUrl() || '');
  try {
    if (typeof tab?.view?.webContents?.getURL === 'function') {
      return String(tab.view.webContents.getURL() || '');
    }
  } catch {}
  return typeof tab?.url === 'string' ? tab.url : '';
};

export const discoverStructuredInterfaces = async (
  tab,
  { timeoutMs = API_DISCOVERY_DEFAULT_TIMEOUT_MS, redactString } = {}
) => {
  const combinedRedact = makeCombinedRedactor(redactString);
  const tabUrl = getTabUrlSafe(tab);
  const tabOrigin = normalizeOrigin(tabUrl);
  const scrubbedTabUrl = sanitizeCapturedUrl(tabUrl, { redactString: combinedRedact });

  if (!tab?.cdp || typeof tab.cdp.send !== 'function') {
    return emptyDiscoveryResult({
      origin: tabOrigin,
      url: scrubbedTabUrl,
      error: 'Browser tab CDP session is not attached.',
    });
  }

  const clampedTimeout = clampTimeout(timeoutMs, API_DISCOVERY_DEFAULT_TIMEOUT_MS, API_MAX_TIMEOUT_MS, 250);
  let evalRes;
  try {
    evalRes = await tab.cdp.send(
      'Runtime.evaluate',
      {
        expression: DISCOVERY_PAGE_SCRIPT,
        returnByValue: true,
        awaitPromise: true,
      },
      clampedTimeout
    );
  } catch (err) {
    return emptyDiscoveryResult({
      origin: tabOrigin,
      url: scrubbedTabUrl,
      error: scrubText(err?.message || String(err || 'Discovery evaluation failed.'), redactString),
    });
  }

  if (evalRes?.exceptionDetails) {
    const desc =
      evalRes.exceptionDetails.exception?.description ||
      evalRes.exceptionDetails.text ||
      'Page evaluation error during discovery.';
    return emptyDiscoveryResult({
      origin: tabOrigin,
      url: scrubbedTabUrl,
      error: scrubText(desc, redactString),
    });
  }

  const val = evalRes?.result?.value;
  if (!val || typeof val !== 'object') {
    return emptyDiscoveryResult({
      origin: tabOrigin,
      url: scrubbedTabUrl,
      error: 'No discovery metadata returned from page.',
    });
  }

  const resolvedOrigin = normalizeOrigin(val.origin || val.url || tabUrl) || tabOrigin;
  const resolvedUrl = sanitizeCapturedUrl(val.url || tabUrl, { redactString: combinedRedact });

  const webMcpTools = Array.isArray(val.webMcpTools)
    ? val.webMcpTools
        .slice(0, 40)
        .filter((t) => t && typeof t === 'object' && typeof t.name === 'string' && t.name.trim())
        .map((t) => ({
          name: combinedRedact(t.name.trim()).slice(0, 120),
          description: combinedRedact(String(t.description || '').trim()).slice(0, 400),
          inputSchema:
            t.inputSchema && typeof t.inputSchema === 'object'
              ? redactJsonSecrets(t.inputSchema, { redactString: combinedRedact })
              : null,
        }))
    : [];

  const apiLinks = Array.isArray(val.apiLinks)
    ? val.apiLinks
        .slice(0, 10)
        .filter((l) => l && typeof l === 'object' && typeof l.url === 'string')
        .filter((l) => {
          const linkOrigin = normalizeOrigin(l.url);
          return Boolean(linkOrigin && resolvedOrigin && linkOrigin === resolvedOrigin);
        })
        .map((l) => ({
          url: sanitizeCapturedUrl(l.url, { redactString: combinedRedact }),
          path: extractSamplePath(l.url, resolvedOrigin, redactString),
          rel: combinedRedact(String(l.rel || '')).slice(0, 40),
          type: combinedRedact(String(l.type || '')).slice(0, 80),
          title: combinedRedact(String(l.title || '')).slice(0, 120),
        }))
    : [];

  const isSameOriginHttpActionUrl = (raw) => {
    const candidate = String(raw ?? '').trim();
    if (!candidate || !resolvedOrigin) return false;
    try {
      const parsed = new URL(candidate, val.url || tabUrl || resolvedOrigin);
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === resolvedOrigin;
    } catch {
      return false;
    }
  };

  const jsonLdActions = Array.isArray(val.jsonLdActions)
    ? val.jsonLdActions
        .slice(0, 15)
        .filter((a) => {
          if (!a || typeof a !== 'object') return false;
          const hasTarget = typeof a.target === 'string' && a.target.trim().length > 0;
          const hasTemplate = typeof a.urlTemplate === 'string' && a.urlTemplate.trim().length > 0;
          if (!hasTarget && !hasTemplate) return false;
          if (hasTarget && !isSameOriginHttpActionUrl(a.target)) return false;
          if (hasTemplate && !isSameOriginHttpActionUrl(a.urlTemplate)) return false;
          return true;
        })
        .map((a) => ({
          type: combinedRedact(String(a.type || 'Action')).slice(0, 80),
          name: combinedRedact(String(a.name || '')).slice(0, 120),
          target: a.target ? sanitizeCapturedUrl(String(a.target), { redactString: combinedRedact }) : '',
          ...(a.urlTemplate
            ? { urlTemplate: sanitizeCapturedUrl(String(a.urlTemplate), { redactString: combinedRedact }) }
            : {}),
          ...(a.httpMethod ? { httpMethod: String(a.httpMethod).trim().toUpperCase().slice(0, 16) } : {}),
        }))
    : [];

  const rawCsrf = val.csrf && typeof val.csrf === 'object' ? val.csrf : {};
  const metaNames = Array.isArray(rawCsrf.metaNames)
    ? rawCsrf.metaNames
        .slice(0, 10)
        .map((n) => String(n || '').trim())
        .filter((n) => n && !n.includes('='))
    : [];
  const cookieNames = Array.isArray(rawCsrf.cookieNames)
    ? rawCsrf.cookieNames
        .slice(0, 10)
        .map((n) => String(n || '').trim())
        .filter((n) => n && !n.includes('='))
    : [];

  return {
    ok: true,
    origin: resolvedOrigin,
    url: resolvedUrl,
    webMcpAvailable: Boolean(val.webMcpAvailable),
    webMcpTools,
    apiLinks,
    jsonLdActions,
    csrf: {
      hasMetaCsrf: Boolean(rawCsrf.hasMetaCsrf && metaNames.length > 0),
      metaNames,
      hasXsrfCookie: Boolean(rawCsrf.hasXsrfCookie && cookieNames.length > 0),
      cookieNames,
    },
  };
};

// ---- 3. Same-Origin Authenticated API Validation, Preview & Execution --------

export const validateSameOriginApiCall = ({
  tabUrl,
  url,
  method = 'GET',
  headers = {},
  body,
  readOnly = false,
  redactString,
} = {}) => {
  const combinedRedact = makeCombinedRedactor(redactString);

  let tabParsed;
  try {
    tabParsed = new URL(String(tabUrl ?? '').trim());
  } catch {
    throw new Error('Active tab does not have a valid http(s) URL for same-origin API calls.');
  }
  if (tabParsed.protocol !== 'http:' && tabParsed.protocol !== 'https:') {
    throw new Error(
      `Active tab URL must use http: or https: for same-origin API calls (got "${tabParsed.protocol}").`
    );
  }

  const rawTarget = String(url ?? '').trim();
  if (!rawTarget) {
    throw new Error('API request requires a non-empty `url` (relative path or same-origin URL).');
  }

  // Reject explicit dangerous schemes before resolving
  const explicitSchemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(rawTarget);
  if (explicitSchemeMatch) {
    const scheme = `${explicitSchemeMatch[1].toLowerCase()}:`;
    if (scheme !== 'http:' && scheme !== 'https:') {
      throw new Error(`Unsupported URL scheme "${scheme}": only same-origin http(s) URLs are allowed.`);
    }
  }

  let resolved;
  try {
    resolved = new URL(rawTarget, tabParsed.href);
  } catch {
    throw new Error(`Invalid API target URL: ${combinedRedact(rawTarget)}`);
  }

  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme "${resolved.protocol}": only same-origin http(s) URLs are allowed.`);
  }

  if (resolved.origin !== tabParsed.origin) {
    throw new Error(
      `Cross-origin API call blocked: target origin "${resolved.origin}" does not match active tab origin "${tabParsed.origin}".`
    );
  }

  const normMethod = String(method || 'GET').trim().toUpperCase();
  if (!ALLOWED_METHOD_SET.has(normMethod)) {
    throw new Error(
      `HTTP method "${normMethod}" is not allowed. Allowed methods: ${ALLOWED_API_METHODS.join(', ')}.`
    );
  }

  const mutating = MUTATING_METHOD_SET.has(normMethod);
  const scrubbedUrl = sanitizeCapturedUrl(resolved.toString(), { redactString: combinedRedact });

  if (readOnly === true && mutating) {
    throw new Error(
      `Read-only mode blocks mutating ${normMethod} request to ${scrubbedUrl}. Only GET and HEAD are allowed.`
    );
  }

  const sanitizedHeaders = {};
  const strippedHeaders = [];
  let hasContentType = false;
  let hasExplicitCsrfHeader = false;

  if (headers !== null && headers !== undefined) {
    if (typeof headers !== 'object' || Array.isArray(headers)) {
      throw new Error('`headers` must be a plain object mapping header names to string values.');
    }
    for (const [rawName, rawVal] of Object.entries(headers)) {
      const name = String(rawName ?? '').trim();
      if (!name) continue;
      if (!VALID_HEADER_NAME_RE.test(name)) {
        throw new Error(`Invalid HTTP header name: "${combinedRedact(name)}".`);
      }
      if (isForbiddenHeaderName(name)) {
        strippedHeaders.push(name);
        continue;
      }
      if (rawVal === undefined || rawVal === null) continue;
      const valStr = String(rawVal);
      if (/[\r\n]/.test(valStr)) {
        throw new Error(`HTTP header "${name}" contains illegal CR/LF characters.`);
      }
      const lower = name.toLowerCase();
      if (lower === 'content-type') hasContentType = true;
      if (CSRF_TOKEN_CARRYING_HEADER_RE.test(name)) hasExplicitCsrfHeader = true;
      sanitizedHeaders[name] = valStr;
    }
  }

  const hasBody = body !== undefined && body !== null && body !== '';
  if (!mutating && hasBody) {
    throw new Error(`${normMethod} requests cannot include a request body.`);
  }

  let bodyText = null;
  let bodyKind = 'none';
  let bodyBytes = 0;
  let bodyKeys = [];

  if (hasBody) {
    if (typeof body === 'string') {
      bodyText = body;
      bodyBytes = Buffer.byteLength(bodyText, 'utf8');
      if (bodyBytes > API_REQUEST_BODY_MAX_BYTES) {
        throw new Error(
          `Request body (${bodyBytes} bytes) exceeds maximum allowed size (${API_REQUEST_BODY_MAX_BYTES} bytes).`
        );
      }
      const trimmed = bodyText.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsedBody = JSON.parse(trimmed);
          bodyKind = 'json';
          if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
            bodyKeys = extractSafeBodyMetadata(normMethod, parsedBody, redactString).requestBodyKeys;
          }
        } catch {
          bodyKind = 'text';
        }
      } else {
        bodyKind = 'text';
      }
    } else if (typeof body === 'object') {
      try {
        bodyText = JSON.stringify(body);
      } catch {
        throw new Error('Request body could not be JSON-serialized.');
      }
      bodyBytes = Buffer.byteLength(bodyText, 'utf8');
      if (bodyBytes > API_REQUEST_BODY_MAX_BYTES) {
        throw new Error(
          `Request body (${bodyBytes} bytes) exceeds maximum allowed size (${API_REQUEST_BODY_MAX_BYTES} bytes).`
        );
      }
      bodyKind = 'json';
      if (!Array.isArray(body)) {
        bodyKeys = extractSafeBodyMetadata(normMethod, body, redactString).requestBodyKeys;
      }
      if (!hasContentType) {
        sanitizedHeaders['Content-Type'] = 'application/json';
      }
    } else {
      bodyText = String(body);
      bodyBytes = Buffer.byteLength(bodyText, 'utf8');
      bodyKind = 'text';
    }
  }

  return {
    url: resolved.toString(),
    scrubbedUrl,
    origin: tabParsed.origin,
    pathname: resolved.pathname,
    method: normMethod,
    mutating,
    headers: sanitizedHeaders,
    strippedHeaders,
    hasExplicitCsrfHeader,
    body: bodyText,
    bodyKind,
    bodyBytes,
    bodyKeys,
  };
};

export const buildApiPreview = (
  validated,
  { autoCsrf = true, observedCsrfHeaders = [], redactString } = {}
) => {
  const combinedRedact = makeCombinedRedactor(redactString);
  const scrubbedUrl = sanitizeCapturedUrl(validated.scrubbedUrl || validated.url || '', {
    redactString: combinedRedact,
  });
  const headerNames = Object.keys(validated.headers || {});
  const strippedHeaders = Array.isArray(validated.strippedHeaders) ? [...validated.strippedHeaders] : [];
  const safeObservedCsrf = Array.isArray(observedCsrfHeaders)
    ? sortCsrfHeaderNames(
        observedCsrfHeaders
          .map((h) => String(h || '').trim())
          .filter((h) => h && CSRF_HEADER_NAME_RE.test(h))
      )
    : [];
  const willAutoCsrf = Boolean(validated.mutating && autoCsrf !== false && !validated.hasExplicitCsrfHeader);
  const bodyKeys = Array.isArray(validated.bodyKeys) ? [...validated.bodyKeys] : [];
  const bodyKind = validated.bodyKind || 'none';
  const bodyBytes = Number(validated.bodyBytes) || 0;

  const lines = [
    `[DRY-RUN PREVIEW] ${validated.method} ${scrubbedUrl}`,
    `Origin: ${validated.origin} (same-origin · credentials: include)`,
    `Mutating: ${validated.mutating ? 'yes' : 'no'}`,
    `Headers: ${headerNames.length > 0 ? headerNames.join(', ') : '(none)'}`,
  ];
  if (strippedHeaders.length > 0) {
    lines.push(`Stripped forbidden headers: ${strippedHeaders.join(', ')}`);
  }
  if (validated.mutating) {
    const csrfHint =
      safeObservedCsrf.length > 0 ? ` (observed: ${safeObservedCsrf.join(', ')})` : '';
    lines.push(`Auto-CSRF: ${willAutoCsrf ? `enabled${csrfHint}` : 'disabled/explicit'}`);
  }
  if (bodyKind !== 'none') {
    const keysPart = bodyKeys.length > 0 ? ` · keys=[${bodyKeys.join(', ')}]` : '';
    lines.push(`Body: ${bodyKind} (${bodyBytes} bytes${keysPart})`);
  } else {
    lines.push('Body: none');
  }

  const text = combinedRedact(lines.join('\n'));
  return {
    method: validated.method,
    url: scrubbedUrl,
    origin: validated.origin,
    mutating: Boolean(validated.mutating),
    headerNames,
    strippedHeaders,
    autoCsrf: willAutoCsrf,
    observedCsrfHeaders: safeObservedCsrf,
    bodyKind,
    bodyBytes,
    bodyKeys,
    text,
  };
};

const buildInPageFetchExpression = ({
  expectedOrigin,
  targetUrl,
  method,
  headers,
  body,
  autoCsrf,
  observedCsrfHeaders,
  timeoutMs,
  maxBytes,
}) => `(async () => {
  const cfg = ${JSON.stringify({
    expectedOrigin,
    targetUrl,
    method,
    headers,
    body,
    autoCsrf,
    observedCsrfHeaders,
    timeoutMs,
    maxBytes,
  })};
  const startedAt = Date.now();
  const currentOrigin = typeof location === 'object' && location ? String(location.origin || '') : '';
  if (cfg.expectedOrigin && currentOrigin !== cfg.expectedOrigin) {
    return {
      ok: false,
      originMismatch: true,
      error: 'Tab origin changed before API call (' + currentOrigin + ' !== ' + cfg.expectedOrigin + ').',
      durationMs: Date.now() - startedAt,
    };
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { controller && controller.abort(); } catch {}
  }, cfg.timeoutMs);

  try {
    const reqHeaders = Object.assign({}, cfg.headers || {});
    let csrfAttached = null;

    if (cfg.autoCsrf) {
      let token = '';
      let source = '';
      try {
        const metaNames = ['csrf-token', 'x-csrf-token', 'xsrf-token', 'x-xsrf-token', '_csrf'];
        for (const name of metaNames) {
          const el = document.querySelector('meta[name="' + name + '" i]');
          const val = el && el.getAttribute('content');
          if (val && val.trim()) {
            token = val.trim();
            source = 'meta:' + name;
            break;
          }
        }
      } catch {}

      if (!token) {
        try {
          const cookiePriority = ['XSRF-TOKEN', 'csrftoken', 'csrf_token', '_csrf', 'CSRF-TOKEN'];
          const rawCookie = String(document.cookie || '');
          const cookieMap = new Map();
          for (const part of rawCookie.split(';')) {
            const idx = part.indexOf('=');
            if (idx <= 0) continue;
            const k = part.slice(0, idx).trim();
            const v = part.slice(idx + 1).trim();
            if (k && v && !cookieMap.has(k.toLowerCase())) {
              cookieMap.set(k.toLowerCase(), { name: k, value: v });
            }
          }
          for (const cname of cookiePriority) {
            const found = cookieMap.get(cname.toLowerCase());
            if (found) {
              try { token = decodeURIComponent(found.value); } catch { token = found.value; }
              source = 'cookie:' + found.name;
              break;
            }
          }
        } catch {}
      }

      if (token) {
        const observed = Array.isArray(cfg.observedCsrfHeaders) ? cfg.observedCsrfHeaders : [];
        const preferred = observed.find((h) => /^(?:x-csrf-token|x-xsrf-token|csrf-token)$/i.test(String(h)));
        const headerName = preferred || (source.toLowerCase().includes('xsrf') ? 'X-XSRF-Token' : 'X-CSRF-Token');
        reqHeaders[headerName] = token;
        csrfAttached = headerName;
      }
    }

    const fetchOpts = {
      method: cfg.method,
      credentials: 'include',
      redirect: 'manual',
      headers: reqHeaders,
      ...(controller ? { signal: controller.signal } : {}),
      ...(cfg.body !== null && cfg.body !== undefined ? { body: cfg.body } : {}),
    };

    const res = await fetch(cfg.targetUrl, fetchOpts);
    const resType = String(res && res.type ? res.type : '').toLowerCase();
    const resStatus = Number(res && res.status) || 0;
    if (resType === 'opaqueredirect' || (resStatus >= 300 && resStatus < 400)) {
      let rawLocation = '';
      try {
        rawLocation = String(res.headers && res.headers.get ? res.headers.get('location') || '' : '');
      } catch {}
      let sameOriginLocation = '';
      if (rawLocation && cfg.expectedOrigin) {
        try {
          const parsedLoc = new URL(rawLocation, cfg.targetUrl);
          if (
            (parsedLoc.protocol === 'http:' || parsedLoc.protocol === 'https:') &&
            parsedLoc.origin === cfg.expectedOrigin
          ) {
            sameOriginLocation = parsedLoc.toString();
          }
        } catch {}
      }
      return {
        ok: false,
        redirected: true,
        redirectBlocked: true,
        status: resStatus,
        ...(sameOriginLocation ? { location: sameOriginLocation } : {}),
        error: 'Blocked redirect from same-origin API call.',
        durationMs: Date.now() - startedAt,
      };
    }

    const contentType = String(res.headers && res.headers.get ? res.headers.get('content-type') || '' : '');
    const safeHeaders = {};
    const unsafeRe = /^(?:set-cookie2?|cookie|authorization|proxy-authenticate|www-authenticate)$|(?:token|secret|password|credential|session|api-?key|auth)/i;
    try {
      if (res.headers && typeof res.headers.forEach === 'function') {
        res.headers.forEach((value, name) => {
          if (!unsafeRe.test(String(name))) {
            safeHeaders[String(name).toLowerCase()] = String(value).slice(0, 300);
          }
        });
      }
    } catch {}

    let bodyText = '';
    let truncatedAtPage = false;
    let byteLength = 0;

    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8', { fatal: false }) : null;
      const chunks = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const remaining = cfg.maxBytes - byteLength;
        if (value.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            byteLength += remaining;
          }
          truncatedAtPage = true;
          try { await reader.cancel(); } catch {}
          break;
        }
        chunks.push(value);
        byteLength += value.byteLength;
      }
      if (decoder) {
        bodyText = chunks.map((c, i) => decoder.decode(c, { stream: i < chunks.length - 1 })).join('');
      }
    } else if (typeof res.text === 'function') {
      const full = await res.text();
      byteLength = full.length;
      if (full.length > cfg.maxBytes) {
        bodyText = full.slice(0, cfg.maxBytes);
        truncatedAtPage = true;
      } else {
        bodyText = full;
      }
    }

    return {
      ok: true,
      status: Number(res.status) || 0,
      statusText: String(res.statusText || ''),
      finalUrl: String(res.url || cfg.targetUrl),
      contentType,
      headers: safeHeaders,
      bodyText,
      truncatedAtPage,
      byteLength,
      durationMs: Date.now() - startedAt,
      csrfAttached,
    };
  } catch (err) {
    return {
      ok: false,
      aborted: timedOut || err?.name === 'AbortError',
      error: timedOut
        ? 'API request timed out after ' + cfg.timeoutMs + 'ms'
        : String(err && err.message ? err.message : err || 'Fetch failed'),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
})()`;

const looksLikeJsonContentType = (contentType) => {
  const mime = normalizeMime(contentType);
  return (
    mime === 'application/json' ||
    mime === 'text/json' ||
    mime === 'application/graphql-response+json' ||
    mime.endsWith('+json')
  );
};

export const executeSameOriginApiCall = async (
  tab,
  {
    url,
    method = 'GET',
    headers = {},
    body,
    readOnly = false,
    dryRun = false,
    autoCsrf = true,
    observedCsrfHeaders,
    timeoutMs = API_DEFAULT_TIMEOUT_MS,
    path: dotPath = '',
    offset = 0,
    limit = null,
    maxChars = 16_000,
    redactString,
  } = {}
) => {
  const combinedRedact = makeCombinedRedactor(redactString);
  const tabUrl = getTabUrlSafe(tab);
  const validated = validateSameOriginApiCall({
    tabUrl,
    url,
    method,
    headers,
    body,
    readOnly,
    redactString,
  });

  const resolvedObservedCsrf = Array.isArray(observedCsrfHeaders)
    ? observedCsrfHeaders
    : typeof tab?.getCsrfHints === 'function'
      ? tab.getCsrfHints(validated.origin)
      : typeof tab?.telemetry?.getCsrfHints === 'function'
        ? tab.telemetry.getCsrfHints(validated.origin)
        : [];

  const preview = buildApiPreview(validated, {
    autoCsrf,
    observedCsrfHeaders: resolvedObservedCsrf,
    redactString,
  });

  if (dryRun === true) {
    return {
      ok: true,
      dryRun: true,
      preview,
      text: preview.text,
    };
  }

  if (!tab?.cdp || typeof tab.cdp.send !== 'function') {
    throw new Error('Browser tab CDP session is not attached.');
  }

  const clampedTimeout = clampTimeout(timeoutMs, API_DEFAULT_TIMEOUT_MS, API_MAX_TIMEOUT_MS, 500);
  const expression = buildInPageFetchExpression({
    expectedOrigin: validated.origin,
    targetUrl: validated.url,
    method: validated.method,
    headers: validated.headers,
    body: validated.body,
    autoCsrf: preview.autoCsrf,
    observedCsrfHeaders: preview.observedCsrfHeaders,
    timeoutMs: clampedTimeout,
    maxBytes: API_RESPONSE_MAX_BYTES,
  });

  const startedAt = Date.now();
  let evalRes;
  try {
    evalRes = await tab.cdp.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      clampedTimeout + 2_000
    );
  } catch (err) {
    const errMsg = combinedRedact(err?.message || String(err || 'API execution failed.'));
    const text = `${validated.method} ${validated.scrubbedUrl} FAILED: ${errMsg}`;
    return {
      ok: false,
      status: 0,
      statusText: '',
      url: validated.scrubbedUrl,
      method: validated.method,
      contentType: '',
      headers: {},
      isJson: false,
      json: null,
      slice: null,
      bodyText: '',
      byteLength: 0,
      durationMs: Date.now() - startedAt,
      csrfAttached: null,
      error: errMsg,
      text,
    };
  }

  if (evalRes?.exceptionDetails) {
    const desc = combinedRedact(
      evalRes.exceptionDetails.exception?.description ||
        evalRes.exceptionDetails.text ||
        'Page evaluation threw an exception.'
    );
    return {
      ok: false,
      status: 0,
      statusText: '',
      url: validated.scrubbedUrl,
      method: validated.method,
      contentType: '',
      headers: {},
      isJson: false,
      json: null,
      slice: null,
      bodyText: '',
      byteLength: 0,
      durationMs: Date.now() - startedAt,
      csrfAttached: null,
      error: desc,
      text: `${validated.method} ${validated.scrubbedUrl} FAILED: ${desc}`,
    };
  }

  const resVal = evalRes?.result?.value;
  if (!resVal || typeof resVal !== 'object' || resVal.ok !== true) {
    const errMsg = combinedRedact(resVal?.error || 'Same-origin fetch did not return a response.');
    let safeLocation;
    if (typeof resVal?.location === 'string' && resVal.location) {
      try {
        const parsedLoc = new URL(resVal.location);
        if (
          (parsedLoc.protocol === 'http:' || parsedLoc.protocol === 'https:') &&
          parsedLoc.origin === validated.origin
        ) {
          safeLocation = sanitizeCapturedUrl(parsedLoc.toString(), { redactString: combinedRedact });
        }
      } catch {}
    }
    return {
      ok: false,
      status: Number(resVal?.status) || 0,
      statusText: '',
      url: validated.scrubbedUrl,
      method: validated.method,
      contentType: '',
      headers: {},
      isJson: false,
      json: null,
      slice: null,
      bodyText: '',
      byteLength: 0,
      durationMs: Number(resVal?.durationMs) || Date.now() - startedAt,
      csrfAttached: null,
      aborted: Boolean(resVal?.aborted),
      ...(resVal?.redirected ? { redirected: true } : {}),
      ...(resVal?.redirectBlocked ? { redirectBlocked: true } : {}),
      ...(resVal?.originMismatch ? { originMismatch: true } : {}),
      ...(safeLocation ? { location: safeLocation } : {}),
      error: errMsg,
      text: `${validated.method} ${validated.scrubbedUrl} FAILED: ${errMsg}`,
    };
  }

  const rawFinalUrl = String(resVal.finalUrl || validated.url);
  let finalOrigin = '';
  try {
    finalOrigin = new URL(rawFinalUrl).origin;
  } catch {}
  if (!finalOrigin || finalOrigin !== validated.origin) {
    const errMsg = `Blocked cross-origin redirect from same-origin API call (${finalOrigin || 'invalid origin'} !== ${validated.origin}).`;
    return {
      ok: false,
      status: 0,
      statusText: '',
      url: validated.scrubbedUrl,
      method: validated.method,
      contentType: '',
      headers: {},
      isJson: false,
      json: null,
      slice: null,
      bodyText: '',
      byteLength: 0,
      durationMs: Number(resVal.durationMs) || Date.now() - startedAt,
      csrfAttached: null,
      redirected: true,
      redirectBlocked: true,
      error: errMsg,
      text: `${validated.method} ${validated.scrubbedUrl} FAILED: ${errMsg}`,
    };
  }

  const status = Number(resVal.status) || 0;
  const statusText = combinedRedact(String(resVal.statusText || ''));
  const scrubbedUrl = sanitizeCapturedUrl(rawFinalUrl, {
    redactString: combinedRedact,
  });
  const contentType = normalizeMime(resVal.contentType || '');
  const rawBodyText = typeof resVal.bodyText === 'string' ? resVal.bodyText : '';
  const byteLength = Number(resVal.byteLength) || Buffer.byteLength(rawBodyText, 'utf8');
  const durationMs = Number(resVal.durationMs) || Date.now() - startedAt;
  const csrfAttached = typeof resVal.csrfAttached === 'string' && resVal.csrfAttached ? resVal.csrfAttached : null;

  const safeRespHeaders = {};
  if (resVal.headers && typeof resVal.headers === 'object') {
    for (const [k, v] of Object.entries(resVal.headers)) {
      const name = String(k || '').trim().toLowerCase();
      if (!name || UNSAFE_RESPONSE_HEADER_RE.test(name)) continue;
      safeRespHeaders[name] = combinedRedact(String(v ?? '')).slice(0, 300);
    }
  }

  const normPath = typeof dotPath === 'string' ? dotPath.trim() : '';
  const startOffset = Number.isFinite(Number(offset)) && Number(offset) > 0 ? Math.floor(Number(offset)) : 0;
  const maxLimit =
    limit !== null && limit !== undefined && Number.isFinite(Number(limit)) && Number(limit) >= 0
      ? Math.floor(Number(limit))
      : null;

  let isJson = false;
  let json = null;
  let slice = null;
  let pathNotFound = false;
  let scrubbedBodyText = '';

  const trimmedRaw = rawBodyText.trim();
  const tryJson =
    Boolean(trimmedRaw) &&
    (looksLikeJsonContentType(contentType) || trimmedRaw.startsWith('{') || trimmedRaw.startsWith('['));

  if (tryJson) {
    const parsedRes = parseAndScrubResponseBody(rawBodyText, {
      redactString: combinedRedact,
      maxBodyBytes: API_RESPONSE_MAX_BYTES,
    });
    if (parsedRes.ok) {
      isJson = true;
      let extracted = parsedRes.parsed;
      if (normPath) {
        const atPath = extractJsonPath(parsedRes.parsed, normPath);
        if (atPath === undefined) {
          pathNotFound = true;
          extracted = undefined;
        } else {
          extracted = atPath;
        }
      }
      if (!pathNotFound && Array.isArray(extracted) && (startOffset > 0 || maxLimit !== null)) {
        const totalItems = extracted.length;
        const sliced =
          maxLimit !== null ? extracted.slice(startOffset, startOffset + maxLimit) : extracted.slice(startOffset);
        slice = { totalItems, offset: startOffset, count: sliced.length };
        extracted = sliced;
      }
      json = extracted === undefined ? null : extracted;
      scrubbedBodyText = pathNotFound
        ? `(path "${normPath}" not found in JSON response)`
        : JSON.stringify(extracted, null, 2);
    }
  }

  if (!isJson) {
    scrubbedBodyText = scrubUnparsedResponseText(rawBodyText, redactString);
  }

  // Format output and ALWAYS scrub before truncating
  const metaParts = [];
  if (contentType) metaParts.push(contentType);
  metaParts.push(`${byteLength}B`);
  metaParts.push(`${durationMs}ms`);
  if (csrfAttached) metaParts.push(`csrf=${csrfAttached}`);
  if (resVal.truncatedAtPage) metaParts.push('capped@256KiB');

  const headerLine = `${validated.method} ${status}${statusText ? ` ${statusText}` : ''} ${scrubbedUrl} (${metaParts.join(' · ')})`;
  const notes = [];
  if (normPath) notes.push(`path=${normPath}`);
  if (slice) {
    notes.push(`showing ${slice.count} of ${slice.totalItems} items from offset ${slice.offset}`);
  }
  const noteLine = notes.length > 0 ? `# ${notes.join(' · ')}\n` : '';
  const fullText = scrubbedBodyText ? `${headerLine}\n${noteLine}${scrubbedBodyText}` : headerLine;

  const scrubbedFull = combinedRedact(fullText);
  const limitChars = Math.max(256, Number(maxChars) || 16_000);
  let text = scrubbedFull;
  if (scrubbedFull.length > limitChars) {
    const notice = `\n… (truncated at ${limitChars} chars; pass path, offset, or limit to narrow)`;
    text = `${scrubbedFull.slice(0, Math.max(0, limitChars - notice.length))}${notice}`;
  }

  return {
    ok: status >= 200 && status < 400,
    status,
    statusText,
    url: scrubbedUrl,
    method: validated.method,
    contentType,
    headers: safeRespHeaders,
    isJson,
    json,
    slice,
    bodyText: scrubbedBodyText,
    byteLength,
    durationMs,
    csrfAttached,
    text,
  };
};

// ---- 4. WebMCP Tool Execution ------------------------------------------------

const buildWebMcpInvokeExpression = ({ toolName, args, readOnly, timeoutMs }) => `(async () => {
  const cfg = ${JSON.stringify({ toolName, args, readOnly, timeoutMs })};
  const startedAt = Date.now();
  const mc = navigator && navigator.modelContext;
  if (!mc || typeof mc !== 'object') {
    return {
      ok: false,
      error: 'Page does not expose navigator.modelContext (WebMCP).',
      durationMs: Date.now() - startedAt,
    };
  }

  const findTool = async () => {
    try {
      let raw = null;
      if (typeof mc.getTools === 'function') raw = await mc.getTools();
      else if (typeof mc.listTools === 'function') raw = await mc.listTools();
      else if (mc.tools !== undefined) raw = mc.tools;
      if (raw && typeof raw === 'object' && Array.isArray(raw.tools)) raw = raw.tools;
      if (Array.isArray(raw)) {
        return raw.find((t) => t && typeof t === 'object' && t.name === cfg.toolName) || null;
      }
      if (raw instanceof Map) {
        return raw.get(cfg.toolName) || null;
      }
      if (raw && typeof raw === 'object') {
        return raw[cfg.toolName] || null;
      }
    } catch {}
    return null;
  };

  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('WebMCP tool timed out after ' + cfg.timeoutMs + 'ms')), cfg.timeoutMs);
  });

  try {
    const toolMeta = await findTool();
    if (cfg.readOnly) {
      const ann = toolMeta && typeof toolMeta === 'object' ? toolMeta.annotations || {} : null;
      const isExplicitlyMutating = Boolean(
        toolMeta &&
          typeof toolMeta === 'object' &&
          (ann?.readOnlyHint === false || ann?.destructiveHint === true || toolMeta.readOnly === false)
      );
      const isExplicitlyReadOnly = Boolean(
        toolMeta &&
          typeof toolMeta === 'object' &&
          (ann?.readOnlyHint === true || toolMeta.readOnly === true) &&
          ann?.destructiveHint !== true
      );
      if (isExplicitlyMutating || !isExplicitlyReadOnly) {
        return {
          ok: false,
          error: isExplicitlyMutating
            ? 'Read-only mode blocks mutating WebMCP tool "' + cfg.toolName + '".'
            : 'Read-only mode blocks unannotated WebMCP tool "' + cfg.toolName + '" (requires explicit readOnlyHint: true).',
          durationMs: Date.now() - startedAt,
        };
      }
    }

    let execPromise;
    if (typeof mc.callTool === 'function') {
      execPromise = Promise.resolve(mc.callTool(cfg.toolName, cfg.args));
    } else if (typeof mc.executeTool === 'function') {
      execPromise = Promise.resolve(mc.executeTool(cfg.toolName, cfg.args));
    } else if (toolMeta && typeof toolMeta.execute === 'function') {
      execPromise = Promise.resolve(toolMeta.execute(cfg.args));
    } else if (toolMeta && typeof toolMeta.handler === 'function') {
      execPromise = Promise.resolve(toolMeta.handler(cfg.args));
    } else {
      return {
        ok: false,
        error: 'WebMCP tool "' + cfg.toolName + '" not found or not executable.',
        durationMs: Date.now() - startedAt,
      };
    }

    const result = await Promise.race([execPromise, timeoutPromise]);
    return {
      ok: true,
      result: result === undefined ? null : result,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      error: String(err && err.message ? err.message : err || 'WebMCP tool execution failed'),
      durationMs: Date.now() - startedAt,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
})()`;

export const executeWebMcpTool = async (
  tab,
  {
    toolName,
    args = {},
    readOnly = false,
    timeoutMs = API_DEFAULT_TIMEOUT_MS,
    maxChars = 16_000,
    redactString,
  } = {}
) => {
  const combinedRedact = makeCombinedRedactor(redactString);
  const name = String(toolName ?? '').trim();
  if (!name) {
    throw new Error('executeWebMcpTool requires a non-empty `toolName`.');
  }
  if (args !== null && args !== undefined && (typeof args !== 'object' || Array.isArray(args))) {
    throw new Error('WebMCP `args` must be a plain object.');
  }
  if (!tab?.cdp || typeof tab.cdp.send !== 'function') {
    throw new Error('Browser tab CDP session is not attached.');
  }

  const clampedTimeout = clampTimeout(timeoutMs, API_DEFAULT_TIMEOUT_MS, API_MAX_TIMEOUT_MS, 500);
  const expression = buildWebMcpInvokeExpression({
    toolName: name,
    args: args || {},
    readOnly: readOnly === true,
    timeoutMs: clampedTimeout,
  });

  const startedAt = Date.now();
  let evalRes;
  try {
    evalRes = await tab.cdp.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      clampedTimeout + 2_000
    );
  } catch (err) {
    const errMsg = combinedRedact(err?.message || String(err || 'WebMCP invocation failed.'));
    return {
      ok: false,
      toolName: name,
      result: null,
      durationMs: Date.now() - startedAt,
      error: errMsg,
      text: `WebMCP ${name} FAILED: ${errMsg}`,
    };
  }

  if (evalRes?.exceptionDetails) {
    const desc = combinedRedact(
      evalRes.exceptionDetails.exception?.description ||
        evalRes.exceptionDetails.text ||
        'WebMCP invocation threw an exception.'
    );
    return {
      ok: false,
      toolName: name,
      result: null,
      durationMs: Date.now() - startedAt,
      error: desc,
      text: `WebMCP ${name} FAILED: ${desc}`,
    };
  }

  const val = evalRes?.result?.value;
  if (!val || typeof val !== 'object' || val.ok !== true) {
    const errMsg = combinedRedact(val?.error || 'WebMCP tool returned no result.');
    return {
      ok: false,
      toolName: name,
      result: null,
      durationMs: Number(val?.durationMs) || Date.now() - startedAt,
      error: errMsg,
      text: `WebMCP ${name} FAILED: ${errMsg}`,
    };
  }

  const durationMs = Number(val.durationMs) || Date.now() - startedAt;
  // Scrub JSON keys + strings + saved secrets
  const scrubbedResult = redactSecrets(
    redactJsonSecrets(val.result, { redactString: combinedRedact })
  );

  let serialized;
  if (typeof scrubbedResult === 'string') {
    serialized = combinedRedact(scrubbedResult);
  } else {
    try {
      serialized = JSON.stringify(scrubbedResult, null, 2);
    } catch {
      serialized = String(scrubbedResult);
    }
  }

  const fullText = combinedRedact(`WebMCP ${name} OK (${durationMs}ms)\n${serialized}`);
  const limitChars = Math.max(256, Number(maxChars) || 16_000);
  let text = fullText;
  if (fullText.length > limitChars) {
    const notice = `\n… (truncated at ${limitChars} chars)`;
    text = `${fullText.slice(0, Math.max(0, limitChars - notice.length))}${notice}`;
  }

  return {
    ok: true,
    toolName: name,
    result: scrubbedResult,
    durationMs,
    text,
  };
};

// ---- 5. Compact Discovery Formatting -----------------------------------------

const formatShapeHint = (shape) => {
  if (!shape || typeof shape !== 'object') return '';
  if (typeof shape.rowCount === 'number') {
    const sample =
      Array.isArray(shape.sampleKeys) && shape.sampleKeys.length > 0
        ? ` (${shape.sampleKeys.slice(0, 5).join(', ')})`
        : '';
    const loc = shape.collectionPath ? ` @ ${shape.collectionPath}` : '';
    return `${shape.rowCount} rows${sample}${loc}`;
  }
  if (Array.isArray(shape.keys) && shape.keys.length > 0) {
    return `keys=${shape.keys.slice(0, 6).join(',')}`;
  }
  return shape.kind || '';
};

export const formatApiDiscoveryOutput = ({
  tabId = '',
  origin = '',
  endpoints = [],
  structured = null,
  maxChars = 16_000,
  redactString,
} = {}) => {
  const combinedRedact = makeCombinedRedactor(redactString);
  const resolvedOrigin = origin || structured?.origin || '';
  const epList = Array.isArray(endpoints) ? endpoints : [];
  const webMcpTools = Array.isArray(structured?.webMcpTools) ? structured.webMcpTools : [];
  const apiLinks = Array.isArray(structured?.apiLinks) ? structured.apiLinks : [];
  const jsonLdActions = Array.isArray(structured?.jsonLdActions) ? structured.jsonLdActions : [];
  const csrfMeta = structured?.csrf || null;

  const headerParts = ['API Discovery'];
  if (tabId) headerParts.push(`tab ${tabId}`);
  if (resolvedOrigin) headerParts.push(resolvedOrigin);
  const sections = [headerParts.join(' · ')];

  if (webMcpTools.length > 0) {
    const lines = [`WebMCP Tools (${webMcpTools.length}):`];
    for (const tool of webMcpTools) {
      const props =
        tool.inputSchema && typeof tool.inputSchema.properties === 'object'
          ? Object.keys(tool.inputSchema.properties).slice(0, 8)
          : [];
      const req = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required.slice(0, 8) : [];
      const argHint =
        props.length > 0
          ? ` args(${props.map((p) => (req.includes(p) ? `${p}*` : p)).join(', ')})`
          : '';
      const desc = tool.description ? ` — ${tool.description.slice(0, 140)}` : '';
      lines.push(`  - ${tool.name}${argHint}${desc}`);
    }
    sections.push(lines.join('\n'));
  }

  if (apiLinks.length > 0) {
    const lines = [`OpenAPI / API Links (${apiLinks.length}):`];
    for (const link of apiLinks) {
      const meta = [link.rel, link.type, link.title].filter(Boolean).join(' · ');
      lines.push(`  - ${link.path || link.url}${meta ? ` (${meta})` : ''}`);
    }
    sections.push(lines.join('\n'));
  }

  if (jsonLdActions.length > 0) {
    const lines = [`JSON-LD Actions (${jsonLdActions.length}):`];
    for (const act of jsonLdActions) {
      const methodPart = act.httpMethod ? `${act.httpMethod} ` : '';
      const namePart = act.name ? ` "${act.name}"` : '';
      const targetPart = act.urlTemplate || act.target ? ` -> ${act.urlTemplate || act.target}` : '';
      lines.push(`  - ${methodPart}${act.type}${namePart}${targetPart}`);
    }
    sections.push(lines.join('\n'));
  }

  if (epList.length > 0) {
    const lines = [`Observed Same-Origin API Endpoints (${epList.length}):`];
    for (const ep of epList) {
      const details = [];
      if (ep.lastStatus !== null && ep.lastStatus !== undefined) details.push(`${ep.lastStatus}`);
      if (ep.count > 1) details.push(`×${ep.count}`);
      if (ep.responseMimeType) details.push(ep.responseMimeType);
      else if (ep.contentType) details.push(`req:${ep.contentType}`);
      if (Array.isArray(ep.graphqlOperations) && ep.graphqlOperations.length > 0) {
        details.push(`gql=[${ep.graphqlOperations.join(',')}]`);
      }
      if (Array.isArray(ep.requestBodyKeys) && ep.requestBodyKeys.length > 0) {
        details.push(`bodyKeys=[${ep.requestBodyKeys.slice(0, 6).join(',')}]`);
      }
      const shapeStr = formatShapeHint(ep.responseShape);
      if (shapeStr) details.push(`resp:[${shapeStr}]`);
      if (Array.isArray(ep.csrfHeaderNames) && ep.csrfHeaderNames.length > 0) {
        details.push(`csrf=[${ep.csrfHeaderNames.join(',')}]`);
      }
      lines.push(`  - ${ep.method} ${ep.pattern}${details.length > 0 ? ` (${details.join(' · ')})` : ''}`);
    }
    sections.push(lines.join('\n'));
  }

  // CSRF summary (metadata ONLY)
  const observedCsrfHeaders = [];
  for (const ep of epList) {
    for (const h of ep.csrfHeaderNames || []) {
      addUniqueCaseInsensitive(observedCsrfHeaders, h, 12);
    }
  }
  const csrfParts = [];
  if (observedCsrfHeaders.length > 0) {
    csrfParts.push(`observed headers=[${sortCsrfHeaderNames(observedCsrfHeaders).join(', ')}]`);
  }
  if (csrfMeta?.hasMetaCsrf && csrfMeta.metaNames?.length > 0) {
    csrfParts.push(`meta=[${csrfMeta.metaNames.join(', ')}]`);
  }
  if (csrfMeta?.hasXsrfCookie && csrfMeta.cookieNames?.length > 0) {
    csrfParts.push(`cookies=[${csrfMeta.cookieNames.join(', ')}]`);
  }
  if (csrfParts.length > 0) {
    sections.push(`CSRF Hints: ${csrfParts.join(' · ')}`);
  }

  if (sections.length === 1) {
    sections.push('No WebMCP tools, API links, JSON-LD actions, or same-origin XHR/Fetch endpoints discovered yet.');
  }

  // Always scrub secrets BEFORE truncating
  const scrubbed = combinedRedact(sections.join('\n\n'));
  const limitChars = Math.max(256, Number(maxChars) || 16_000);
  if (scrubbed.length <= limitChars) return scrubbed;
  const notice = `\n… (truncated at ${limitChars} chars)`;
  return `${scrubbed.slice(0, Math.max(0, limitChars - notice.length))}${notice}`;
};
