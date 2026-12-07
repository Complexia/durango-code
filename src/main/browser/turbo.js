// Turbo Mode for fast agent browsing:
// - Blocks trackers/analytics/ads, webfonts, media, and (by default) images via CDP Network.setBlockedURLs
// - Injects zero-animation / zero-transition CSS on every document via Page.addScriptToEvaluateOnNewDocument
// - Settles on first meaningful DOM landmark instead of waiting for full media/subresource load
//
// Pure Node ESM with zero Electron dependency so unit tests run offline.

export const TURBO_STYLE_ELEMENT_ID = '__durango_turbo_css';

export const TURBO_TRACKER_BLOCKED_PATTERNS = Object.freeze([
  '*google-analytics.com*',
  '*googletagmanager.com*',
  '*doubleclick.net*',
  '*googlesyndication.com*',
  '*adservice.google.com*',
  '*segment.io*',
  '*mixpanel.com*',
  '*hotjar.com*',
  '*intercom.io*',
  '*facebook.net*',
  '*fullstory.com*',
  '*amplitude.com*',
  '*clarity.ms*',
]);

export const TURBO_FONT_BLOCKED_PATTERNS = Object.freeze([
  '*.woff*',
  '*.woff2*',
  '*.ttf*',
  '*.otf*',
  '*.eot*',
]);

export const TURBO_MEDIA_BLOCKED_PATTERNS = Object.freeze([
  '*.mp4*',
  '*.webm*',
  '*.mov*',
  '*.mp3*',
  '*.wav*',
  '*.ogg*',
]);

export const TURBO_IMAGE_BLOCKED_PATTERNS = Object.freeze([
  '*.png*',
  '*.jpg*',
  '*.jpeg*',
  '*.gif*',
  '*.webp*',
  '*.avif*',
  '*.ico*',
]);

export const TURBO_NON_IMAGE_BLOCKED_PATTERNS = Object.freeze([
  ...TURBO_TRACKER_BLOCKED_PATTERNS,
  ...TURBO_FONT_BLOCKED_PATTERNS,
  ...TURBO_MEDIA_BLOCKED_PATTERNS,
]);

export const TURBO_BLOCKED_URL_PATTERNS = Object.freeze([
  ...TURBO_NON_IMAGE_BLOCKED_PATTERNS,
  ...TURBO_IMAGE_BLOCKED_PATTERNS,
]);

export const TURBO_ZERO_ANIMATION_CSS = [
  '*, *::before, *::after {',
  '  animation-duration: 0ms !important;',
  '  animation-delay: 0ms !important;',
  '  animation-iteration-count: 1 !important;',
  '  transition-duration: 0ms !important;',
  '  transition-delay: 0ms !important;',
  '  scroll-behavior: auto !important;',
  '}',
  'html, body {',
  '  scroll-behavior: auto !important;',
  '}',
].join('\n');

const buildInjectCssScript = () => {
  const idJson = JSON.stringify(TURBO_STYLE_ELEMENT_ID);
  const cssJson = JSON.stringify(TURBO_ZERO_ANIMATION_CSS);
  return `(() => {
  try {
    const id = ${idJson};
    const css = ${cssJson};
    const install = () => {
      try {
        const root = document.head || document.documentElement;
        if (!root) return false;
        let el = document.getElementById(id);
        if (!el) {
          el = document.createElement('style');
          el.id = id;
          el.textContent = css;
          root.appendChild(el);
        } else if (el.textContent !== css) {
          el.textContent = css;
        }
        return true;
      } catch {
        return false;
      }
    };
    if (!install() && typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('DOMContentLoaded', install, { once: true });
    }
    return true;
  } catch {
    return false;
  }
})();`;
};

const buildRemoveCssScript = () => {
  const idJson = JSON.stringify(TURBO_STYLE_ELEMENT_ID);
  return `(() => {
  try {
    const el = document.getElementById(${idJson});
    if (el && el.parentNode) el.parentNode.removeChild(el);
    return true;
  } catch {
    return false;
  }
})();`;
};

const TURBO_LANDMARK_PROBE_EXPRESSION = `(() => {
  try {
    const readyState = typeof document !== 'undefined' && document.readyState ? String(document.readyState) : 'loading';
    const url = typeof location === 'object' && location ? String(location.href || '') : '';
    if (readyState === 'loading') {
      return { ready: false, reason: 'loading', readyState, url };
    }
    const hasLandmark = Boolean(
      document.querySelector('main, [role="main"], article, form, [role="grid"], table')
    );
    const interactiveCount = document.querySelectorAll(
      'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="textbox"]'
    ).length;
    const bodyTextLen = document.body
      ? String(document.body.innerText || document.body.textContent || '').trim().length
      : 0;
    const reason = hasLandmark
      ? 'landmark'
      : interactiveCount >= 3
        ? 'interactive'
        : bodyTextLen >= 40
          ? 'text'
          : readyState === 'complete'
            ? 'complete'
            : 'loading';
    return {
      ready: reason !== 'loading',
      reason,
      readyState,
      url,
      hasLandmark,
      interactiveCount,
      bodyTextLen,
    };
  } catch {
    return { ready: false, reason: 'error', readyState: 'loading', url: '' };
  }
})()`;

