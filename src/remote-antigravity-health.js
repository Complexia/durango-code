// Shared Antigravity remote health, semver comparison, sanitization, and
// storage formatting helpers (plain ESM so main, renderer, and Node/Bun tests
// can all import it without Electron or Vite).

import { formatStorageBytes } from './antigravity-storage-helpers.js';

export const RECOMMENDED_ANTIGRAVITY_VERSION = '1.5.20';
export const DEFAULT_REMOTE_STORAGE_WARNING_BYTES = 1024 ** 3; // 1 GiB
export const REMOTE_ANTIGRAVITY_MIN_FEATURES = [
  'HTTP MCP',
  'multi-block tool outputs',
  'conversation compaction',
];

// Strict SemVer 2.0.0 full-token grammar:
// - major, minor, patch: 0 or [1-9][0-9]* (no leading zeros)
// - prerelease identifiers: numeric (no leading zeros) or alphanumeric with at least one non-digit
// - build metadata: non-empty dot-separated [0-9A-Za-z-]+ (no empty `+` or trailing `.`)
const STRICT_SEMVER_TOKEN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const TOKEN_SPLIT_PATTERN = /[\s()[\],;:]+/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/g;
const MAX_RAW_VERSION_LEN = 256;
const MAX_VERSION_LEN = 64;
const MAX_RAW_PLAN_LEN = 128;
const MAX_TIMESTAMP_LEN = 40;
const VALID_STORAGE_STATUSES = new Set(['ok', 'warning', 'unavailable']);

// Canonical allowlist mapping known Antigravity / Google AI plan tier labels
// and IDs to clean public display names. Any unknown, email-like, path-like,
// URL-like, or token-like string is omitted so sensitive data can never leak.
const CANONICAL_PLAN_TIERS = new Map([
  ['free', 'Free'],
  ['free tier', 'Free'],
  ['legacy tier', 'Free'],
  ['google ai free', 'Free'],
  ['standard', 'Standard'],
  ['standard tier', 'Standard'],
  ['google ai standard', 'Standard'],
  ['individual', 'Individual'],
  ['individual tier', 'Individual'],
  ['google ai individual', 'Individual'],
  ['plus', 'Google AI Plus'],
  ['plus tier', 'Google AI Plus'],
  ['g1 plus tier', 'Google AI Plus'],
  ['google ai plus', 'Google AI Plus'],
  ['pro', 'Google AI Pro'],
  ['pro tier', 'Google AI Pro'],
  ['g1 pro tier', 'Google AI Pro'],
  ['google ai pro', 'Google AI Pro'],
  ['google one ai pro', 'Google AI Pro'],
  ['ultra', 'Google AI Ultra'],
  ['ultra tier', 'Google AI Ultra'],
  ['g1 ultra tier', 'Google AI Ultra'],
  ['google ai ultra', 'Google AI Ultra'],
  ['google one ai ultra', 'Google AI Ultra'],
  ['enterprise', 'Enterprise'],
  ['enterprise tier', 'Enterprise'],
  ['google ai enterprise', 'Enterprise'],
  ['business', 'Business'],
  ['business tier', 'Business'],
  ['team', 'Team'],
  ['teams', 'Team'],
  ['workspace', 'Workspace'],
  ['developer', 'Developer'],
  ['developer tier', 'Developer'],
  ['student', 'Student'],
  ['student tier', 'Student'],
  ['code assist standard', 'Code Assist Standard'],
  ['gemini code assist standard', 'Code Assist Standard'],
  ['code assist enterprise', 'Code Assist Enterprise'],
  ['gemini code assist enterprise', 'Code Assist Enterprise'],
]);

const cleanBoundedString = (value, maxLength, maxRawLength = Math.max(maxLength * 4, 256)) => {
  if (typeof value !== 'string') return null;
  // Cap raw input length BEFORE any regex or string normalization.
  if (value.length === 0 || value.length > maxRawLength) return null;
  const cleaned = value.replace(CONTROL_CHAR_PATTERN, '').trim();
  if (!cleaned || cleaned.length > maxLength) return null;
  return cleaned;
};

const toNonNegativeInt = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value);
  return rounded <= Number.MAX_SAFE_INTEGER ? rounded : null;
};

