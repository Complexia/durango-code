// Shared Antigravity storage threshold & thread-delete cleanup helpers
// (plain ESM so main, renderer, and Node/Electron tests can all import it).

export const ANTIGRAVITY_STORAGE_THRESHOLD_PRESETS = [
  { value: 'off', label: 'Off', bytes: null },
  { value: '500mb', label: '500 MB', bytes: 500 * 1024 * 1024 },
  { value: '1gb', label: '1 GB', bytes: 1024 ** 3 },
  { value: '2gb', label: '2 GB', bytes: 2 * 1024 ** 3 },
  { value: '5gb', label: '5 GB', bytes: 5 * 1024 ** 3 },
  { value: '10gb', label: '10 GB', bytes: 10 * 1024 ** 3 },
];

const CUSTOM_THRESHOLD_PATTERN = /^(\d+(?:\.\d+)?)\s*(MB|GB|M|G)$/i;
const MIN_CUSTOM_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_CUSTOM_THRESHOLD_BYTES = 1024 * 1024 ** 3; // 1 TB
const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const ANTIGRAVITY_COMPACT_MIN_VERSION = '1.5.20';

const versionParts = (value) =>
  String(value || '')
    .match(/\d+/g)
    ?.slice(0, 3)
    .map(Number) ?? [];

const isVersionAtLeast = (version, minimumVersion) => {
  const found = versionParts(version);
  if (found.length === 0) return false;
  const minimum = versionParts(minimumVersion);
  for (let index = 0; index < 3; index += 1) {
    const a = found[index] ?? 0;
    const b = minimum[index] ?? 0;
    if (a > b) return true;
    if (a < b) return false;
  }
  return true;
};

/**
 * Reports whether the installed Antigravity CLI supports `agy conversations compact`
 * (`agy >= 1.5.20`). Honors explicit `status.supportsCompact` when provided.
 */
export const supportsAntigravityCompact = (status) => {
  if (!status || status.ok !== true) return false;
  if (typeof status.supportsCompact === 'boolean') return status.supportsCompact;
  return isVersionAtLeast(status.version, ANTIGRAVITY_COMPACT_MIN_VERSION);
};

/**
 * Formats a failed `agy conversations compact` result for the Settings UI,
 * surfacing partial-success counts when at least one conversation was compacted
 * before the CLI exited non-zero.
 */
export const formatAntigravityCompactFailure = (result) => {
  const compactedCount =
    typeof result?.compactedCount === 'number' &&
    Number.isFinite(result.compactedCount) &&
    result.compactedCount > 0
      ? Math.floor(result.compactedCount)
      : 0;
  const failedCount = Array.isArray(result?.failedItems) ? result.failedItems.length : 0;
  const baseError =
    typeof result?.error === 'string' && result.error.trim()
      ? result.error.trim()
      : 'Compaction failed.';
  if (compactedCount === 0) {
    return {
      partial: false,
      compactedCount: 0,
      failedCount,
      message: baseError,
    };
  }
  const pluralConv = (count) => `${count.toLocaleString()} conversation${count === 1 ? '' : 's'}`;
  const failedSummary =
    failedCount > 0 ? `${pluralConv(failedCount)} failed` : 'one or more conversations failed';
  return {
    partial: true,
    compactedCount,
    failedCount,
    message: `Compacted ${pluralConv(compactedCount)}, but ${failedSummary}: ${baseError}`,
  };
};

const trimTrailingZeros = (numStr) => numStr.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');

/** Formats a byte count consistently into B, KB, MB, or GB. */
export const formatStorageBytes = (bytes) => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 ** 3) {
    const gb = bytes / 1024 ** 3;
    return `${trimTrailingZeros(gb.toFixed(gb >= 10 ? 1 : 2))} GB`;
  }
  if (bytes >= 1024 ** 2) {
    const mb = bytes / 1024 ** 2;
    return `${trimTrailingZeros(mb.toFixed(mb >= 100 ? 0 : mb >= 10 ? 1 : 2))} MB`;
  }
  if (bytes >= 1024) {
    const kb = bytes / 1024;
    return `${trimTrailingZeros(kb.toFixed(kb >= 100 ? 0 : 1))} KB`;
  }
  return `${Math.round(bytes)} B`;
};

