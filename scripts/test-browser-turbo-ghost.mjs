// Unit tests for Turbo Mode (src/main/browser/turbo.js) and
// Parallel Ghost Workers / Speculative Tab Forking (src/main/browser/ghost-workers.js).
// Pure Node ESM, deterministic, offline, zero Electron dependency.
//
//   node --no-warnings scripts/test-browser-turbo-ghost.mjs
import assert from 'node:assert/strict';

import { saveSecretRef, SECRET_REDACTED } from '../src/main/secret-requests.js';
import {
  TURBO_BLOCKED_URL_PATTERNS,
  TURBO_NON_IMAGE_BLOCKED_PATTERNS,
  TURBO_STYLE_ELEMENT_ID,
  TURBO_ZERO_ANIMATION_CSS,
  disableTurboMode,
  enableTurboMode,
  waitForTurboLandmark,
} from '../src/main/browser/turbo.js';
import {
  GHOST_DEFAULT_CONCURRENCY,
  GHOST_DEFAULT_TIMEOUT_MS,
  GHOST_MAX_CONCURRENCY,
  GHOST_MAX_TIMEOUT_MS,
  GHOST_MAX_URLS,
  formatParallelGhostOutput,
  matchesRaceCondition,
  runParallelGhostBatch,
  validateGhostUrls,
} from '../src/main/browser/ghost-workers.js';
import {
  createGhostDomainStore,
  getGhostDomainStorePath,
  normalizeGhostDomain,
  setGhostDomainStorePath,
} from '../src/main/browser/ghost-domains.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const makeMockTab = ({ failCommands = new Set(), onSend } = {}) => {
  const calls = [];
  let attached = 0;
  let scriptSeq = 1;
  return {
    id: 't1',
    turboActive: false,
    turboAllowImages: false,
    turboScriptId: null,
    calls,
    get attachedCount() {
      return attached;
    },
    cdp: {
      async attach() {
        if (failCommands.has('attach')) throw new Error('attach failed');
        attached += 1;
      },
      async send(method, params = {}) {
        calls.push({ method, params });
        if (failCommands.has(method)) throw new Error(`${method} failed`);
        if (onSend) {
          const custom = await onSend(method, params, calls.length);
          if (custom !== undefined) return custom;
        }
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          return { identifier: `script-${scriptSeq++}` };
        }
        if (method === 'Runtime.evaluate') {
          return { result: { value: true } };
        }
        return {};
      },
    },
  };
};

