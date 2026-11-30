/**
 * Shared string & formatting micro-utilities for the Electron main process.
 * Pure Node ESM — zero external dependencies.
 */

/** Return `value` if it is a non-empty string, otherwise `null`. */
export const optionalString = (value) => (typeof value === 'string' && value ? value : null);

/** Return a trimmed string, or `fallback` when `value` is not a string. */
export const trimmedString = (value, fallback = '') =>
  typeof value === 'string' ? value.trim() : fallback;

/** Return a trimmed non-empty string, or `null`. */
export const nonEmptyTrimmed = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

/** Truncate `value` to at most `maxChars` characters, appending `suffix` if clipped. */
export const truncateText = (value, maxChars, suffix = '…') => {
  const text = String(value ?? '');
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) return text;
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - suffix.length)}${suffix}`;
};

/** Human-readable byte size rounded to MB or GB (used in disk headroom notices). */
export const formatBytes = (bytes) => {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
};