/** Formats a byte count into a lossless editable MB/GB string for custom inputs. */
export const formatEditableStorageThreshold = (bytes) => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  const rounded = Math.round(bytes);
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  if (rounded >= gib) {
    const gb = rounded / gib;
    if (Number.isInteger(gb)) return `${gb} GB`;
    const exactGb = Number(gb.toFixed(6));
    if (Math.round(exactGb * gib) === rounded) return `${exactGb} GB`;
  }
  const mb = rounded / mib;
  if (Number.isInteger(mb)) return `${mb} MB`;
  return `${Number(mb.toFixed(4))} MB`;
};

let antigravityStorageStatusSeq = 0;

/** Monotonic sequence token shared across Settings/Usage storage refreshes. */
export const nextAntigravityStorageStatusSeq = () => {
  antigravityStorageStatusSeq += 1;
  return antigravityStorageStatusSeq;
};

/** Maps a persisted threshold byte value back to a preset value or 'custom' / 'off'. */
export const thresholdPresetValueForBytes = (bytes) => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return 'off';
  const match = ANTIGRAVITY_STORAGE_THRESHOLD_PRESETS.find((preset) => preset.bytes === bytes);
  return match ? match.value : 'custom';
};

/** Parses a custom threshold string like "750 MB", "1.5 GB", "2G". */
export const parseStorageThresholdInput = (raw) => {
  if (typeof raw !== 'string') return { ok: false, error: 'Enter a size such as 750 MB or 2.5 GB.' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, bytes: null };
  const match = trimmed.match(CUSTOM_THRESHOLD_PATTERN);
  if (!match) {
    return { ok: false, error: 'Use MB or GB (for example, 750 MB or 2.5 GB).' };
  }
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, error: 'Enter a positive threshold size.' };
  }
  const unit = match[2].toUpperCase();
  const multiplier = unit.startsWith('G') ? 1024 ** 3 : 1024 ** 2;
  const bytes = Math.round(amount * multiplier);
  if (bytes < MIN_CUSTOM_THRESHOLD_BYTES) {
    return { ok: false, error: 'Threshold must be at least 10 MB.' };
  }
  if (bytes > MAX_CUSTOM_THRESHOLD_BYTES) {
    return { ok: false, error: 'Threshold must be at most 1024 GB.' };
  }
  return { ok: true, bytes };
};

/**
 * Evaluates whether Antigravity storage usage (saved conversations + pre-compact
 * backups) exceeds the user's configured disk-usage threshold. Never triggers
 * when threshold is disabled/invalid or when storage stats failed to load
 * (`status.ok !== true`).
 */
export const evaluateStorageThreshold = (status, thresholdBytes) => {
  const validThreshold =
    typeof thresholdBytes === 'number' && Number.isFinite(thresholdBytes) && thresholdBytes > 0
      ? Math.round(thresholdBytes)
      : null;

  if (!status || status.ok !== true) {
    return {
      exceeded: false,
      totalBytes: 0,
      savedBytes: 0,
      backupBytes: 0,
      thresholdBytes: validThreshold,
      overByBytes: 0,
      totalLabel: '0 B',
      savedLabel: '0 B',
      backupLabel: '0 B',
      thresholdLabel: validThreshold ? formatStorageBytes(validThreshold) : null,
    };
  }

  const savedBytes =
    typeof status.totalBytes === 'number' && Number.isFinite(status.totalBytes) && status.totalBytes >= 0
      ? Math.round(status.totalBytes)
      : 0;
  const backupBytes =
    typeof status.backupBytes === 'number' && Number.isFinite(status.backupBytes) && status.backupBytes >= 0
      ? Math.round(status.backupBytes)
      : 0;
  const totalBytes = savedBytes + backupBytes;

  const savedLabel =
    typeof status.totalSizeLabel === 'string' && status.totalSizeLabel.trim()
      ? status.totalSizeLabel.trim()
      : formatStorageBytes(savedBytes);
  const backupLabel =
    typeof status.backupSizeLabel === 'string' && status.backupSizeLabel.trim()
      ? status.backupSizeLabel.trim()
      : formatStorageBytes(backupBytes);
  const totalLabel = backupBytes > 0 ? formatStorageBytes(totalBytes) : savedLabel;

  if (validThreshold === null) {
    return {
      exceeded: false,
      totalBytes,
      savedBytes,
      backupBytes,
      thresholdBytes: null,
      overByBytes: 0,
      totalLabel,
      savedLabel,
      backupLabel,
      thresholdLabel: null,
    };
  }

  const exceeded = totalBytes > validThreshold;
  return {
    exceeded,
    totalBytes,
    savedBytes,
    backupBytes,
    thresholdBytes: validThreshold,
    overByBytes: exceeded ? totalBytes - validThreshold : 0,
    totalLabel,
    savedLabel,
    backupLabel,
    thresholdLabel: formatStorageBytes(validThreshold),
  };
};