// =============================================================================
// 1. Turbo Mode: patterns, CSS, enable/disable, idempotency, error resilience
// =============================================================================
{
  // Required patterns present in TURBO_BLOCKED_URL_PATTERNS and excluded properly in non-image list
  for (const pat of [
    '*google-analytics.com*',
    '*googletagmanager.com*',
    '*doubleclick.net*',
    '*segment.io*',
    '*mixpanel.com*',
    '*hotjar.com*',
    '*intercom.io*',
    '*facebook.net*',
    '*fullstory.com*',
    '*.woff*',
    '*.woff2*',
    '*.ttf*',
    '*.otf*',
    '*.eot*',
    '*.mp4*',
    '*.webm*',
    '*.mov*',
    '*.mp3*',
    '*.wav*',
    '*.ogg*',
    '*.png*',
    '*.jpg*',
    '*.jpeg*',
    '*.gif*',
    '*.webp*',
    '*.avif*',
    '*.ico*',
  ]) {
    assert.ok(TURBO_BLOCKED_URL_PATTERNS.includes(pat), `expected pattern ${pat}`);
  }
  assert.ok(TURBO_NON_IMAGE_BLOCKED_PATTERNS.includes('*google-analytics.com*'));
  assert.ok(TURBO_NON_IMAGE_BLOCKED_PATTERNS.includes('*.woff2*'));
  assert.ok(TURBO_NON_IMAGE_BLOCKED_PATTERNS.includes('*.mp4*'));
  assert.equal(TURBO_NON_IMAGE_BLOCKED_PATTERNS.includes('*.png*'), false, 'allowImages keeps png');
  assert.equal(TURBO_NON_IMAGE_BLOCKED_PATTERNS.includes('*.webp*'), false, 'allowImages keeps webp');
  assert.match(TURBO_ZERO_ANIMATION_CSS, /animation-duration:\s*0ms\s*!important/);
  assert.match(TURBO_ZERO_ANIMATION_CSS, /transition-duration:\s*0ms\s*!important/);
  assert.match(TURBO_ZERO_ANIMATION_CSS, /scroll-behavior:\s*auto\s*!important/);

  // Enable Turbo Mode (default allowImages: false)
  const tab = makeMockTab();
  const enabled = await enableTurboMode(tab);
  assert.equal(enabled.ok, true);
  assert.equal(enabled.active, true);
  assert.equal(enabled.allowImages, false);
  assert.equal(tab.attachedCount, 1);
  assert.equal(tab.turboActive, true);
  assert.equal(tab.turboAllowImages, false);
  assert.equal(tab.turboScriptId, 'script-1');

  const methods = tab.calls.map((c) => c.method);
  assert.deepEqual(methods, [
    'Network.enable',
    'Network.setBlockedURLs',
    'Page.addScriptToEvaluateOnNewDocument',
    'Runtime.evaluate',
  ]);
  assert.deepEqual(tab.calls[1].params.urls, [...TURBO_BLOCKED_URL_PATTERNS]);
  assert.ok(tab.calls[2].params.source.includes(TURBO_STYLE_ELEMENT_ID));
  assert.ok(tab.calls[3].params.expression.includes(TURBO_STYLE_ELEMENT_ID));

  // Re-enabling with identical options is an idempotent no-op
  const callCountBefore = tab.calls.length;
  const again = await enableTurboMode(tab);
  assert.equal(again.ok, true);
  assert.equal(again.alreadyActive, true);
  assert.equal(tab.calls.length, callCountBefore);

  // Switching allowImages: true updates blocked URLs without re-adding document script
  const withImages = await enableTurboMode(tab, { allowImages: true });
  assert.equal(withImages.ok, true);
  assert.equal(tab.turboAllowImages, true);
  assert.equal(tab.turboScriptId, 'script-1');
  const setBlockedCalls = tab.calls.filter((c) => c.method === 'Network.setBlockedURLs');
  assert.equal(setBlockedCalls.length, 2);
  assert.deepEqual(setBlockedCalls[1].params.urls, [...TURBO_NON_IMAGE_BLOCKED_PATTERNS]);
  const addScriptCalls = tab.calls.filter((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument');
  assert.equal(addScriptCalls.length, 1, 'document script is not duplicated');

  // Disable Turbo Mode cleans up blocked URLs, document script, and injected <style>
  const disabled = await disableTurboMode(tab);
  assert.equal(disabled.ok, true);
  assert.equal(disabled.active, false);
  assert.equal(tab.turboActive, false);
  assert.equal(tab.turboScriptId, null);

  const tailCalls = tab.calls.slice(-3);
  assert.deepEqual(
    tailCalls.map((c) => c.method),
    ['Network.setBlockedURLs', 'Page.removeScriptToEvaluateOnNewDocument', 'Runtime.evaluate']
  );
  assert.deepEqual(tailCalls[0].params.urls, []);
  assert.equal(tailCalls[1].params.identifier, 'script-1');
  assert.ok(tailCalls[2].params.expression.includes(TURBO_STYLE_ELEMENT_ID));
  assert.ok(tailCalls[2].params.expression.includes('removeChild'));

  // Graceful handling of CDP errors (never throws fatally)
  const failingTab = makeMockTab({ failCommands: new Set(['attach']) });
  const failRes = await enableTurboMode(failingTab);
  assert.equal(failRes.ok, false);
  assert.equal(failingTab.turboActive, false);

  const partialFailTab = makeMockTab({ failCommands: new Set(['Network.setBlockedURLs', 'Page.addScriptToEvaluateOnNewDocument']) });
  const partialRes = await enableTurboMode(partialFailTab);
  assert.equal(partialRes.ok, false);

  const disableMissing = await disableTurboMode(null);
  assert.equal(disableMissing.ok, false);

  // Target-host exclusion: navigating directly to intercom.io / segment.io / mixpanel.com
  // excludes matching tracker pattern so the app itself is never blocked by ERR_BLOCKED_BY_CLIENT.
  const intercomTab = makeMockTab();
  const intercomEnabled = await enableTurboMode(intercomTab, { targetUrl: 'https://app.intercom.io/inbox' });
  assert.equal(intercomEnabled.ok, true);
  const intercomBlocked = intercomTab.calls.find((c) => c.method === 'Network.setBlockedURLs').params.urls;
  assert.equal(intercomBlocked.includes('*intercom.io*'), false, 'target host tracker pattern excluded');
  assert.equal(intercomBlocked.includes('*segment.io*'), true, 'other tracker patterns remain blocked');
  assert.equal(intercomBlocked.includes('*.png*'), true, 'query-string image pattern present');

  // Navigating the same tab to another host updates blocked URLs without duplicating document script
  const exampleEnabled = await enableTurboMode(intercomTab, { targetUrl: 'https://app.example.com/home' });
  assert.equal(exampleEnabled.ok, true);
  assert.equal(exampleEnabled.alreadyActive, undefined);
  const blockedCalls = intercomTab.calls.filter((c) => c.method === 'Network.setBlockedURLs');
  assert.equal(blockedCalls.length, 2);
  assert.equal(blockedCalls[1].params.urls.includes('*intercom.io*'), true);
  assert.equal(
    intercomTab.calls.filter((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument').length,
    1
  );

  // disableTurboMode preserves turboScriptId if removeScriptToEvaluateOnNewDocument fails transiently
  const stickyTab = makeMockTab({ failCommands: new Set(['Page.removeScriptToEvaluateOnNewDocument']) });
  await enableTurboMode(stickyTab);
  assert.equal(stickyTab.turboScriptId, 'script-1');
  const stickyDisabled = await disableTurboMode(stickyTab);
  assert.equal(stickyDisabled.ok, false);
  assert.equal(stickyTab.turboScriptId, 'script-1', 'scriptId retained when remove failed on attached session');
}

// =============================================================================
// 2. waitForTurboLandmark: landmark settle, blank skip, error recovery, abort, timeout
// =============================================================================
{
  // Polls through loading -> transient error -> about:blank -> ready landmark
  let step = 0;
  const tab = makeMockTab({
    onSend: (method) => {
      if (method !== 'Runtime.evaluate') return undefined;
      step += 1;
      if (step === 1) return { result: { value: { ready: false, reason: 'loading', url: 'https://app.example.com' } } };
      if (step === 2) throw new Error('Execution context was destroyed');
      if (step === 3) return { result: { value: { ready: true, reason: 'complete', url: 'about:blank' } } };
      return { result: { value: { ready: true, reason: 'landmark', url: 'https://app.example.com/dashboard' } } };
    },
  });

  const res = await waitForTurboLandmark(tab, { timeoutMs: 2_000, pollMs: 10, ignoreBlank: true });
  assert.equal(res.settled, true);
  assert.equal(res.reason, 'landmark');
  assert.equal(res.url, 'https://app.example.com/dashboard');
  assert.equal(step, 4);

  // Respects AbortSignal immediately
  const abortController = new AbortController();
  const slowTab = makeMockTab({
    onSend: () => ({ result: { value: { ready: false, reason: 'loading', url: 'https://slow.example.com' } } }),
  });
  setTimeout(() => abortController.abort(), 30);
  const t0 = Date.now();
  const aborted = await waitForTurboLandmark(slowTab, {
    timeoutMs: 3_000,
    pollMs: 500,
    signal: abortController.signal,
  });
  assert.equal(aborted.settled, false);
  assert.equal(aborted.reason, 'aborted');
  assert.ok(Date.now() - t0 < 400, 'abort resolves promptly without waiting full poll/timeout');

  // Timeout when page never settles
  const timedOut = await waitForTurboLandmark(slowTab, { timeoutMs: 70, pollMs: 15 });
  assert.equal(timedOut.settled, false);
  assert.equal(timedOut.reason, 'timeout');
}

// =============================================================================
// 3. validateGhostUrls & constants
// =============================================================================
{
  assert.equal(GHOST_MAX_URLS, 10);
  assert.equal(GHOST_DEFAULT_CONCURRENCY, 5);
  assert.equal(GHOST_MAX_CONCURRENCY, 10);
  assert.equal(GHOST_DEFAULT_TIMEOUT_MS, 12_000);
  assert.equal(GHOST_MAX_TIMEOUT_MS, 30_000);

  const normalized = validateGhostUrls([
    'https://Example.COM/docs?a=1',
    {
      url: 'http://localhost:3000/status',
      label: 'Local Status',
      query: 'health|ok',
      mode: 'outline',
      max_chars: 1500,
      max_lines: 40,
    },
  ]);
  assert.equal(normalized.length, 2);
  assert.deepEqual(normalized[0], {
    index: 0,
    url: 'https://example.com/docs?a=1',
    origin: 'https://example.com',
    hostname: 'example.com',
    label: '',
    query: '',
    mode: null,
    maxChars: null,
    maxLines: null,
  });
  assert.deepEqual(normalized[1], {
    index: 1,
    url: 'http://localhost:3000/status',
    origin: 'http://localhost:3000',
    hostname: 'localhost',
    label: 'Local Status',
    query: 'health|ok',
    mode: 'outline',
    maxChars: 1500,
    maxLines: 40,
  });

  // Rejects invalid schemes and bad shapes
  assert.throws(() => validateGhostUrls([]), /non-empty array/);
  assert.throws(() => validateGhostUrls('https://example.com'), /non-empty array/);
  assert.throws(() => validateGhostUrls(['file:///etc/passwd']), /only allow http: and https:/);
  assert.throws(() => validateGhostUrls(['javascript:alert(1)']), /only allow http: and https:/);
  assert.throws(() => validateGhostUrls(['chrome://settings']), /only allow http: and https:/);
  assert.throws(() => validateGhostUrls(['data:text/html,hi']), /only allow http: and https:/);
  assert.throws(() => validateGhostUrls(['not a url']), /invalid URL/);

  // Caps at 10 URLs
  const ten = Array.from({ length: 10 }, (_, i) => `https://example.com/p/${i}`);
  assert.equal(validateGhostUrls(ten).length, 10);
  const eleven = Array.from({ length: 11 }, (_, i) => `https://example.com/p/${i}`);
  assert.throws(() => validateGhostUrls(eleven), /At most 10 URLs/);
}

// =============================================================================
// 4. matchesRaceCondition
// =============================================================================
{
  assert.equal(matchesRaceCondition({ ok: true, text: 'Some content', url: 'https://a.com' }), true);
  assert.equal(matchesRaceCondition({ ok: true, text: '   ', url: 'https://a.com' }), false);
  assert.equal(matchesRaceCondition({ ok: false, text: 'Error', url: 'https://a.com' }), false);
  assert.equal(matchesRaceCondition({ ok: true, cancelled: true, text: 'Content', url: 'https://a.com' }), false);
  assert.equal(
    matchesRaceCondition({ ok: true, text: '- (no elements matched query "foo")', url: 'https://a.com' }),
    false,
    'no-match sentinel does not count as content'
  );

  // matchText with OR clauses
  assert.equal(
    matchesRaceCondition(
      { ok: true, title: 'Pricing', text: 'Enterprise tier starts at $99/mo', url: 'https://acme.com/pricing' },
      { matchText: 'free plan|enterprise $99' }
    ),
    true
  );
  assert.equal(
    matchesRaceCondition(
      { ok: true, title: 'About', text: 'Founded in 2020', url: 'https://acme.com/about' },
      { matchText: 'free plan|enterprise $99' }
    ),
    false
  );

  // matchUrl + matchText combined
  assert.equal(
    matchesRaceCondition(
      { ok: true, text: 'API Key settings', url: 'https://dash.example.com/settings/tokens' },
      { matchUrl: '/settings/tokens', matchText: 'api key' }
    ),
    true
  );
  assert.equal(
    matchesRaceCondition(
      { ok: true, text: 'API Key settings', url: 'https://dash.example.com/login' },
      { matchUrl: '/settings/tokens', matchText: 'api key' }
    ),
    false
  );
}

// =============================================================================
// 5. runParallelGhostBatch mode: "all" (bounded concurrency, order, partial fail, scrubbing)
// =============================================================================
{
  const secretValue = 'super_secret_token_xyz_987654';
  saveSecretRef(secretValue, 'thread-ghost-test');

  let inFlight = 0;
  let maxInFlight = 0;
  const delays = [60, 15, 45, 5, 30];

  const batch = await runParallelGhostBatch({
    tasks: [
      { url: 'https://docs.example.com/a', label: 'Doc A', max_chars: 300 },
      { url: 'https://docs.example.com/b', label: 'Doc B' },
      { url: 'https://docs.example.com/c', label: 'Doc C' },
      { url: 'https://docs.example.com/d', label: 'Doc D' },
      { url: 'https://docs.example.com/e', label: 'Doc E' },
    ],
    mode: 'all',
    concurrency: 2,
    redactString: (s) => s.replace(/CUSTOM_PII_\d+/g, '[pii]'),
    executeGhostTask: async ({ index, url }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await sleep(delays[index]);
        if (index === 2) {
          throw new Error(`Network failed with ${secretValue} and CUSTOM_PII_42`);
        }
        return {
          ok: true,
          url: `${url}?leaked=${secretValue}`,
          title: `Title ${index}`,
          // Place secret near the end past truncation threshold to verify scrub runs BEFORE truncation
          text: `Page ${index} body has ${secretValue} and CUSTOM_PII_99 ${'x'.repeat(500)}`,
        };
      } finally {
        inFlight -= 1;
      }
    },
  });

  assert.equal(batch.ok, true);
  assert.equal(batch.mode, 'all');
  assert.ok(maxInFlight <= 2 && maxInFlight >= 2, `concurrency bounded to 2 (saw ${maxInFlight})`);
  assert.equal(batch.succeededCount, 4);
  assert.equal(batch.failedCount, 1);
  assert.equal(batch.cancelledCount, 0);
  assert.equal(batch.results.length, 5);
  assert.deepEqual(
    batch.results.map((r) => r.index),
    [0, 1, 2, 3, 4],
    'results preserved in original task order'
  );
  assert.equal(batch.results[2].ok, false);
  assert.ok(batch.results[2].error.includes(SECRET_REDACTED));
  assert.ok(batch.results[2].error.includes('[pii]'));
  assert.equal(batch.results[2].error.includes(secretValue), false);
  assert.equal(batch.results[0].text.length <= 300, true, 'per-task max_chars applied after scrubbing');
  assert.equal(batch.results[0].text.includes(secretValue), false);
  assert.ok(batch.results[0].text.includes(SECRET_REDACTED));
  assert.ok(batch.results[0].text.includes('[pii]'));
  assert.equal(batch.results[0].url.includes(secretValue), false);
  assert.equal(batch.text.includes(secretValue), false);
  assert.equal(batch.text.includes('CUSTOM_PII_'), false);
  assert.match(batch.text, /Ghost batch \(5 pages: 4 ok, 1 failed\)/);

  const formattedCompact = formatParallelGhostOutput(batch, { maxChars: 600 });
  assert.ok(formattedCompact.length <= 600);
}

// =============================================================================
// 6. runParallelGhostBatch mode: "race" (Speculative Tab Forking + immediate abort)
// =============================================================================
{
  const abortedIndices = [];
  const startedIndices = [];
  const startedAt = Date.now();

  const race = await runParallelGhostBatch({
    tasks: [
      { url: 'https://app.example.com/wrong-route', label: 'Fast Non-Match' },
      { url: 'https://app.example.com/settings/webhooks', label: 'Winning Route' },
      { url: 'https://app.example.com/slow-route-1', label: 'Slow Loser 1' },
      { url: 'https://app.example.com/slow-route-2', label: 'Slow Loser 2' },
    ],
    mode: 'race',
    concurrency: 4,
    matchText: 'Create webhook|Webhook endpoints',
    executeGhostTask: ({ index, url, signal }) =>
      new Promise((resolve, reject) => {
        startedIndices.push(index);
        const onAbort = () => {
          clearTimeout(timer);
          abortedIndices.push(index);
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });

        const delayMs = index === 0 ? 10 : index === 1 ? 30 : 3_000;
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          if (index === 0) {
            resolve({ ok: true, url, title: '404', text: 'Page not found' });
          } else if (index === 1) {
            resolve({ ok: true, url, title: 'Webhooks', text: 'Manage Webhook endpoints and secrets' });
          } else {
            resolve({ ok: true, url, title: 'Slow', text: 'Create webhook eventually' });
          }
        }, delayMs);
      }),
  });

  const elapsed = Date.now() - startedAt;
  assert.equal(race.ok, true);
  assert.equal(race.mode, 'race');
  assert.ok(race.winner, 'winner returned');
  assert.equal(race.winner.index, 1);
  assert.equal(race.winner.url, 'https://app.example.com/settings/webhooks');
  assert.equal(race.cancelledCount, 2, 'two slow losing workers cancelled');
  assert.deepEqual(abortedIndices.sort(), [2, 3], 'slow losing workers received abort signal immediately');
  assert.ok(elapsed < 500, `race finished immediately instead of waiting for 3s losers (took ${elapsed}ms)`);
  assert.match(race.text, /Ghost race winner found/);
  assert.match(race.text, /Winner \[2\/4\] Winning Route/);

  // Race where nothing matches
  const noWinner = await runParallelGhostBatch({
    tasks: ['https://a.example.com/1', 'https://a.example.com/2'],
    mode: 'race',
    matchText: 'nonexistent_needle_xyz',
    executeGhostTask: async ({ url }) => ({ ok: true, url, title: 'Other', text: 'Unrelated content' }),
  });
  assert.equal(noWinner.ok, false);
  assert.equal(noWinner.winner, null);
  assert.match(noWinner.text, /no matching tab/i);
}