const matchSemverParts = (value) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RAW_VERSION_LEN) {
    return null;
  }
  const trimmed = value.replace(CONTROL_CHAR_PATTERN, '').trim();
  if (!trimmed || trimmed.length > 128) return null;

  const tokens = trimmed.split(TOKEN_SPLIT_PATTERN).filter(Boolean);
  for (const token of tokens) {
    const match = token.match(STRICT_SEMVER_TOKEN);
    if (!match) continue;

    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (
      !Number.isSafeInteger(major) ||
      !Number.isSafeInteger(minor) ||
      !Number.isSafeInteger(patch) ||
      major < 0 ||
      minor < 0 ||
      patch < 0
    ) {
      continue;
    }

    const prereleaseRaw = match[4] ?? null;
    const buildRaw = match[5] ?? null;
    const prerelease = prereleaseRaw ? prereleaseRaw.split('.') : [];
    const normalized = `${major}.${minor}.${patch}${prerelease.length > 0 ? `-${prerelease.join('.')}` : ''}`;
    const full = buildRaw ? `${normalized}+${buildRaw}` : normalized;
    if (normalized.length > MAX_VERSION_LEN || full.length > MAX_VERSION_LEN + 32) {
      continue;
    }

    return {
      major,
      minor,
      patch,
      prerelease,
      normalized,
      full,
    };
  }
  return null;
};

/**
 * Extracts a strict SemVer 2.0.0 version string (preserving `-prerelease` and
 * optional `+build` metadata, stripping any leading `v` or CLI wrapper text).
 * Returns `null` for malformed tokens (leading zeros, empty `+`, etc.).
 */
export const extractSemverVersion = (value) => matchSemverParts(value)?.full ?? null;

/**
 * Parses a SemVer 2.0.0 string (including optional `v` prefix, prerelease, or
 * CLI wrapper text like `agy 1.5.20`). Returns `null` when no valid strict
 * SemVer 2.0.0 token exists.
 */
export const parseSemver = (value) => {
  const matched = matchSemverParts(value);
  if (!matched) return null;
  return {
    major: matched.major,
    minor: matched.minor,
    patch: matched.patch,
    prerelease: matched.prerelease,
    normalized: matched.normalized,
  };
};

const isNumericIdentifier = (value) => /^(?:0|[1-9]\d*)$/.test(value);

const compareNumericIdentifiers = (left, right) => {
  if (left.length !== right.length) return left.length > right.length ? 1 : -1;
  if (left === right) return 0;
  return left > right ? 1 : -1;
};

/**
 * Compares two SemVer strings according to SemVer 2.0.0 precedence.
 * Returns -1 when a < b, 0 when a == b, 1 when a > b, or null if either is invalid.
 */
export const compareSemver = (a, b) => {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;

  if (left.major !== right.major) return left.major > right.major ? 1 : -1;
  if (left.minor !== right.minor) return left.minor > right.minor ? 1 : -1;
  if (left.patch !== right.patch) return left.patch > right.patch ? 1 : -1;

  const leftPre = left.prerelease;
  const rightPre = right.prerelease;
  if (leftPre.length === 0 && rightPre.length === 0) return 0;
  if (leftPre.length === 0) return 1;
  if (rightPre.length === 0) return -1;

  const len = Math.max(leftPre.length, rightPre.length);
  for (let i = 0; i < len; i += 1) {
    const l = leftPre[i];
    const r = rightPre[i];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;

    const lNum = isNumericIdentifier(l);
    const rNum = isNumericIdentifier(r);
    if (lNum && rNum) {
      const cmp = compareNumericIdentifiers(l, r);
      if (cmp !== 0) return cmp;
      continue;
    }
    if (lNum !== rNum) return lNum ? -1 : 1;
    return l > r ? 1 : -1;
  }

  return 0;
};

/** Returns the higher valid normalized SemVer string, or null if neither is valid. */
export const maxSemver = (a, b) => {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left && !right) return null;
  if (!left) return right.normalized;
  if (!right) return left.normalized;
  return compareSemver(left.normalized, right.normalized) >= 0 ? left.normalized : right.normalized;
};

/**
 * Computes the target recommended `agy` CLI version:
 * `maxSemver(minVersion, localVersion)` with `1.5.20` as the default floor.
 */
export const getRecommendedAntigravityVersion = (
  localVersion = null,
  minVersion = RECOMMENDED_ANTIGRAVITY_VERSION
) => {
  const floor = parseSemver(minVersion)?.normalized ?? RECOMMENDED_ANTIGRAVITY_VERSION;
  return maxSemver(floor, localVersion) ?? floor;
};

/**
 * Evaluates whether a connected remote machine's `agy` CLI version lags behind
 * the recommended minimum (`1.5.20`) or the local machine's installed version
 * when newer.
 */