const sleepWithSignal = (ms, signal) => {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
};

const extractTargetHostname = (rawUrl) => {
  const s = String(rawUrl ?? '').trim();
  if (!s) return '';
  try {
    return new URL(s).hostname.toLowerCase();
  } catch {
    return '';
  }
};

const patternMatchesHostname = (pattern, hostname) => {
  if (!hostname) return false;
  const stripped = String(pattern || '').replace(/^\*+|\*+$/g, '').toLowerCase();
  if (!stripped || stripped.startsWith('.')) return false;
  return hostname === stripped || hostname.endsWith(`.${stripped}`);
};

/**
 * Enables Turbo Mode on a browser tab via CDP.
 * Blocks trackers/analytics/ads, webfonts, media, and optionally images,
 * and injects zero-animation CSS on current and future documents.
 */
export const enableTurboMode = async (tab, { allowImages = false, targetUrl = '' } = {}) => {
  const allowImg = Boolean(allowImages);
  if (!tab || !tab.cdp || typeof tab.cdp.send !== 'function') {
    return { ok: false, active: false, allowImages: allowImg, error: 'Tab CDP interface is unavailable.' };
  }

  const basePatterns = allowImg ? TURBO_NON_IMAGE_BLOCKED_PATTERNS : TURBO_BLOCKED_URL_PATTERNS;
  const effectiveTargetUrl =
    targetUrl || (typeof tab.getUrl === 'function' ? tab.getUrl() : typeof tab.url === 'string' ? tab.url : '');
  const targetHost = extractTargetHostname(effectiveTargetUrl);
  const urls = targetHost
    ? basePatterns.filter((pat) => !patternMatchesHostname(pat, targetHost))
    : [...basePatterns];

  // If already enabled with the exact same image setting, target host exclusion,
  // and document script installed, avoid redundant CDP work.
  if (
    tab.turboActive === true &&
    Boolean(tab.turboAllowImages) === allowImg &&
    String(tab.turboTargetHost || '') === targetHost &&
    tab.turboScriptId
  ) {
    return {
      ok: true,
      active: true,
      allowImages: allowImg,
      alreadyActive: true,
      blockedPatternCount: urls.length,
      scriptId: tab.turboScriptId,
    };
  }

  try {
    if (typeof tab.cdp.attach === 'function') {
      await tab.cdp.attach();
    }
  } catch (error) {
    return {
      ok: false,
      active: Boolean(tab.turboActive),
      allowImages: allowImg,
      error: error?.message ?? String(error),
    };
  }

  let networkOk = true;
  let lastError = null;

  try {
    await tab.cdp.send('Network.enable', {}, 2_000);
  } catch {
    // Non-fatal: Network domain may already be enabled or transiently unavailable.
  }

  try {
    await tab.cdp.send('Network.setBlockedURLs', { urls }, 2_000);
  } catch (error) {
    networkOk = false;
    lastError = error?.message ?? String(error);
  }

  const injectScript = buildInjectCssScript();
  if (!tab.turboScriptId) {
    try {
      const added = await tab.cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: injectScript },
        2_000
      );
      if (added && typeof added.identifier === 'string' && added.identifier) {
        tab.turboScriptId = added.identifier;
      }
    } catch (error) {
      lastError ??= error?.message ?? String(error);
    }
  }

  // Inject immediately into the current document if loaded.
  try {
    await tab.cdp.send(
      'Runtime.evaluate',
      { expression: injectScript, returnByValue: true },
      1_500
    );
  } catch {
    // Document may not be ready yet; Page.addScriptToEvaluateOnNewDocument handles it.
  }

  if (!networkOk && !tab.turboScriptId) {
    return {
      ok: false,
      active: Boolean(tab.turboActive),
      allowImages: allowImg,
      error: lastError || 'Failed to enable Turbo Mode.',
    };
  }

  tab.turboActive = true;
  tab.turboAllowImages = allowImg;
  tab.turboTargetHost = targetHost;

  return {
    ok: true,
    active: true,
    allowImages: allowImg,
    blockedPatternCount: urls.length,
    scriptId: tab.turboScriptId ?? null,
    ...(lastError ? { warning: lastError } : {}),
  };
};

/**
 * Disables Turbo Mode on a browser tab, restoring normal resource loading
 * and removing the zero-animation CSS script/style element.
 */