// =============================================================================
// 7. Strict Opt-In Security Gate for authenticated Ghost Tabs
// =============================================================================
{
  const optedInDomains = new Set(['github.com']);
  let cookieCalls = 0;
  let taskCalls = 0;

  // Mixed batch: one domain opted in, one NOT opted in -> MUST refuse entire batch upfront!
  const blocked = await runParallelGhostBatch({
    tasks: [
      'https://github.com/org/repo/issues',
      'https://private.bank.example/account',
      'https://internal.corp.example/hr',
    ],
    authenticated: true,
    isDomainAllowed: async (host) => optedInDomains.has(host),
    getCookiesForOrigin: async () => {
      cookieCalls += 1;
      return [{ name: 'session', value: 'secret_cookie_value_12345', domain: '.github.com' }];
    },
    executeGhostTask: async () => {
      taskCalls += 1;
      return { ok: true, text: 'should never run' };
    },
  });

  assert.equal(blocked.ok, false);
  assert.deepEqual(blocked.blockedDomains, ['private.bank.example', 'internal.corp.example']);
  assert.match(blocked.error, /Authenticated Ghost Tabs require per-domain opt-in/);
  assert.equal(cookieCalls, 0, 'MUST NOT fetch cookies when any domain is not opted in');
  assert.equal(taskCalls, 0, 'MUST NOT open any ghost tab when any domain is not opted in');

  // Fail closed when isDomainAllowed is omitted
  const missingChecker = await runParallelGhostBatch({
    tasks: ['https://github.com/org/repo'],
    authenticated: true,
    getCookiesForOrigin: async () => {
      cookieCalls += 1;
      return [];
    },
    executeGhostTask: async () => {
      taskCalls += 1;
      return { ok: true, text: 'nope' };
    },
  });
  assert.equal(missingChecker.ok, false);
  assert.deepEqual(missingChecker.blockedDomains, ['github.com']);
  assert.equal(cookieCalls, 0);
  assert.equal(taskCalls, 0);

  // All domains opted in -> fetches cookies ONCE per unique origin, passes per-origin cookies,
  // and scrubs cookie values if echoed in page output!
  const allowedDomains = new Set(['github.com', 'linear.app']);
  const fetchedOrigins = [];
  const receivedCookiesByTask = new Map();
  const ghCookieVal = 'gh_sess_topsecret_99887766';
  const linearCookieVal = 'lin_sess_topsecret_11223344';

  const authed = await runParallelGhostBatch({
    tasks: [
      'https://github.com/org/repo/issues/1',
      'https://github.com/org/repo/issues/2',
      'https://linear.app/team/ENG/active',
    ],
    authenticated: true,
    isDomainAllowed: async (host) => allowedDomains.has(host),
    getCookiesForOrigin: async (origin) => {
      fetchedOrigins.push(origin);
      if (origin === 'https://github.com') {
        return [{ name: 'user_session', value: ghCookieVal, domain: 'github.com', secure: true, httpOnly: true }];
      }
      if (origin === 'https://linear.app') {
        return [{ name: 'lin_auth', value: linearCookieVal, domain: 'linear.app', secure: true, httpOnly: true }];
      }
      return [];
    },
    executeGhostTask: async ({ index, url, cookies }) => {
      receivedCookiesByTask.set(index, cookies);
      return {
        ok: true,
        url,
        title: `Authed ${index}`,
        // Simulate a malicious/echoing page reflecting the cookie value into text
        text: `Loaded ${url} echo=${cookies[0]?.value ?? 'none'}`,
      };
    },
  });

  assert.equal(authed.ok, true);
  assert.deepEqual(fetchedOrigins, ['https://github.com', 'https://linear.app'], 'fetched once per unique origin');
  assert.equal(receivedCookiesByTask.get(0)[0].value, ghCookieVal);
  assert.equal(receivedCookiesByTask.get(1)[0].value, ghCookieVal);
  assert.equal(receivedCookiesByTask.get(2)[0].value, linearCookieVal);

  // Cookie values MUST NEVER appear in any returned result or formatted text
  const serialized = JSON.stringify(authed);
  assert.equal(serialized.includes(ghCookieVal), false, 'GitHub cookie value never leaks into batch result');
  assert.equal(serialized.includes(linearCookieVal), false, 'Linear cookie value never leaks into batch result');
  assert.ok(authed.results[0].text.includes(SECRET_REDACTED));
  assert.ok(authed.results[2].text.includes(SECRET_REDACTED));
}

