// Unit tests for Authenticated Same-Origin API Shortcut + WebMCP/OpenAPI Discovery
// (src/main/browser/api-shortcut.js + telemetry wiring in actions.js).
// Pure Node ESM, deterministic, offline (executes in-page scripts in node:vm).
//
//   node --no-warnings scripts/test-browser-api.mjs
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  API_INDEX_MAX_ENDPOINTS_PER_ORIGIN,
  buildApiPreview,
  createApiEndpointIndex,
  discoverStructuredInterfaces,
  executeSameOriginApiCall,
  executeWebMcpTool,
  formatApiDiscoveryOutput,
  normalizeApiPathPattern,
  validateSameOriginApiCall,
} from '../src/main/browser/api-shortcut.js';
import { createTabTelemetry } from '../src/main/browser/actions.js';

// Helper: creates a mock CDP tab whose Runtime.evaluate actually runs the
// generated JS expression inside a sandboxed vm context with supplied globals.
const createVmMockTab = ({ url = 'https://app.example.com/dashboard', globals = {}, telemetry = null } = {}) => {
  const calls = [];
  const parsed = new URL(url);
  const baseGlobals = {
    URL,
    Map,
    Set,
    Promise,
    AbortController,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    setTimeout,
    clearTimeout,
    Date,
    location: {
      href: parsed.href,
      origin: parsed.origin,
      protocol: parsed.protocol,
      host: parsed.host,
      pathname: parsed.pathname,
      search: parsed.search,
    },
    navigator: {},
    document: {
      cookie: '',
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    fetch: async () => {
      throw new Error('fetch not mocked');
    },
    ...globals,
  };

  return {
    id: 't1',
    calls,
    telemetry,
    getUrl: () => url,
    getCsrfHints: (origin) => telemetry?.getCsrfHints(origin || parsed.origin) ?? [],
    cdp: {
      send: async (method, params) => {
        calls.push({ method, params });
        if (method !== 'Runtime.evaluate') {
          throw new Error(`Unexpected CDP method: ${method}`);
        }
        try {
          const context = vm.createContext({ ...baseGlobals });
          const rawResult = vm.runInContext(params.expression, context);
          const awaited = params.awaitPromise ? await rawResult : rawResult;
          const value = awaited === undefined ? undefined : JSON.parse(JSON.stringify(awaited));
          return { result: { value } };
        } catch (err) {
          return {
            exceptionDetails: {
              text: err?.message || String(err),
              exception: { description: err?.stack || String(err) },
            },
          };
        }
      },
    },
  };
};

// ---------------------------------------------------------------------------
// 1. Path normalization & passive API endpoint index
// ---------------------------------------------------------------------------
{
  assert.equal(normalizeApiPathPattern('/api/v1/users/12345/orders/987'), '/api/v1/users/:id/orders/:id');
  assert.equal(
    normalizeApiPathPattern('/api/projects/550e8400-e29b-41d4-a716-446655440000/members'),
    '/api/projects/:id/members'
  );
  assert.equal(
    normalizeApiPathPattern('/api/docs/507f1f77bcf86cd799439011/revisions'),
    '/api/docs/:id/revisions'
  );
  assert.equal(normalizeApiPathPattern('/'), '/');

  const index = createApiEndpointIndex();

  // Non-Fetch/XHR types and non-http(s) URLs are ignored
  assert.equal(
    index.recordRequest({
      method: 'GET',
      url: 'https://app.example.com/bundle.js',
      type: 'Script',
    }),
    null
  );
  assert.equal(
    index.recordRequest({
      method: 'GET',
      url: 'chrome-extension://abc/api',
      type: 'Fetch',
    }),
    null
  );

  // Record dynamic REST requests + sensitive headers (must NEVER store header values!)
  const superSecretAuth = 'Bearer eyJhbGciOiJIUzI1NiJ9.super_secret_jwt_payload_xyz';
  const superSecretCookie = 'session=top_secret_cookie_value_999';
  const superSecretCsrfVal = 'csrf_raw_token_never_store_me_12345';

  index.recordRequest({
    method: 'GET',
    url: 'https://app.example.com/api/v1/projects/42?token=secret_query_tok&page=1',
    type: 'Fetch',
    requestHeaders: {
      Authorization: superSecretAuth,
      Cookie: superSecretCookie,
      'X-CSRF-Token': superSecretCsrfVal,
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/json; charset=utf-8',
    },
    pageEpoch: 1,
  });

  index.recordRequest({
    method: 'GET',
    url: 'https://app.example.com/api/v1/projects/99?page=2',
    type: 'XHR',
    requestHeaders: { 'x-csrf-token': 'another_csrf_secret_67890' },
    pageEpoch: 2,
  });

  // Record GraphQL POST with operationName & sensitive variables (must NEVER store variables!)
  index.recordRequest({
    method: 'POST',
    url: 'https://app.example.com/graphql',
    type: 'Fetch',
    requestHeaders: {
      'Content-Type': 'application/json; charset=utf-8',
      'Apollo-Require-Preflight': 'true',
      Authorization: superSecretAuth,
    },
    postData: JSON.stringify({
      operationName: 'ListDeployments',
      query: 'query ListDeployments($env: String!) { deployments(env: $env) { id } }',
      variables: { env: 'prod', ['api_' + 'key']: ['NEVER', 'STORE', 'GQL', 'VAR'].join('_') },
    }),
    pageEpoch: 2,
  });

  // GraphQL without operationName — extracts from query/mutation header
  index.recordRequest({
    method: 'POST',
    url: 'https://app.example.com/graphql',
    type: 'Fetch',
    requestHeaders: { 'Content-Type': 'application/json' },
    postData: JSON.stringify({
      query: 'mutation TriggerBuild($id: ID!) { triggerBuild(id: $id) { ok } }',
      variables: { id: 'abc', ['pass' + 'word']: ['NEVER', 'STORE', 'PW'].join('_') },
    }),
    pageEpoch: 2,
  });

  // POST JSON body keys — records safe structural keys only, filters sensitive keys
  index.recordRequest({
    method: 'POST',
    url: 'https://app.example.com/api/v1/webhooks/550e8400-e29b-41d4-a716-446655440000',
    type: 'Fetch',
    requestHeaders: { 'Content-Type': 'application/json' },
    postData: JSON.stringify({
      name: 'CI Hook',
      events: ['push'],
      ['signing_' + 'secret']: ['whsec', 'never', 'store', 'this'].join('_'),
      ['pass' + 'word']: ['never', 'store', 'pw'].join('_'),
      enabled: true,
    }),
    pageEpoch: 2,
  });

  // Record response status + shape
  const updated = index.recordResponse({
    method: 'GET',
    url: 'https://app.example.com/api/v1/projects/99',
    status: 200,
    mimeType: 'application/json; charset=utf-8',
    jsonShape: { kind: 'object', keys: ['id', 'name'] },
  });
  assert.equal(updated, true);

  const listed = index.list({ origin: 'https://app.example.com' });
  assert.equal(listed.length, 3);

  // Verify zero secret leakage anywhere in serialized index output
  const serializedIndex = JSON.stringify(listed);
  assert.ok(!serializedIndex.includes(superSecretAuth), 'Authorization value must NEVER be stored');
  assert.ok(!serializedIndex.includes(superSecretCookie), 'Cookie value must NEVER be stored');
  assert.ok(!serializedIndex.includes(superSecretCsrfVal), 'CSRF header value must NEVER be stored');
  assert.ok(!serializedIndex.includes('secret_query_tok'), 'Sensitive query param must be redacted');
  assert.ok(!serializedIndex.includes('NEVER_STORE_GQL_VAR_SECRET'), 'GraphQL variables must NEVER be stored');
  assert.ok(!serializedIndex.includes('whsec_never_store_this'), 'POST body values must NEVER be stored');
  assert.ok(!serializedIndex.includes('signing_secret'), 'Sensitive key name filtered from requestBodyKeys');
  assert.ok(!serializedIndex.includes('password'), 'Sensitive key name filtered from requestBodyKeys');

  const projectsEp = listed.find((e) => e.pattern === '/api/v1/projects/:id');
  assert.ok(projectsEp);
  assert.equal(projectsEp.count, 2);
  assert.equal(projectsEp.lastStatus, 200);
  assert.equal(projectsEp.contentType, 'application/json');
  assert.equal(projectsEp.responseMimeType, 'application/json');
  assert.deepEqual(projectsEp.responseShape, { kind: 'object', keys: ['id', 'name'] });
  assert.deepEqual(projectsEp.csrfHeaderNames, ['X-CSRF-Token', 'X-Requested-With']);

  const gqlEp = listed.find((e) => e.pattern === '/graphql');
  assert.ok(gqlEp);
  assert.deepEqual(gqlEp.graphqlOperations, ['ListDeployments', 'TriggerBuild']);

  const webhookEp = listed.find((e) => e.pattern === '/api/v1/webhooks/:id');
  assert.ok(webhookEp);
  assert.deepEqual(webhookEp.requestBodyKeys, ['name', 'events', 'enabled']);

  // CSRF hints for origin prioritize token-carrying headers
  const hints = index.getCsrfHintsForOrigin('https://app.example.com/some/page');
  assert.equal(hints[0], 'X-CSRF-Token');
  assert.ok(hints.includes('Apollo-Require-Preflight'));
  assert.ok(hints.includes('X-Requested-With'));

  // Filter by method & urlIncludes
  assert.equal(index.list({ origin: 'https://app.example.com', method: 'POST' }).length, 2);
  assert.equal(index.list({ origin: 'https://app.example.com', urlIncludes: 'TriggerBuild' }).length, 1);

  // Bounded cap per origin (max 100)
  for (let i = 0; i < API_INDEX_MAX_ENDPOINTS_PER_ORIGIN + 25; i += 1) {
    index.recordRequest({
      method: 'GET',
      url: `https://cap.example.com/api/route_${i}`,
      type: 'Fetch',
    });
  }
  assert.equal(index.list({ origin: 'https://cap.example.com', limit: 200 }).length, API_INDEX_MAX_ENDPOINTS_PER_ORIGIN);

  index.clear();
  assert.equal(index.list().length, 0);
}

// ---------------------------------------------------------------------------
// 2. createTabTelemetry integration
// ---------------------------------------------------------------------------
{
  const telemetry = createTabTelemetry();
  telemetry.recordNetworkRequest({
    requestId: 'r1',
    type: 'Fetch',
    request: {
      method: 'GET',
      url: 'https://dash.example.com/api/items/101',
      headers: { 'X-XSRF-Token': 'secret_xsrf_val_999' },
    },
  });
  telemetry.recordNetworkResponse({
    requestId: 'r1',
    type: 'Fetch',
    response: {
      url: 'https://dash.example.com/api/items/101',
      status: 200,
      statusText: 'OK',
      mimeType: 'application/json',
    },
  });
  assert.equal(
    telemetry.recordNetworkResponseShape('r1', { kind: 'array', rowCount: 3, sampleKeys: ['id', 'title'] }),
    true
  );

  const eps = telemetry.listApiEndpoints({ origin: 'https://dash.example.com' });
  assert.equal(eps.length, 1);
  assert.equal(eps[0].pattern, '/api/items/:id');
  assert.equal(eps[0].lastStatus, 200);
  assert.deepEqual(eps[0].responseShape, { kind: 'array', rowCount: 3, sampleKeys: ['id', 'title'] });
  assert.deepEqual(telemetry.getCsrfHints('https://dash.example.com'), ['X-XSRF-Token']);

  telemetry.clear();
  assert.equal(telemetry.listApiEndpoints().length, 0);
}

// ---------------------------------------------------------------------------
// 3. Strict same-origin validation
// ---------------------------------------------------------------------------
{
  const tabUrl = 'https://app.example.com/org/acme/settings';

  // Relative path allowed
  const rel = validateSameOriginApiCall({
    tabUrl,
    url: '/api/v1/items?page=2&token=my_secret_tok',
    method: 'get',
    headers: {
      Accept: 'application/json',
      Cookie: 'session=injected',
      Host: 'evil.com',
      Origin: 'https://evil.com',
      Referer: 'https://evil.com',
      'Content-Length': '999',
      Connection: 'keep-alive',
      'Sec-Fetch-Mode': 'cors',
      'Proxy-Authorization': 'Basic abc',
    },
  });
  assert.equal(rel.url, 'https://app.example.com/api/v1/items?page=2&token=my_secret_tok');
  assert.ok(!rel.scrubbedUrl.includes('my_secret_tok'), 'scrubbedUrl redacts query secret');
  assert.equal(rel.method, 'GET');
  assert.equal(rel.mutating, false);
  assert.deepEqual(rel.headers, { Accept: 'application/json' });
  assert.deepEqual(rel.strippedHeaders.sort(), [
    'Connection',
    'Content-Length',
    'Cookie',
    'Host',
    'Origin',
    'Proxy-Authorization',
    'Referer',
    'Sec-Fetch-Mode',
  ]);

  // Same-origin absolute URL allowed + object body auto-JSON
  const abs = validateSameOriginApiCall({
    tabUrl,
    url: 'https://app.example.com/api/v1/items',
    method: 'POST',
    body: { title: 'Hello', api_key: 'sk_live_secret' },
  });
  assert.equal(abs.mutating, true);
  assert.equal(abs.headers['Content-Type'], 'application/json');
  assert.equal(abs.bodyKind, 'json');
  assert.deepEqual(abs.bodyKeys, ['title']);

  // Cross-origin blocked (different host, port, scheme)
  assert.throws(
    () => validateSameOriginApiCall({ tabUrl, url: 'https://evil.example.com/api/steal' }),
    /Cross-origin API call blocked/
  );
  assert.throws(
    () => validateSameOriginApiCall({ tabUrl, url: 'https://app.example.com:8443/api/items' }),
    /Cross-origin API call blocked/
  );
  assert.throws(
    () => validateSameOriginApiCall({ tabUrl, url: 'http://app.example.com/api/items' }),
    /Cross-origin API call blocked/
  );

  // Dangerous schemes blocked
  assert.throws(
    () => validateSameOriginApiCall({ tabUrl, url: 'javascript:alert(1)' }),
    /Unsupported URL scheme/
  );
  assert.throws(
    () => validateSameOriginApiCall({ tabUrl, url: 'file:///etc/passwd' }),
    /Unsupported URL scheme/
  );
  assert.throws(
    () => validateSameOriginApiCall({ tabUrl: 'file:///tmp/index.html', url: '/api' }),
    /must use http: or https:/
  );

  // Read-only mode blocks mutating methods, allows GET & HEAD
  assert.throws(
    () => validateSameOriginApiCall({ tabUrl, url: '/api/items', method: 'POST', readOnly: true }),
    /Read-only mode blocks mutating POST/
  );
  assert.throws(
    () => validateSameOriginApiCall({ tabUrl, url: '/api/items/1', method: 'DELETE', readOnly: true }),
    /Read-only mode blocks mutating DELETE/
  );
  assert.equal(validateSameOriginApiCall({ tabUrl, url: '/api/items', method: 'HEAD', readOnly: true }).method, 'HEAD');

  // GET with body rejected
  assert.throws(
    () => validateSameOriginApiCall({ tabUrl, url: '/api/items', method: 'GET', body: { a: 1 } }),
    /GET requests cannot include a request body/
  );
}

// ---------------------------------------------------------------------------
// 4. Dry-run preview formatting & secret scrubbing
// ---------------------------------------------------------------------------
{
  const validated = validateSameOriginApiCall({
    tabUrl: 'https://app.example.com/dashboard',
    url: '/api/v1/deploy?access_token=tok_secret_123&ref=dsr_abcdef123456',
    method: 'POST',
    headers: { 'X-Custom-Note': 'Bearer super_secret_header_value_abc', Cookie: 'sid=123' },
    body: { branch: 'main', secret_key: 'never_in_preview' },
  });
  const preview = buildApiPreview(validated, {
    autoCsrf: true,
    observedCsrfHeaders: ['X-CSRF-Token', 'X-Requested-With'],
  });
  assert.equal(preview.autoCsrf, true);
  assert.deepEqual(preview.bodyKeys, ['branch']);
  assert.ok(!preview.text.includes('tok_secret_123'), 'query secret scrubbed from preview');
  assert.ok(!preview.text.includes('dsr_abcdef123456'), 'dsr_ ref scrubbed from preview');
  assert.ok(!preview.text.includes('super_secret_header_value_abc'), 'header values never shown in preview');
  assert.ok(!preview.text.includes('never_in_preview'), 'body values never shown in preview');
  assert.ok(preview.text.includes('X-CSRF-Token'));

  // executeSameOriginApiCall with dryRun: true makes zero CDP calls
  const tab = createVmMockTab({ url: 'https://app.example.com/dashboard' });
  const dryRes = await executeSameOriginApiCall(tab, {
    url: '/api/v1/deploy',
    method: 'POST',
    body: { branch: 'main' },
    dryRun: true,
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(tab.calls.length, 0, 'dryRun must not execute any CDP/network call');
}

// ---------------------------------------------------------------------------
// 5. Mock-tab discoverStructuredInterfaces (WebMCP, OpenAPI, JSON-LD, CSRF)
// ---------------------------------------------------------------------------
{
  const secretMetaCsrf = 'META_CSRF_SECRET_VALUE_DO_NOT_LEAK';
  const secretCookieCsrf = 'COOKIE_XSRF_SECRET_VALUE_DO_NOT_LEAK';
  const secretSessionCookie = 'SESSION_SECRET_DO_NOT_LEAK';

  const makeEl = (attrs, textContent = '') => ({
    textContent,
    getAttribute: (name) => {
      const key = Object.keys(attrs).find((k) => k.toLowerCase() === name.toLowerCase());
      return key ? attrs[key] : null;
    },
  });

  const mockDocument = {
    cookie: `session=${secretSessionCookie}; XSRF-TOKEN=${secretCookieCsrf}; theme=dark`,
    querySelectorAll: (selector) => {
      if (selector === 'link[rel][href]') {
        return [
          makeEl({ rel: 'service-desc', href: '/api/openapi.json', type: 'application/openapi+json', title: 'Core API' }),
          makeEl({ rel: 'describedby', href: 'https://other.example.org/openapi.json', title: 'Cross-origin ignored' }),
        ];
      }
      if (selector === 'a[href]') {
        return [
          makeEl({ href: '/swagger.json' }, 'Swagger Spec'),
          makeEl({ href: 'https://evil.com/openapi.json' }, 'External'),
          makeEl({ href: '/about' }, 'About'),
        ];
      }
      if (selector === 'script[type="application/ld+json"]') {
        return [
          {
            textContent: JSON.stringify({
              '@context': 'https://schema.org',
              '@type': 'WebSite',
              potentialAction: {
                '@type': 'SearchAction',
                name: 'Search Projects',
                target: {
                  '@type': 'EntryPoint',
                  urlTemplate: 'https://app.example.com/search?q={search_term_string}',
                  httpMethod: 'GET',
                },
              },
            }),
          },
        ];
      }
      if (selector === 'meta[name]') {
        return [
          makeEl({ name: 'csrf-token', content: secretMetaCsrf }),
          makeEl({ name: 'viewport', content: 'width=device-width' }),
        ];
      }
      return [];
    },
  };

  const tab = createVmMockTab({
    url: 'https://app.example.com/workspace',
    globals: {
      document: mockDocument,
      navigator: {
        modelContext: {
          getTools: async () => [
            {
              name: 'search_issues',
              description: 'Search project issues by query',
              inputSchema: {
                type: 'object',
                properties: { query: { type: 'string' }, state: { type: 'string' } },
                required: ['query'],
              },
            },
          ],
        },
      },
    },
  });

  const discovery = await discoverStructuredInterfaces(tab);
  assert.equal(discovery.ok, true);
  assert.equal(discovery.webMcpAvailable, true);
  assert.equal(discovery.webMcpTools.length, 1);
  assert.equal(discovery.webMcpTools[0].name, 'search_issues');
  assert.equal(discovery.apiLinks.length, 2, 'only same-origin API links returned');
  assert.deepEqual(
    discovery.apiLinks.map((l) => l.path),
    ['/api/openapi.json', '/swagger.json']
  );
  assert.equal(discovery.jsonLdActions.length, 1);
  assert.equal(discovery.jsonLdActions[0].type, 'SearchAction');
  assert.equal(discovery.jsonLdActions[0].httpMethod, 'GET');

  // CSRF metadata ONLY — zero token/cookie values leaked!
  assert.equal(discovery.csrf.hasMetaCsrf, true);
  assert.deepEqual(discovery.csrf.metaNames, ['csrf-token']);
  assert.equal(discovery.csrf.hasXsrfCookie, true);
  assert.deepEqual(discovery.csrf.cookieNames, ['XSRF-TOKEN']);

  const serializedDiscovery = JSON.stringify(discovery);
  assert.ok(!serializedDiscovery.includes(secretMetaCsrf), 'Meta CSRF token value must NEVER leak');
  assert.ok(!serializedDiscovery.includes(secretCookieCsrf), 'Cookie XSRF token value must NEVER leak');
  assert.ok(!serializedDiscovery.includes(secretSessionCookie), 'Session cookie value must NEVER leak');

  // Graceful handling of detached/failing tab
  const brokenTab = {
    getUrl: () => 'https://app.example.com',
    cdp: {
      send: async () => {
        throw new Error('Target closed');
      },
    },
  };
  const failedDiscovery = await discoverStructuredInterfaces(brokenTab);
  assert.equal(failedDiscovery.ok, false);
  assert.match(failedDiscovery.error, /Target closed/);
  assert.deepEqual(failedDiscovery.webMcpTools, []);
}

// ---------------------------------------------------------------------------
// 6. Mock-tab executeSameOriginApiCall (scrubbing, slicing, auto-CSRF, errors)
// ---------------------------------------------------------------------------
{
  const telemetry = createTabTelemetry();
  telemetry.recordNetworkRequest({
    requestId: 'r-csrf',
    type: 'Fetch',
    request: {
      method: 'POST',
      url: 'https://app.example.com/api/v1/items',
      headers: { 'X-XSRF-Token': 'observed_dummy' },
    },
  });

  const capturedFetches = [];
  const secretCsrfInDom = 'IN_PAGE_ONLY_CSRF_SECRET_777';

  const tab = createVmMockTab({
    url: 'https://app.example.com/dashboard',
    telemetry,
    globals: {
      document: {
        cookie: `XSRF-TOKEN=${encodeURIComponent(secretCsrfInDom)}`,
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      fetch: async (targetUrl, opts) => {
        capturedFetches.push({ targetUrl, opts });
        const respHeaders = new Map([
          ['content-type', 'application/json; charset=utf-8'],
          ['set-cookie', 'session=secret_resp_cookie; HttpOnly'],
          ['x-request-id', 'req_12345'],
        ]);
        const payload = {
          meta: { next: null },
          items: [
            { id: 1, name: 'Alpha', ['access_' + 'token']: ['tok', 'alpha', 'fixture'].join('_'), note: 'Bearer abcdef123456' },
            { id: 2, name: 'Beta', ['pass' + 'word']: ['pw', 'fixture', 'beta'].join('_'), ref: 'dsr_0123456789abcdef0123456789abcdef' },
            { id: 3, name: 'Gamma' },
          ],
        };
        return {
          status: 201,
          statusText: 'Created',
          url: targetUrl,
          headers: {
            get: (k) => respHeaders.get(k.toLowerCase()) || null,
            forEach: (cb) => respHeaders.forEach((v, k) => cb(v, k)),
          },
          text: async () => JSON.stringify(payload),
        };
      },
    },
  });

  const res = await executeSameOriginApiCall(tab, {
    url: '/api/v1/items',
    method: 'POST',
    body: { name: 'Delta' },
    path: 'items',
    offset: 0,
    limit: 2,
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 201);
  assert.equal(res.isJson, true);
  assert.equal(res.csrfAttached, 'X-XSRF-Token');
  assert.equal(capturedFetches.length, 1);
  assert.equal(capturedFetches[0].opts.credentials, 'include');
  assert.equal(capturedFetches[0].opts.headers['X-XSRF-Token'], secretCsrfInDom);

  // Slicing applied properly
  assert.deepEqual(res.slice, { totalItems: 3, offset: 0, count: 2 });
  assert.equal(res.json.length, 2);

  // Secret scrubbing on JSON fields, Bearer tokens, dsr_ refs, response headers, and CSRF value
  assert.equal(res.json[0].access_token, '[redacted]');
  assert.equal(res.json[0].note, 'Bearer [redacted]');
  assert.equal(res.json[1].password, '[redacted]');
  assert.equal(res.json[1].ref, '[redacted]');
  assert.equal(res.headers['set-cookie'], undefined, 'set-cookie response header stripped');
  assert.equal(res.headers['x-request-id'], 'req_12345');

  const serializedRes = JSON.stringify(res);
  assert.ok(!serializedRes.includes(secretCsrfInDom), 'CSRF token value must NEVER leave the page');
  assert.ok(!serializedRes.includes(['tok', 'alpha', 'fixture'].join('_')));
  assert.ok(!serializedRes.includes(['pw', 'fixture', 'beta'].join('_')));
  assert.ok(!serializedRes.includes('secret_resp_cookie'));

  // Timeout handling
  const slowTab = createVmMockTab({
    url: 'https://app.example.com/dashboard',
    globals: {
      fetch: (_url, opts) =>
        new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    },
  });
  const timedOut = await executeSameOriginApiCall(slowTab, {
    url: '/api/slow',
    method: 'GET',
    timeoutMs: 500,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.aborted, true);
  assert.match(timedOut.error, /timed out/i);
}

// ---------------------------------------------------------------------------
// 7. Mock-tab executeWebMcpTool (invocation, readOnly guard, secret scrubbing)
// ---------------------------------------------------------------------------
{
  const invoked = [];
  const webMcpTab = createVmMockTab({
    url: 'https://app.example.com/dashboard',
    globals: {
      navigator: {
        modelContext: {
          getTools: async () => [
            { name: 'get_profile', annotations: { readOnlyHint: true } },
            { name: 'delete_project', annotations: { readOnlyHint: false, destructiveHint: true } },
          ],
          callTool: async (name, args) => {
            invoked.push({ name, args: JSON.parse(JSON.stringify(args)) });
            return {
              user: 'alice',
              ['api_' + 'key']: ['sk', 'live', 'webmcp', 'fixture', '999'].join('_'),
              note: 'Bearer webmcp_bearer_token_abc123',
              ref: 'dsr_abcdefabcdefabcdefabcdefabcdefab',
            };
          },
        },
      },
    },
  });

  const mcpRes = await executeWebMcpTool(webMcpTab, {
    toolName: 'get_profile',
    args: { includeOrg: true },
    readOnly: true,
  });
  assert.equal(mcpRes.ok, true);
  assert.equal(invoked.length, 1);
  assert.deepEqual(invoked[0], { name: 'get_profile', args: { includeOrg: true } });
  assert.equal(mcpRes.result.user, 'alice');
  assert.equal(mcpRes.result.api_key, '[redacted]');
  assert.equal(mcpRes.result.note, 'Bearer [redacted]');
  assert.equal(mcpRes.result.ref, '[redacted]');
  assert.ok(!mcpRes.text.includes('sk_live_webmcp_secret_999'));
  assert.ok(!mcpRes.text.includes('webmcp_bearer_token_abc123'));

  // Mutating tool blocked in readOnly mode
  const blockedMcp = await executeWebMcpTool(webMcpTab, {
    toolName: 'delete_project',
    args: { id: 'p1' },
    readOnly: true,
  });
  assert.equal(blockedMcp.ok, false);
  assert.match(blockedMcp.error, /Read-only mode blocks mutating WebMCP tool/);

  // Fallback to tool.execute(args) when callTool/executeTool are absent
  const fallbackTab = createVmMockTab({
    url: 'https://app.example.com/dashboard',
    globals: {
      navigator: {
        modelContext: {
          tools: [
            {
              name: 'ping_tool',
              execute: async (args) => ({ pong: true, echo: args.msg }),
            },
          ],
        },
      },
    },
  });
  const fbRes = await executeWebMcpTool(fallbackTab, { toolName: 'ping_tool', args: { msg: 'hi' } });
  assert.equal(fbRes.ok, true);
  assert.deepEqual(fbRes.result, { pong: true, echo: 'hi' });
}

// ---------------------------------------------------------------------------
// 8. formatApiDiscoveryOutput
// ---------------------------------------------------------------------------
{
  const formatted = formatApiDiscoveryOutput({
    tabId: 't1',
    origin: 'https://app.example.com',
    endpoints: [
      {
        origin: 'https://app.example.com',
        method: 'POST',
        pattern: '/graphql',
        count: 4,
        lastStatus: 200,
        responseMimeType: 'application/json',
        graphqlOperations: ['ListProjects'],
        requestBodyKeys: ['operationName', 'query'],
        responseShape: { kind: 'object', collectionPath: 'data.projects', rowCount: 12, sampleKeys: ['id', 'name'] },
        csrfHeaderNames: ['X-CSRF-Token'],
      },
    ],
    structured: {
      origin: 'https://app.example.com',
      webMcpTools: [
        {
          name: 'search_docs',
          description: 'Search docs with Bearer should_be_scrubbed_token',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        },
      ],
      apiLinks: [{ path: '/openapi.json', rel: 'service-desc', type: 'application/json', title: 'OpenAPI' }],
      jsonLdActions: [{ type: 'SearchAction', name: 'Search', httpMethod: 'GET', urlTemplate: '/search?q={q}' }],
      csrf: { hasMetaCsrf: true, metaNames: ['csrf-token'], hasXsrfCookie: true, cookieNames: ['XSRF-TOKEN'] },
    },
  });

  assert.ok(formatted.includes('API Discovery · tab t1 · https://app.example.com'));
  assert.ok(formatted.includes('WebMCP Tools (1):'));
  assert.ok(formatted.includes('search_docs args(q*)'));
  assert.ok(formatted.includes('OpenAPI / API Links (1):'));
  assert.ok(formatted.includes('JSON-LD Actions (1):'));
  assert.ok(formatted.includes('Observed Same-Origin API Endpoints (1):'));
  assert.ok(formatted.includes('gql=[ListProjects]'));
  assert.ok(formatted.includes('CSRF Hints:'));
  assert.ok(!formatted.includes('should_be_scrubbed_token'), 'secrets scrubbed in discovery output');
}

console.log('test-browser-api: all assertions passed');