export const evaluateAntigravityVersionLag = (
  remoteVersion,
  { localVersion = null, minVersion = RECOMMENDED_ANTIGRAVITY_VERSION } = {}
) => {
  const floor = parseSemver(minVersion)?.normalized ?? RECOMMENDED_ANTIGRAVITY_VERSION;
  const parsedLocal = parseSemver(localVersion);
  const recommendedVersion = getRecommendedAntigravityVersion(parsedLocal?.normalized ?? null, floor);
  const comparedAgainst =
    parsedLocal && compareSemver(parsedLocal.normalized, floor) > 0 ? 'local' : 'minimum';
  const parsedRemote = parseSemver(remoteVersion);

  if (!parsedRemote) {
    return {
      lagging: false,
      remoteVersion: null,
      recommendedVersion,
      comparedAgainst,
      affectedFeatures: [],
      summary: null,
    };
  }

  const cmpRecommended = compareSemver(parsedRemote.normalized, recommendedVersion);
  if (cmpRecommended === null || cmpRecommended >= 0) {
    return {
      lagging: false,
      remoteVersion: parsedRemote.normalized,
      recommendedVersion,
      comparedAgainst,
      affectedFeatures: [],
      summary: null,
    };
  }

  const belowMinimum = compareSemver(parsedRemote.normalized, floor) < 0;
  const affectedFeatures = belowMinimum
    ? [...REMOTE_ANTIGRAVITY_MIN_FEATURES]
    : ['newer Antigravity CLI capabilities'];

  const summary = belowMinimum
    ? `Antigravity v${parsedRemote.normalized} is behind v${recommendedVersion} — HTTP MCP, multi-block tool outputs, and conversation compaction may behave differently on this machine.`
    : `Antigravity v${parsedRemote.normalized} is behind this machine’s v${recommendedVersion} — newer Antigravity features may behave differently on this machine.`;

  return {
    lagging: true,
    remoteVersion: parsedRemote.normalized,
    recommendedVersion,
    comparedAgainst,
    affectedFeatures,
    summary,
  };
};