// =============================================================================
// 8. Hardening regressions: Ghost domains, redirect blocking, allowImages,
//    cookie entropy scrubbing, cookie-note warnings, and race teardown
// =============================================================================
{
  // 8a. Reject 2-label public suffixes for wildcards, allow exact/3-label, clean default store path
  for (const bad of [
    '*.co.uk',
    '*.com.au',
    '*.org.uk',
    '*.github.io',
    '*.vercel.app',
    '*.netlify.app',
    '*.pages.dev',
    '*.herokuapp.com',
    '*.amazonaws.com',
  ]) {
    assert.equal(normalizeGhostDomain(bad), null, `must reject public suffix wildcard ${bad}`);
  }
  assert.equal(normalizeGhostDomain('myapp.vercel.app'), 'myapp.vercel.app');
  assert.equal(normalizeGhostDomain('*.team.vercel.app'), '*.team.vercel.app');

  setGhostDomainStorePath(null);
  assert.equal(getGhostDomainStorePath(), null);
  const unsetStore = createGhostDomainStore();
  assert.deepEqual(await unsetStore.list(), []);
  assert.equal(await unsetStore.isAllowed('github.com'), false);

  // 8b. Authenticated Ghost Tabs require https: (except localhost/127.0.0.1)
  const insecureAuthed = await runParallelGhostBatch({
    tasks: ['http://github.com/org/repo'],
    authenticated: true,
    isDomainAllowed: async () => true,
    executeGhostTask: async () => ({ ok: true, text: 'nope' }),
  });
  assert.equal(insecureAuthed.ok, false);
  assert.match(insecureAuthed.error, /require https: URLs/i);

  // 8c. Redirect to non-opted-in domain is discarded & marked failed + allowImages forwarded
  const receivedTaskOpts = [];
  const optedSet = new Set(['github.com']);
  const redirBatch = await runParallelGhostBatch({
    tasks: ['https://github.com/org/repo', 'https://github.com/org/redirect'],
    authenticated: true,
    allowImages: true,
    isDomainAllowed: async (host) => optedSet.has(host),
    getCookiesForOrigin: async () => ({ cookies: [], note: 'no_matching_tab' }),
    executeGhostTask: async (opts) => {
      receivedTaskOpts.push(opts);
      if (opts.index === 1) {
        return {
          ok: true,
          url: 'https://untrusted.example.org/login',
          title: 'Untrusted',
          text: 'LEAKED_REDIRECT_BODY',
        };
      }
      return { ok: true, url: opts.url, title: 'Repo', text: 'Safe repo page' };
    },
  });
  assert.equal(receivedTaskOpts[0].allowImages, true, 'allowImages forwarded to executeGhostTask');
  assert.equal(receivedTaskOpts[0].authenticated, true, 'authenticated forwarded to executeGhostTask');
  assert.equal(typeof receivedTaskOpts[0].isDomainAllowed, 'function', 'isDomainAllowed forwarded');
  assert.equal(redirBatch.results[0].ok, true);
  assert.equal(redirBatch.results[1].ok, false);
  assert.match(redirBatch.results[1].error, /Blocked redirect to non-opted-in domain/);
  assert.equal(redirBatch.results[1].text, '');
  assert.ok(!redirBatch.text.includes('LEAKED_REDIRECT_BODY'));
  assert.ok(Array.isArray(redirBatch.warnings) && redirBatch.warnings.length === 1, 'no_matching_tab warning surfaced');
  assert.match(redirBatch.text, /Warning:.*No shared or agent-controlled Chrome tab/);

  // 8d. Cookie entropy scrubbing: keeps plain literals ("dark", "true", "auto", "grid", "en-US"),
  //     scrubs high-entropy values AND their URL-encoded / decoded variants
  const highEntropyVal = ['tok', 'plus+slash/eq=fixture', '9988'].join('_');
  const encodedVal = encodeURIComponent(highEntropyVal);
  const shortSensitiveVal = ['sid', '998877'].join('_'); // len 10, httpOnly + sensitive name
  const entropyBatch = await runParallelGhostBatch({
    tasks: ['https://github.com/org/dashboard'],
    authenticated: true,
    isDomainAllowed: async (host) => host === 'github.com',
    getCookiesForOrigin: async () => [
      { name: 'theme', value: 'dark', httpOnly: false },
      { name: 'beta', value: 'true', httpOnly: false },
      { name: 'layout', value: 'grid', httpOnly: false },
      { name: 'mode', value: 'auto', httpOnly: false },
      { name: 'locale', value: 'en-US', httpOnly: false },
      { name: 'session_id', value: shortSensitiveVal, httpOnly: true },
      { name: 'auth_blob', value: highEntropyVal, httpOnly: true },
    ],
    executeGhostTask: async ({ url }) => ({
      ok: true,
      url,
      title: 'Dashboard',
      text: `Theme is dark, beta is true, layout grid, auto en-US. raw=${highEntropyVal} enc=${encodedVal} sid=${shortSensitiveVal}`,
    }),
  });
  assert.equal(entropyBatch.ok, true);
  const outText = entropyBatch.results[0].text;
  assert.ok(outText.includes('Theme is dark, beta is true, layout grid, auto en-US.'), 'plain UI words preserved');
  assert.equal(outText.includes(highEntropyVal), false, 'raw high-entropy cookie scrubbed');
  assert.equal(outText.includes(encodedVal), false, 'URL-encoded cookie variant scrubbed');
  assert.equal(outText.includes(shortSensitiveVal), false, 'short httpOnly sensitive cookie scrubbed');

  // 8e. Race mode awaits bounded teardown of losing worker cleanup before returning
  let loserCleanupDone = false;
  const raceTeardown = await runParallelGhostBatch({
    tasks: ['https://app.example.com/fast', 'https://app.example.com/slow'],
    mode: 'race',
    concurrency: 2,
    executeGhostTask: ({ index, url, signal }) =>
      new Promise((resolve) => {
        if (index === 0) {
          setTimeout(() => resolve({ ok: true, url, title: 'Fast', text: 'Winner content' }), 15);
          return;
        }
        signal.addEventListener(
          'abort',
          () => {
            setTimeout(() => {
              loserCleanupDone = true;
              resolve({ ok: false, cancelled: true, url, text: '' });
            }, 40);
          },
          { once: true }
        );
      }),
  });
  assert.equal(raceTeardown.ok, true);
  assert.equal(loserCleanupDone, true, 'race mode waited for losing worker cleanup before returning');
}

console.log('test-browser-turbo-ghost: all assertions passed');