const isValidSessionId = (value) =>
  typeof value === 'string' &&
  SAFE_SESSION_ID_PATTERN.test(value) &&
  !value.includes('...') &&
  !value.includes('…');

const isAntigravityImport = (importedFrom) =>
  Boolean(
    importedFrom &&
      typeof importedFrom === 'object' &&
      (importedFrom.providerId === 'antigravity' || importedFrom.provider === 'antigravity')
  );

/**
 * Extracts ALL valid local Antigravity session IDs referenced by a thread
 * (ignoring remote mirrors) for survival protection: includes both the
 * active session binding AND any Antigravity `importedFrom.sessionId` so
 * deleting another thread can never remove a surviving thread's import source.
 */
export const getProtectedAntigravitySessionIds = (thread) => {
  if (!thread || typeof thread !== 'object' || thread.remote) return [];
  const ids = [];
  const add = (candidate) => {
    if (isValidSessionId(candidate) && !ids.includes(candidate)) {
      ids.push(candidate);
    }
  };
  add(thread.agentSessionIds?.antigravity);
  add(thread.antigravitySessionId);
  if (isAntigravityImport(thread.importedFrom)) {
    add(thread.importedFrom.sessionId);
  }
  return ids;
};

/**
 * Chooses the primary local Antigravity session ID to offer for deletion when
 * a thread is removed (kept separate from the broader survival protection set).
 */
export const getLocalAntigravitySessionId = (thread) => {
  if (!thread || typeof thread !== 'object' || thread.remote) return null;
  const direct = thread.agentSessionIds?.antigravity ?? thread.antigravitySessionId;
  if (isValidSessionId(direct)) return direct;
  if (isAntigravityImport(thread.importedFrom) && isValidSessionId(thread.importedFrom.sessionId)) {
    return thread.importedFrom.sessionId;
  }
  return null;
};

/**
 * Determines which local Antigravity session IDs belong to `removedThreads` and
 * are safe to clean on disk (never referenced by any `remainingThreads` via
 * either active session binding or `importedFrom.sessionId`).
 */
export const collectAntigravityCleanupTargets = (removedThreads, remainingThreads) => {
  const remainingSessionIds = new Set();
  for (const thread of Array.isArray(remainingThreads) ? remainingThreads : []) {
    for (const id of getProtectedAntigravitySessionIds(thread)) {
      remainingSessionIds.add(id);
    }
  }

  const cleanable = [];
  const skippedShared = [];
  const seen = new Set();
  for (const thread of Array.isArray(removedThreads) ? removedThreads : []) {
    const id = getLocalAntigravitySessionId(thread);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (remainingSessionIds.has(id)) {
      skippedShared.push(id);
    } else {
      cleanable.push(id);
    }
  }

  return {
    cleanableSessionIds: cleanable,
    skippedSharedSessionIds: skippedShared,
    remainingAntigravitySessionIds: [...remainingSessionIds],
  };
};