const lookupCanonicalPlanTierName = (rawValue) => {
  const cleaned = cleanBoundedString(rawValue, 64, MAX_RAW_PLAN_LEN);
  if (!cleaned) return null;
  // Reject anything containing email, path, URL, or query/credential separators.
  if (/[@/\\:?#=&]/.test(cleaned)) return null;
  const key = cleaned
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return CANONICAL_PLAN_TIERS.get(key) ?? null;
};

const sanitizePlanTier = (rawPlanTier) => {
  if (!rawPlanTier || typeof rawPlanTier !== 'object' || Array.isArray(rawPlanTier)) {
    return null;
  }
  const canonicalName =
    lookupCanonicalPlanTierName(rawPlanTier.name) ?? lookupCanonicalPlanTierName(rawPlanTier.id);
  return canonicalName ? { name: canonicalName } : null;
};

/**
 * Resolves the single effective storage warning threshold in bytes, using the
 * host-reported threshold if present, otherwise the controller's local
 * threshold, otherwise the default 1 GiB threshold.
 */
export const resolveRemoteAntigravityStorageThresholdBytes = (
  storage,
  localThresholdBytes = null
) => {
  if (
    storage &&
    typeof storage.thresholdBytes === 'number' &&
    Number.isFinite(storage.thresholdBytes) &&
    storage.thresholdBytes > 0
  ) {
    return Math.round(storage.thresholdBytes);
  }
  if (
    typeof localThresholdBytes === 'number' &&
    Number.isFinite(localThresholdBytes) &&
    localThresholdBytes > 0
  ) {
    return Math.round(localThresholdBytes);
  }
  return DEFAULT_REMOTE_STORAGE_WARNING_BYTES;
};

/**
 * Returns total Antigravity conversation storage in bytes including any
 * additional pre-compact backups (`totalBytes + (backupBytes || 0)`).
 */
export const getRemoteAntigravityCombinedStorageBytes = (storage) => {
  if (!storage || storage.status === 'unavailable') return 0;
  const saved =
    typeof storage.totalBytes === 'number' && Number.isFinite(storage.totalBytes) && storage.totalBytes > 0
      ? Math.round(storage.totalBytes)
      : 0;
  const backups =
    typeof storage.backupBytes === 'number' && Number.isFinite(storage.backupBytes) && storage.backupBytes > 0
      ? Math.round(storage.backupBytes)
      : 0;
  return saved + backups;
};

/**
 * Strictly validates, bounds, and strips unknown/sensitive fields from a remote
 * Antigravity health payload. Never preserves paths, conversation titles,
 * emails, tokens, URLs, or unmapped plan tier strings/IDs.
 */
export const sanitizeRemoteAntigravityHealth = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.installed !== 'boolean') return null;

  const installed = raw.installed;
  const parsedVersion = installed ? parseSemver(raw.cliVersion) : null;
  const cliVersion = parsedVersion ? parsedVersion.normalized : null;

  const planTier = installed ? sanitizePlanTier(raw.planTier) : null;

  let storage = null;
  if (installed && raw.storage && typeof raw.storage === 'object' && !Array.isArray(raw.storage)) {
    const rawStatus =
      typeof raw.storage.status === 'string' && raw.storage.status.length <= 32
        ? raw.storage.status.trim()
        : '';
    const status = VALID_STORAGE_STATUSES.has(rawStatus) ? rawStatus : null;
    const totalBytes = toNonNegativeInt(raw.storage.totalBytes);
    const conversationCount = toNonNegativeInt(raw.storage.conversationCount);
    const rawBackupBytes =
      raw.storage.backupBytes === null || raw.storage.backupBytes === undefined
        ? null
        : toNonNegativeInt(raw.storage.backupBytes);
    const backupBytes = rawBackupBytes && rawBackupBytes > 0 ? rawBackupBytes : null;
    const rawThreshold =
      raw.storage.thresholdBytes === null || raw.storage.thresholdBytes === undefined
        ? null
        : toNonNegativeInt(raw.storage.thresholdBytes);
    const thresholdBytes = rawThreshold && rawThreshold > 0 ? rawThreshold : null;

    if (status === 'unavailable') {
      storage = {
        totalBytes: 0,
        conversationCount: 0,
        backupBytes: null,
        thresholdBytes,
        status: 'unavailable',
      };
    } else if (totalBytes !== null && conversationCount !== null) {
      const effectiveThreshold = thresholdBytes ?? DEFAULT_REMOTE_STORAGE_WARNING_BYTES;
      const combinedBytes = totalBytes + (backupBytes ?? 0);
      const derivedStatus = status ?? (combinedBytes > effectiveThreshold ? 'warning' : 'ok');
      storage = {
        totalBytes,
        conversationCount,
        backupBytes,
        thresholdBytes,
        status: derivedStatus,
      };
    }
  }

  let checkedAt = null;
  const rawCheckedAt = cleanBoundedString(raw.checkedAt, MAX_TIMESTAMP_LEN, 80);
  if (rawCheckedAt) {
    const parsedTime = Date.parse(rawCheckedAt);
    if (Number.isFinite(parsedTime)) {
      checkedAt = new Date(parsedTime).toISOString();
    }
  }

  return {
    installed,
    cliVersion,
    planTier,
    storage,
    checkedAt,
  };
};

/**
 * Returns true when remote Antigravity storage (saved conversations +
 * additional pre-compact backups) exceeds the resolved warning threshold.
 * Always evaluates against `resolveRemoteAntigravityStorageThresholdBytes` so
 * the warning badge and its threshold tooltip can never contradict each other.
 */
export const isRemoteAntigravityStorageWarning = (storage, localThresholdBytes = null) => {
  if (!storage || storage.status === 'unavailable') return false;
  const threshold = resolveRemoteAntigravityStorageThresholdBytes(storage, localThresholdBytes);
  return getRemoteAntigravityCombinedStorageBytes(storage) > threshold;
};

/** Formats remote Antigravity storage cleanly, e.g. `1.01 GB · 171 chats`. */
export const formatRemoteAntigravityStorageSummary = (storage) => {
  if (!storage || storage.status === 'unavailable') return null;
  const sizeLabel = formatStorageBytes(storage.totalBytes);
  const count = storage.conversationCount;
  const countLabel = `${count.toLocaleString('en-US')} ${count === 1 ? 'chat' : 'chats'}`;
  return `${sizeLabel} · ${countLabel}`;
};

/** Formats optional additional pre-compact backup size detail for tooltips. */
export const formatRemoteAntigravityBackupDetail = (storage) => {
  if (
    !storage ||
    storage.status === 'unavailable' ||
    typeof storage.backupBytes !== 'number' ||
    !Number.isFinite(storage.backupBytes) ||
    storage.backupBytes <= 0
  ) {
    return null;
  }
  return `+ ${formatStorageBytes(storage.backupBytes)} in pre-compact backups`;
};
