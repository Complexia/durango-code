// Parallel Ghost Workers & Speculative Tab Forking:
// - Validates HTTP(S) URLs and enforces batch/concurrency/timeout bounds
// - Enforces strict per-domain opt-in BEFORE any cookie cloning or tab creation
// - Supports mode: "all" (bounded parallel fan-out preserving order) and
//   mode: "race" (speculative tab forking that aborts losing workers immediately)
// - Scrubs secrets and cookie values from all output before truncation
//
// Pure Node ESM with zero Electron dependency so unit tests run offline.
import { redactSecrets } from '../secret-requests.js';
import { matchesQueryClauses, parseQueryClauses } from './snapshot.js';

export const GHOST_MAX_URLS = 10;
export const GHOST_DEFAULT_CONCURRENCY = 5;
export const GHOST_MAX_CONCURRENCY = 10;
export const GHOST_DEFAULT_TIMEOUT_MS = 12_000;
export const GHOST_MAX_TIMEOUT_MS = 30_000;

const GHOST_MIN_MAX_CHARS = 200;
const GHOST_MAX_MAX_CHARS = 40_000;
const GHOST_MIN_MAX_LINES = 5;
const GHOST_MAX_MAX_LINES = 1_000;
const GHOST_DEFAULT_OUTPUT_MAX_CHARS = 24_000;

const NO_MATCH_SENTINEL_RE =
  /^- \((?:no (?:elements|text|lines) matched query|the page has no (?:accessible|readable) content).*\)$/i;

const clampInt = (value, min, max) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.min(max, Math.max(min, Math.round(num)));
};

/**
 * Validates and normalizes an array of URL strings or task descriptors
 * for parallel ghost tab execution.
 * Requires 1..10 strict `http:` or `https:` URLs.
 */
