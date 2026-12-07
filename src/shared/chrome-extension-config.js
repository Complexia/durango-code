// Shared Durango Chrome Extension identifiers and Chrome Web Store configuration.
// Pure ESM (no Node/Electron imports) so main process, packaging scripts, and
// renderer UI share one source of truth.

export const NATIVE_HOST_NAME = 'com.complexia.orion.chrome_bridge';

// Deterministic extension ID derived from the RSA-2048 public key pinned in
// extensions/chrome/manifest.json for unpacked / Developer mode loads.
export const DURANGO_CHROME_UNPACKED_EXTENSION_ID = 'eniemklcapmpgpcfhakjkaphfnbhamol';

// Set to the 32-character Chrome Web Store extension ID once the extension is
// uploaded (unlisted or public) to the Chrome Web Store Developer Dashboard.
// Leaving this empty keeps Settings → Browser use in Load-unpacked fallback mode.
// Once populated, Durango Code automatically:
//   1. Authorizes both the Web Store ID and the unpacked ID in native messaging
//      manifests (allowed_origins) and the loopback WebSocket bridge.
//   2. Shows the one-click "Add from Chrome Web Store" button in Settings.
export const DURANGO_CHROME_WEB_STORE_EXTENSION_ID = '';

// Optional explicit Chrome Web Store listing URL. When empty and
// DURANGO_CHROME_WEB_STORE_EXTENSION_ID is set, the URL is derived automatically.
export const DURANGO_CHROME_WEB_STORE_URL = '';

// Alias for the default unpacked extension ID (kept for existing callers/tests).
export const DURANGO_CHROME_EXTENSION_ID = DURANGO_CHROME_UNPACKED_EXTENSION_ID;

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const WEB_STORE_DETAIL_URL_PATTERN = /^https:\/\/chromewebstore\.google\.com\/detail\/[^\s]+$/i;

export const normalizeChromeExtensionId = (value) => {
  const normalized = String(value ?? '').trim().toLowerCase();
  return EXTENSION_ID_PATTERN.test(normalized) ? normalized : '';
};

export const resolveChromeWebStoreExtensionId = ({ env = null, webStoreExtensionId = null } = {}) => {
  const explicit = normalizeChromeExtensionId(webStoreExtensionId);
  if (explicit) return explicit;
  const fromEnv = normalizeChromeExtensionId(env?.DURANGO_CHROME_WEB_STORE_EXTENSION_ID);
  if (fromEnv) return fromEnv;
  return normalizeChromeExtensionId(DURANGO_CHROME_WEB_STORE_EXTENSION_ID);
};

export const resolveChromeWebStoreUrl = ({
  env = null,
  webStoreExtensionId = null,
  webStoreUrl = null,
} = {}) => {
  const candidates = [
    webStoreUrl,
    env?.DURANGO_CHROME_WEB_STORE_URL,
    DURANGO_CHROME_WEB_STORE_URL,
  ];
  for (const candidate of candidates) {
    const trimmed = String(candidate ?? '').trim();
    if (WEB_STORE_DETAIL_URL_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  const storeId = resolveChromeWebStoreExtensionId({ env, webStoreExtensionId });
  if (!storeId) return '';
  return `https://chromewebstore.google.com/detail/durango-code-browser-bridge/${storeId}`;
};

export const getAllowedChromeExtensionIds = ({
  env = null,
  webStoreExtensionId = null,
  extraExtensionIds = [],
} = {}) => {
  const storeId = resolveChromeWebStoreExtensionId({ env, webStoreExtensionId });
  const raw = [
    ...(storeId ? [storeId] : []),
    DURANGO_CHROME_UNPACKED_EXTENSION_ID,
    ...(Array.isArray(extraExtensionIds) ? extraExtensionIds : []),
  ];
  const seen = new Set();
  for (const id of raw) {
    const normalized = normalizeChromeExtensionId(id);
    if (normalized) seen.add(normalized);
  }
  return [...seen];
};
