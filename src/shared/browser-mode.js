// Shared browser-mode resolver used by both the main process (browser-tools.js,
// codex-config.js) and the renderer settings UI (BrowserSettings.tsx,
// SettingsPage.tsx) so displayed selections always match runtime behavior.

export const CLAUDE_BROWSER_MODES = ['builtin', 'chrome', 'durango-chrome', 'off'];
export const CODEX_BROWSER_USE_MODES = ['disabled', 'builtin', 'durango-chrome', 'extension', 'auto', 'dual', 'mcp'];

/**
 * Effective Claude browser setting (migrating the old `chrome: true` toggle).
 * When `options.browser` is unset and the Durango Chrome Extension is connected,
 * resolves to `'durango-chrome'` so both UI and runtime agree.
 */
export const claudeBrowserSetting = (providerOptions, { chromeConnected = false } = {}) => {
  const options = providerOptions && typeof providerOptions === 'object' ? providerOptions : {};
  if (CLAUDE_BROWSER_MODES.includes(options.browser)) return options.browser;
  if (options.chrome === true) return 'chrome';
  return chromeConnected ? 'durango-chrome' : 'builtin';
};

/**
 * Effective Codex browser setting.
 * Explicit `'builtin'` stays `'builtin'` even when the Durango Chrome Extension
 * is connected; an unset setting promotes to `'durango-chrome'` when connected.
 */
export const codexBrowserUseMode = (providerOptions, { chromeConnected = false } = {}) => {
  const options = providerOptions && typeof providerOptions === 'object' ? providerOptions : {};
  if (CODEX_BROWSER_USE_MODES.includes(options.browserUseMode)) return options.browserUseMode;
  // Only migrate users who explicitly enabled the old signed-in Chrome
  // auto-connect option. browserControl by itself meant a separate profile
  // and must not be reinterpreted as access to the user's normal Chrome; it,
  // like no choice at all, gets Durango Code's built-in browser.
  if (options.browserControl === true && options.browserAutoConnect === true) return 'mcp';
  if (options.browserControl !== true && chromeConnected) return 'durango-chrome';
  return 'builtin';
};

/**
 * Effective browser setting for any non-Claude, non-Codex provider.
 */
export const universalProviderBrowserSetting = (providerOptions, { chromeConnected = false } = {}) => {
  const options = providerOptions && typeof providerOptions === 'object' ? providerOptions : {};
  if (options.browser === 'off') return 'off';
  if (options.browser === 'durango-chrome' || options.browser === 'chrome') return 'durango-chrome';
  if (options.browser === 'builtin') return 'builtin';
  return chromeConnected ? 'durango-chrome' : 'builtin';
};

/**
 * Which browsers a run gets. The built-in browser comes with every mode but
 * 'off'; 'durango-chrome' (Durango Chrome Extension, available to every
 * provider), 'chrome' (Claude in Chrome) and 'external' (Codex's Chrome
 * extension or chrome-devtools MCP) add signed-in Chrome. Codex 'dual'
 * keeps both Chrome extensions available for the same run.
 * @returns {'builtin' | 'durango-chrome' | 'chrome' | 'external' | 'dual' | 'off'}
 */
export const browserModeFor = (providerId, providerOptions, accessMode, { chromeConnected = false } = {}) => {
  const options = providerOptions && typeof providerOptions === 'object' ? providerOptions : {};
  if (providerId === 'claude') {
    const setting = claudeBrowserSetting(options, { chromeConnected });
    if (setting === 'chrome') return accessMode === 'read-only' ? 'builtin' : 'chrome';
    if (setting === 'durango-chrome') return accessMode === 'read-only' ? 'builtin' : 'durango-chrome';
    return setting;
  }
  if (providerId === 'codex') {
    const mode = codexBrowserUseMode(options, { chromeConnected });
    if (mode === 'disabled') return 'off';
    if (mode === 'dual') return accessMode === 'read-only' ? 'builtin' : 'dual';
    // Auto chooses a single extension at launch.
    if (mode === 'auto') return accessMode !== 'read-only' && chromeConnected ? 'durango-chrome' : 'builtin';
    if (mode === 'durango-chrome') return accessMode === 'read-only' ? 'builtin' : 'durango-chrome';
    if (mode === 'builtin') return 'builtin';
    return accessMode === 'read-only' ? 'builtin' : 'external';
  }
  const setting = universalProviderBrowserSetting(options, { chromeConnected });
  if (setting === 'off') return 'off';
  if (setting === 'durango-chrome') return accessMode === 'read-only' ? 'builtin' : 'durango-chrome';
  return 'builtin';
};

/** Whether a run with this browser mode lists the browser_* tools. */
export const hasBuiltinBrowser = (mode) =>
  mode === 'builtin' || mode === 'durango-chrome' || mode === 'chrome' || mode === 'external' || mode === 'dual';

/**
 * Whether a run is permitted to enumerate or drive signed-in Chrome tabs via
 * the Durango Chrome Extension. Fails closed in read-only mode and whenever
 * the selected mode excludes the Durango extension.
 */
export const isChromeExtensionAllowed = ({ browserMode, accessMode } = {}) =>
  accessMode !== 'read-only' && (browserMode === 'durango-chrome' || browserMode === 'dual');