export const validateGhostUrls = (rawUrls) => {
  if (!Array.isArray(rawUrls) || rawUrls.length === 0) {
    throw new Error(`Ghost batch requires a non-empty array of 1 to ${GHOST_MAX_URLS} HTTP(S) URLs.`);
  }
  if (rawUrls.length > GHOST_MAX_URLS) {
    throw new Error(`At most ${GHOST_MAX_URLS} URLs are allowed per ghost batch (received ${rawUrls.length}).`);
  }

  return rawUrls.map((entry, index) => {
    const isString = typeof entry === 'string';
    const isObj = !isString && entry !== null && typeof entry === 'object' && !Array.isArray(entry);
    if (!isString && !isObj) {
      throw new Error(`Ghost task at index ${index} must be a URL string or { url, ... } object.`);
    }

    const rawUrl = String(isString ? entry : entry.url ?? '').trim();
    if (!rawUrl) {
      throw new Error(`Ghost task at index ${index} has an empty URL.`);
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Ghost task at index ${index} has an invalid URL: ${JSON.stringify(rawUrl)}.`);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(
        `Ghost tabs only allow http: and https: URLs (rejected ${parsed.protocol} at index ${index}).`
      );
    }

    if (!parsed.hostname) {
      throw new Error(`Ghost task at index ${index} is missing a hostname.`);
    }

    const rawMode = isObj && typeof entry.mode === 'string' ? entry.mode.trim().toLowerCase() : '';
    const mode = rawMode === 'outline' || rawMode === 'text' ? rawMode : null;
    const maxChars = isObj
      ? clampInt(entry.max_chars ?? entry.maxChars, GHOST_MIN_MAX_CHARS, GHOST_MAX_MAX_CHARS)
      : null;
    const maxLines = isObj
      ? clampInt(entry.max_lines ?? entry.maxLines, GHOST_MIN_MAX_LINES, GHOST_MAX_MAX_LINES)
      : null;

    return {
      index,
      url: parsed.href,
      origin: parsed.origin,
      hostname: parsed.hostname.toLowerCase(),
      label: isObj && typeof entry.label === 'string' ? entry.label.trim() : '',
      query: isObj && typeof entry.query === 'string' ? entry.query.trim() : '',
      mode,
      maxChars,
      maxLines,
    };
  });
};

const stripNonContentLines = (text) =>
  String(text ?? '')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (NO_MATCH_SENTINEL_RE.test(trimmed)) return false;
      return true;
    })
    .join('\n')
    .trim();

/**
 * Checks whether a completed ghost tab result satisfies the race win condition.
 * - `matchText`: case-insensitive substring or `|` OR clauses via `parseQueryClauses`/`matchesQueryClauses`
 * - `matchUrl`: case-insensitive substring match against final URL
 * - `matchQuery`: non-empty text match against query clauses
 * - If none specified, any successful non-empty result wins.
 */
export const matchesRaceCondition = (result, { matchText = '', matchUrl = '', matchQuery = '' } = {}) => {
  if (!result || result.ok === false || result.cancelled) return false;

  const text = String(result.text ?? '');
  const contentText = stripNonContentLines(text);
  const url = String(result.url ?? '');
  const title = String(result.title ?? '');

  const trimmedMatchText = String(matchText ?? '').trim();
  const trimmedMatchUrl = String(matchUrl ?? '').trim();
  const trimmedMatchQuery = String(matchQuery ?? '').trim();

  if (!trimmedMatchText && !trimmedMatchUrl && !trimmedMatchQuery) {
    return contentText.length > 0;
  }

  if (trimmedMatchUrl) {
    if (!url.toLowerCase().includes(trimmedMatchUrl.toLowerCase())) {
      return false;
    }
  }

  const haystack = `${title}\n${contentText}`;

  if (trimmedMatchText) {
    const clauses = parseQueryClauses(trimmedMatchText);
    if (clauses.length > 0 && !matchesQueryClauses(haystack, clauses)) {
      return false;
    }
  }

  if (trimmedMatchQuery) {
    if (contentText.length === 0) return false;
    const clauses = parseQueryClauses(trimmedMatchQuery);
    if (clauses.length > 0 && !matchesQueryClauses(haystack, clauses)) {
      return false;
    }
  }

  return true;
};

const makeScrubber = (redactString, cookieSecretValues = []) => {
  const secretValues = cookieSecretValues.filter((v) => typeof v === 'string' && v.length >= 4);
  return (input) => {
    let text = String(input ?? '');
    if (!text) return '';
    if (secretValues.length > 0) {
      text = redactSecrets(text, { alsoValues: secretValues });
    } else {
      text = redactSecrets(text);
    }
    if (typeof redactString === 'function') {
      text = String(redactString(text) ?? '');
    }
    return text;
  };
};

const truncateText = (text, maxChars) => {
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.round(Number(maxChars)) : null;
  if (!limit || text.length <= limit) return text;
  if (limit <= 1) return text.slice(0, limit);
  return `${text.slice(0, limit - 1)}…`;
};

const raceWithAbort = (promise, signal) => {
  if (!signal) return promise;
  if (signal.aborted) {
    // Prevent unhandled rejection if the underlying promise settles later.
    promise.catch(() => {});
    return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
};

/**
 * Formats a parallel ghost batch or race summary into a compact multi-page text block.
 */
export const formatParallelGhostOutput = (summary, { maxChars = GHOST_DEFAULT_OUTPUT_MAX_CHARS } = {}) => {
  const budget = Math.max(400, Math.round(Number(maxChars) || GHOST_DEFAULT_OUTPUT_MAX_CHARS));
  if (!summary || typeof summary !== 'object') return '';
  if (summary.ok === false && summary.error && !Array.isArray(summary.results)) {
    return truncateText(String(summary.error), budget);
  }

  const results = Array.isArray(summary.results) ? summary.results : [];
  const mode = summary.mode === 'race' ? 'race' : 'all';
  const durationMs = Math.max(0, Math.round(Number(summary.durationMs) || 0));
  const succeededCount = Number(summary.succeededCount ?? results.filter((r) => r?.ok && !r?.cancelled).length);
  const failedCount = Number(summary.failedCount ?? results.filter((r) => r && !r.ok && !r.cancelled).length);
  const cancelledCount = Number(summary.cancelledCount ?? results.filter((r) => r?.cancelled).length);

  const sections = [];

  if (mode === 'race') {
    const winner = summary.winner || null;
    if (winner) {
      sections.push(
        `Ghost race winner found in ${durationMs}ms (${results.length} tabs, ${cancelledCount} cancelled)`
      );
      const labelPart = winner.label ? ` ${winner.label}` : '';
      const titlePart = winner.title ? ` · ${JSON.stringify(winner.title)}` : '';
      const winnerHeader = `Winner [${winner.index + 1}/${results.length}]${labelPart} · ${winner.url}${titlePart} (${Math.round(winner.durationMs || 0)}ms)`;
      const others = results
        .filter((r) => r && r.index !== winner.index)
        .map((r) => {
          const rLabel = r.label ? ` ${r.label}` : '';
          const status = r.cancelled
            ? 'cancelled'
            : r.ok
              ? 'loaded (no match)'
              : `failed: ${r.error || 'error'}`;
          return `- [${r.index + 1}]${rLabel} ${r.url} — ${status}`;
        });
      const othersBlock = others.length > 0 ? `Other tabs:\n${others.join('\n')}` : '';
      const overhead = sections[0].length + winnerHeader.length + othersBlock.length + 12;
      const bodyBudget = Math.max(200, budget - overhead);
      const winnerBody = truncateText(String(winner.text || '').trim(), bodyBudget);
      sections.push(`${winnerHeader}\n${winnerBody}`);
      if (othersBlock) sections.push(othersBlock);
    } else {
      sections.push(
        `Ghost race found no matching tab in ${durationMs}ms (${results.length} tabs: ${succeededCount} ok, ${failedCount} failed, ${cancelledCount} cancelled)`
      );
      for (const r of results) {
        if (!r) continue;
        const rLabel = r.label ? ` ${r.label}` : '';
        const status = r.cancelled ? 'cancelled' : r.ok ? 'no match' : `failed: ${r.error || 'error'}`;
        sections.push(`- [${r.index + 1}/${results.length}]${rLabel} ${r.url} — ${status}`);
      }
    }
    return truncateText(sections.join('\n\n'), budget);
  }

  // mode === 'all'
  const header = `Ghost batch (${results.length} pages: ${succeededCount} ok, ${failedCount} failed${
    cancelledCount > 0 ? `, ${cancelledCount} cancelled` : ''
  }) in ${durationMs}ms`;
  sections.push(header);

  const okCount = Math.max(1, succeededCount);
  const perOkBudget = Math.max(200, Math.floor((budget - header.length - results.length * 140) / okCount));

  for (const r of results) {
    if (!r) continue;
    const labelPart = r.label ? ` ${r.label}` : '';
    const titlePart = r.title ? ` · ${JSON.stringify(r.title)}` : '';
    const status = r.cancelled ? 'cancelled' : r.ok ? 'ok' : 'failed';
    const itemHeader = `[${r.index + 1}/${results.length}]${labelPart} · ${r.url}${titlePart} (${status}, ${Math.round(r.durationMs || 0)}ms)`;
    if (r.ok && !r.cancelled) {
      const body = truncateText(String(r.text || '').trim(), perOkBudget);
      sections.push(body ? `${itemHeader}\n${body}` : itemHeader);
    } else {
      const reason = r.error || (r.cancelled ? 'Cancelled.' : 'Failed to load.');
      sections.push(`${itemHeader}\nError: ${reason}`);
    }
  }

  return truncateText(sections.join('\n\n'), budget);
};

/**
 * Runs a batch of ephemeral Ghost Tabs in parallel (`mode: 'all'`) or as a
 * Speculative Tab Fork race (`mode: 'race'`).
 */
export const runParallelGhostBatch = async ({
  tasks,
  urls,
  mode = 'all',
  authenticated = false,
  turbo = true,
  concurrency = GHOST_DEFAULT_CONCURRENCY,
  timeoutMs = GHOST_DEFAULT_TIMEOUT_MS,
  matchText = '',
  matchUrl = '',
  matchQuery = '',
  defaultMode = 'text',
  defaultQuery = '',
  defaultMaxChars = 4_000,
  defaultMaxLines = 80,
  interactiveOnly = false,
  maxOutputChars = GHOST_DEFAULT_OUTPUT_MAX_CHARS,
  isDomainAllowed,
  getCookiesForOrigin,
  executeGhostTask,
  redactString,
  signal,
} = {}) => {
  const startedAt = Date.now();
  const batchMode = mode === 'race' ? 'race' : 'all';

  let normalizedTasks;
  try {
    normalizedTasks = validateGhostUrls(tasks ?? urls);
  } catch (error) {
    const message = error?.message ?? String(error);
    return { ok: false, mode: batchMode, error: message, text: message };
  }

  if (typeof executeGhostTask !== 'function') {
    const message = 'Ghost batch execution callback (executeGhostTask) is unavailable.';
    return { ok: false, mode: batchMode, error: message, text: message };
  }

  // Strict Opt-In Security Invariant:
  // When authenticated === true, EVERY unique target hostname must be explicitly
  // opted in BEFORE cloning any cookies or launching any ghost tabs.
  const cookiesByOrigin = new Map();
  const cookieSecretValues = [];

  if (authenticated === true) {
    const uniqueHostnames = [];
    const seenHosts = new Set();
    for (const task of normalizedTasks) {
      if (!seenHosts.has(task.hostname)) {
        seenHosts.add(task.hostname);
        uniqueHostnames.push(task.hostname);
      }
    }

    const blockedDomains = [];
    for (const hostname of uniqueHostnames) {
      let allowed = false;
      if (typeof isDomainAllowed === 'function') {
        try {
          allowed = Boolean(await isDomainAllowed(hostname));
        } catch {
          allowed = false;
        }
      }
      if (!allowed) blockedDomains.push(hostname);
    }

    if (blockedDomains.length > 0) {
      const error = `Authenticated Ghost Tabs require per-domain opt-in. Not opted in: ${blockedDomains.join(', ')}.`;
      return {
        ok: false,
        mode: batchMode,
        authenticated: true,
        blockedDomains,
        error,
        text: error,
      };
    }

    // All domains are opted in: fetch domain-scoped cookies per unique origin once.
    // Cookies stay strictly in memory and are never logged or returned to callers.
    const uniqueOrigins = [];
    const seenOrigins = new Set();
    for (const task of normalizedTasks) {
      if (!seenOrigins.has(task.origin)) {
        seenOrigins.add(task.origin);
        uniqueOrigins.push(task.origin);
      }
    }

    if (typeof getCookiesForOrigin === 'function') {
      for (const origin of uniqueOrigins) {
        let originCookies = [];
        try {
          const fetched = await getCookiesForOrigin(origin);
          if (Array.isArray(fetched)) originCookies = fetched;
        } catch {
          originCookies = [];
        }
        cookiesByOrigin.set(origin, originCookies);
        for (const cookie of originCookies) {
          if (cookie && typeof cookie.value === 'string' && cookie.value.length >= 4) {
            cookieSecretValues.push(cookie.value);
          }
        }
      }
    }
  }

  const scrub = makeScrubber(redactString, cookieSecretValues);
  const effectiveConcurrency = Math.min(
    GHOST_MAX_CONCURRENCY,
    Math.max(1, Math.round(Number(concurrency) || GHOST_DEFAULT_CONCURRENCY))
  );
  const effectiveTimeoutMs = Math.min(
    GHOST_MAX_TIMEOUT_MS,
    Math.max(500, Math.round(Number(timeoutMs) || GHOST_DEFAULT_TIMEOUT_MS))
  );

  const batchController = new AbortController();
  const onExternalAbort = () => batchController.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) batchController.abort(signal.reason);
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const results = new Array(normalizedTasks.length).fill(null);
  let winner = null;
  let nextIndex = 0;

  const workerCount = Math.min(effectiveConcurrency, normalizedTasks.length);

  const runWorker = async () => {
    while (nextIndex < normalizedTasks.length) {
      if (batchController.signal.aborted) break;
      const currentIdx = nextIndex;
      nextIndex += 1;
      const task = normalizedTasks[currentIdx];

      const taskStartedAt = Date.now();
      const taskController = new AbortController();
      const onBatchAbort = () => taskController.abort(batchController.signal.reason);
      if (batchController.signal.aborted) {
        taskController.abort(batchController.signal.reason);
      } else {
        batchController.signal.addEventListener('abort', onBatchAbort, { once: true });
      }
      const timeoutTimer = setTimeout(() => {
        taskController.abort(new Error(`Ghost tab timed out after ${effectiveTimeoutMs}ms.`));
      }, effectiveTimeoutMs);
      timeoutTimer.unref?.();

      const taskMode = task.mode || defaultMode || 'text';
      const taskQuery = task.query || defaultQuery || '';
      const taskMaxChars = task.maxChars || defaultMaxChars;
      const taskMaxLines = task.maxLines || defaultMaxLines;
      const cookies = authenticated ? cookiesByOrigin.get(task.origin) || [] : [];

      try {
        const raw = await raceWithAbort(
          Promise.resolve().then(() =>
            executeGhostTask({
              index: task.index,
              url: task.url,
              origin: task.origin,
              hostname: task.hostname,
              label: task.label,
              cookies,
              turbo: Boolean(turbo),
              mode: taskMode,
              query: taskQuery,
              maxChars: taskMaxChars,
              maxLines: taskMaxLines,
              interactiveOnly: Boolean(interactiveOnly),
              timeoutMs: effectiveTimeoutMs,
              signal: taskController.signal,
            })
          ),
          taskController.signal
        );

        const taskDurationMs = Date.now() - taskStartedAt;
        // Scrub all returned strings BEFORE truncation.
        const scrubbedUrl = scrub(raw?.url || task.url);
        const scrubbedTitle = scrub(raw?.title || '');
        const scrubbedText = scrub(raw?.text || '');
        const scrubbedError = raw?.error ? scrub(raw.error) : null;
        const truncatedText = truncateText(scrubbedText, taskMaxChars);
        const ok = raw?.ok !== false && !scrubbedError && !raw?.cancelled;

        const entry = {
          index: task.index,
          url: scrubbedUrl || scrub(task.url),
          requestedUrl: scrub(task.url),
          label: scrub(task.label),
          title: scrubbedTitle,
          ok,
          cancelled: Boolean(raw?.cancelled),
          text: truncatedText,
          error: scrubbedError,
          durationMs: taskDurationMs,
        };

        results[task.index] = entry;

        if (batchMode === 'race' && !winner && !batchController.signal.aborted) {
          if (matchesRaceCondition(entry, { matchText, matchUrl, matchQuery })) {
            winner = entry;
            batchController.abort(new Error('race_winner_found'));
          }
        }
      } catch (error) {
        const taskDurationMs = Date.now() - taskStartedAt;
        const wasBatchAborted = batchController.signal.aborted;
        const isAbortErr = error?.name === 'AbortError' || taskController.signal.aborted;
        const cancelled = Boolean(wasBatchAborted || (signal?.aborted && isAbortErr));
        const rawMsg =
          cancelled
            ? winner
              ? 'Cancelled after race winner found.'
              : 'Cancelled.'
            : error?.message ?? String(error);

        results[task.index] = {
          index: task.index,
          url: scrub(task.url),
          requestedUrl: scrub(task.url),
          label: scrub(task.label),
          title: '',
          ok: false,
          cancelled,
          text: '',
          error: scrub(rawMsg),
          durationMs: taskDurationMs,
        };
      } finally {
        clearTimeout(timeoutTimer);
        batchController.signal.removeEventListener('abort', onBatchAbort);
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
  }

  // Fill any tasks that never started due to early race winner or abort.
  for (let i = 0; i < normalizedTasks.length; i += 1) {
    if (!results[i]) {
      const task = normalizedTasks[i];
      results[i] = {
        index: task.index,
        url: scrub(task.url),
        requestedUrl: scrub(task.url),
        label: scrub(task.label),
        title: '',
        ok: false,
        cancelled: true,
        text: '',
        error: winner ? 'Cancelled after race winner found.' : 'Cancelled.',
        durationMs: 0,
      };
    }
  }

  const succeededCount = results.filter((r) => r.ok && !r.cancelled).length;
  const cancelledCount = results.filter((r) => r.cancelled).length;
  const failedCount = results.filter((r) => !r.ok && !r.cancelled).length;
  const durationMs = Date.now() - startedAt;

  if (batchMode === 'race') {
    const summary = {
      ok: Boolean(winner),
      mode: 'race',
      authenticated: Boolean(authenticated),
      turbo: Boolean(turbo),
      winner,
      results,
      succeededCount,
      failedCount,
      cancelledCount,
      durationMs,
      ...(winner ? {} : { error: 'No ghost tab matched the race condition.' }),
    };
    const text = scrub(formatParallelGhostOutput(summary, { maxChars: maxOutputChars }));
    return { ...summary, text };
  }

  const summary = {
    ok: succeededCount > 0,
    mode: 'all',
    authenticated: Boolean(authenticated),
    turbo: Boolean(turbo),
    results,
    succeededCount,
    failedCount,
    cancelledCount,
    durationMs,
  };
  const text = scrub(formatParallelGhostOutput(summary, { maxChars: maxOutputChars }));
  return { ...summary, text };
};