export const disableTurboMode = async (tab) => {
  if (!tab) return { ok: false, active: false };

  const scriptId = tab.turboScriptId ?? null;
  let lastError = null;
  let scriptRemoved = !scriptId;
  const cdpAttached =
    Boolean(tab.cdp && typeof tab.cdp.send === 'function') &&
    (typeof tab.cdp.isAttached !== 'function' || tab.cdp.isAttached() !== false);

  if (cdpAttached) {
    try {
      await tab.cdp.send('Network.setBlockedURLs', { urls: [] }, 2_000);
    } catch (error) {
      lastError ??= error?.message ?? String(error);
    }

    if (scriptId) {
      try {
        await tab.cdp.send(
          'Page.removeScriptToEvaluateOnNewDocument',
          { identifier: scriptId },
          2_000
        );
        scriptRemoved = true;
      } catch (error) {
        const msg = error?.message ?? String(error);
        lastError ??= msg;
        if (/detached|closed|not attached|target closed|session closed|no target/i.test(String(msg))) {
          scriptRemoved = true;
        }
      }
    }

    try {
      await tab.cdp.send(
        'Runtime.evaluate',
        { expression: buildRemoveCssScript(), returnByValue: true },
        1_500
      );
    } catch {
      // Ignore if page is navigating or destroyed.
    }
  } else {
    // CDP is detached/unavailable, so any previous document script registration is gone.
    scriptRemoved = true;
  }

  tab.turboActive = false;
  tab.turboAllowImages = false;
  tab.turboTargetHost = '';
  if (scriptRemoved) {
    tab.turboScriptId = null;
  }

  return {
    ok: !lastError,
    active: false,
    ...(lastError ? { error: lastError } : {}),
  };
};

/**
 * Polls via lightweight Runtime.evaluate until the document leaves `loading`
 * and exhibits a meaningful landmark, interactive controls, readable body text,
 * or reaches `document.readyState === 'complete'`.
 */
export const waitForTurboLandmark = async (
  tab,
  {
    timeoutMs = 4_000,
    pollMs = 25,
    signal,
    ignoreBlank = false,
    expectedNavEpoch = null,
    previousUrl = '',
  } = {}
) => {
  const start = Date.now();
  const clampedTimeout = Math.max(50, Math.round(Number(timeoutMs) || 4_000));
  const clampedPoll = Math.max(5, Math.round(Number(pollMs) || 25));
  const deadline = start + clampedTimeout;
  const hasExpectedEpoch = typeof expectedNavEpoch === 'number' && Number.isFinite(expectedNavEpoch);
  const prevUrl = typeof previousUrl === 'string' ? previousUrl.trim() : '';
  let lastUrl = '';
  let sawTransition = false;

  const readFallbackUrl = () => {
    try {
      const wc = tab?.view?.webContents;
      if (wc && !wc.isDestroyed?.()) {
        const u = wc.getURL?.();
        if (typeof u === 'string' && u) return u;
      }
    } catch {}
    return typeof tab?.url === 'string' ? tab.url : lastUrl;
  };

  if (!tab || !tab.cdp || typeof tab.cdp.send !== 'function') {
    return {
      settled: false,
      reason: 'unavailable',
      elapsedMs: Date.now() - start,
      url: readFallbackUrl(),
    };
  }

  while (true) {
    if (signal?.aborted) {
      return {
        settled: false,
        reason: 'aborted',
        elapsedMs: Date.now() - start,
        url: lastUrl || readFallbackUrl(),
      };
    }

    if (tab.view?.webContents?.isDestroyed?.()) {
      return {
        settled: false,
        reason: 'destroyed',
        elapsedMs: Date.now() - start,
        url: lastUrl,
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        settled: false,
        reason: 'timeout',
        elapsedMs: Date.now() - start,
        url: lastUrl || readFallbackUrl(),
      };
    }

    try {
      const evalTimeout = Math.max(100, Math.min(1_000, remaining));
      const res = await tab.cdp.send(
        'Runtime.evaluate',
        { expression: TURBO_LANDMARK_PROBE_EXPRESSION, returnByValue: true },
        evalTimeout
      );
      const val = res?.result?.value;
      if (val && typeof val === 'object') {
        if (typeof val.url === 'string' && val.url) lastUrl = val.url;
        const epochReady =
          !hasExpectedEpoch ||
          typeof tab.navEpoch !== 'number' ||
          tab.navEpoch >= expectedNavEpoch;
        if (val.readyState === 'loading' || (prevUrl && val.url && val.url !== prevUrl)) {
          sawTransition = true;
        }
        const stalePreviousPage =
          Boolean(prevUrl) &&
          val.url === prevUrl &&
          !sawTransition &&
          !(hasExpectedEpoch && typeof tab.navEpoch === 'number' && tab.navEpoch >= expectedNavEpoch);
        const isBlankSkipped = ignoreBlank && (val.url === 'about:blank' || val.url === '');
        if (val.ready === true && epochReady && !stalePreviousPage && !isBlankSkipped) {
          return {
            settled: true,
            reason: String(val.reason || 'landmark'),
            elapsedMs: Date.now() - start,
            url: lastUrl || readFallbackUrl(),
          };
        }
      }
    } catch {
      // Transient error during navigation / context swap; keep polling until deadline.
    }

    const left = deadline - Date.now();
    if (left <= 0) {
      return {
        settled: false,
        reason: 'timeout',
        elapsedMs: Date.now() - start,
        url: lastUrl || readFallbackUrl(),
      };
    }

    await sleepWithSignal(Math.min(clampedPoll, left), signal);
  }
};
