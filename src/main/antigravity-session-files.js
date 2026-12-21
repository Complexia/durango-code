import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatStorageBytes } from '../antigravity-storage-helpers.js';
import { execFileAsync, resolveCommandPath } from './shell-env.js';
import { compareSemver, extractSemverVersion } from '../remote-antigravity-health.js';

// Antigravity on-disk session file inspection & cleanup.
// Verifies workspace ownership via `<sessionId>.meta` or the protobuf
// `trajectory_metadata_blob` inside `conversations/<sessionId>.db` before
// removing any session files, using symlink-safe path checks throughout.
// On `agy >= 1.5.19`, prefers `agy conversations clean --yes -- <id>` and
// exposes structured `agy conversations list` / `clean` helpers.
// On `agy >= 1.5.20`, also exposes structured `agy conversations compact`
// helpers (idle compaction, backup tracking, undo/restore, backup deletion).

export const TRAJECTORY_WORKSPACES = 1;
export const WORKSPACE_URI = 1;
export const TRAJECTORY_SESSION_ID = 6;
export const TRAJECTORY_WORKSPACE_URIS = 7;

export const ANTIGRAVITY_CONVERSATIONS_MIN_VERSION = '1.5.19';
export const ANTIGRAVITY_COMPACT_MIN_VERSION = '1.5.20';
export const SAFE_ANTIGRAVITY_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SAFE_DURATION = /^\d+[smhdw]$/i;
const SAFE_SIZE = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB|K|M|G|T)$/i;
const SESSION_ID = SAFE_ANTIGRAVITY_SESSION_ID;
const META_MAX_BYTES = 2 * 1024 * 1024;
const AGY_VERSION_CACHE_TTL_MS = 60_000;
const DEFAULT_CLI_TIMEOUT_MS = 15_000;
const DEFAULT_CLEAN_TIMEOUT_MS = 30_000;
const DEFAULT_COMPACT_TIMEOUT_MS = 120_000;
const VALID_COMPACT_MODES = new Set(['compact', 'undo', 'delete-backups']);

export const isSafeAntigravitySessionId = (value) =>
  typeof value === 'string' && SAFE_ANTIGRAVITY_SESSION_ID.test(value);

const versionParts = (value) =>
  String(value || '')
    .match(/\d+/g)
    ?.slice(0, 3)
    .map(Number) ?? [];

export const isAntigravityVersionAtLeast = (
  version,
  minimumVersion = ANTIGRAVITY_CONVERSATIONS_MIN_VERSION
) => {
  const semverCmp = compareSemver(version, minimumVersion);
  if (semverCmp !== null) return semverCmp >= 0;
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

export const parseHumanBytes = (value) => {
  if (typeof value !== 'string') return 0;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(B|Ki?B|Mi?B|Gi?B|Ti?B|K|M|G|T)$/i);
  if (!match) return 0;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return 0;
  const unit = match[2].toUpperCase();
  const multipliers = {
    B: 1,
    K: 1024,
    KB: 1024,
    KIB: 1024,
    M: 1024 ** 2,
    MB: 1024 ** 2,
    MIB: 1024 ** 2,
    G: 1024 ** 3,
    GB: 1024 ** 3,
    GIB: 1024 ** 3,
    T: 1024 ** 4,
    TB: 1024 ** 4,
    TIB: 1024 ** 4,
  };
  return Math.round(amount * (multipliers[unit] ?? 1));
};

export const buildConversationsListArgs = ({ limit = 20, sort = 'size' } = {}) => {
  const args = ['conversations', 'list'];
  if (limit !== undefined && limit !== null) {
    const numeric = Number(limit);
    if (!Number.isSafeInteger(numeric) || numeric < 0 || numeric > 100_000) {
      throw new Error('Invalid limit: expected a non-negative integer');
    }
    args.push('--limit', String(numeric));
  }
  if (sort !== undefined && sort !== null) {
    if (sort !== 'size' && sort !== 'age') {
      throw new Error('Invalid sort: expected "size" or "age"');
    }
    args.push('--sort', sort);
  }
  return args;
};

export const buildConversationsCleanArgs = ({
  dryRun = true,
  olderThan,
  keepRecent,
  minSize,
  ids,
} = {}) => {
  const args = ['conversations', 'clean'];
  if (dryRun !== false) {
    args.push('--dry-run');
  } else {
    args.push('--yes');
  }

  let hasFilter = false;
  if (olderThan !== undefined && olderThan !== null && olderThan !== '') {
    const trimmed = String(olderThan).trim();
    if (!SAFE_DURATION.test(trimmed)) {
      throw new Error('Invalid olderThan duration (expected e.g. 30d, 2w, 24h)');
    }
    args.push('--older-than', trimmed.toLowerCase());
    hasFilter = true;
  }

  if (keepRecent !== undefined && keepRecent !== null && keepRecent !== '') {
    const numeric = Number(keepRecent);
    if (!Number.isSafeInteger(numeric) || numeric < 0 || numeric > 100_000) {
      throw new Error('Invalid keepRecent: expected a non-negative integer');
    }
    if (numeric > 0) {
      args.push('--keep-recent', String(numeric));
    }
  }

  if (minSize !== undefined && minSize !== null && minSize !== '') {
    const match = String(minSize).trim().match(SAFE_SIZE);
    if (!match) {
      throw new Error('Invalid minSize (expected e.g. 50MB, 1GB)');
    }
    const unit = match[2].toUpperCase();
    const normalizedUnit = unit.length === 1 && unit !== 'B' ? `${unit}B` : unit;
    args.push('--min-size', `${match[1]}${normalizedUnit}`);
    hasFilter = true;
  }

  const validIds = [];
  if (ids !== undefined && ids !== null) {
    if (!Array.isArray(ids)) {
      throw new Error('Invalid ids: expected an array of conversation IDs');
    }
    for (const rawId of ids) {
      if (!isSafeAntigravitySessionId(rawId)) {
        throw new Error(`Invalid conversation id: ${String(rawId)}`);
      }
      validIds.push(rawId);
    }
    if (validIds.length > 0) hasFilter = true;
  }

  if (!hasFilter) {
    throw new Error('Cleanup requires at least one filter (olderThan, minSize, or ids)');
  }

  if (validIds.length > 0) {
    args.push('--', ...validIds);
  }

  return args;
};

const isFullSafeConversationId = (id) =>
  isSafeAntigravitySessionId(id) && !id.includes('…') && !id.includes('...');

export const buildConversationsCompactArgs = ({
  mode = 'compact',
  dryRun = true,
  ids,
} = {}) => {
  if (!VALID_COMPACT_MODES.has(mode)) {
    throw new Error('Invalid compact mode: expected "compact", "undo", or "delete-backups"');
  }
  const args = ['conversations', 'compact'];
  if (mode === 'undo') {
    args.push('--undo');
  } else if (mode === 'delete-backups') {
    args.push('--delete-backups');
  }
  if (dryRun !== false) {
    args.push('--dry-run');
  } else {
    args.push('--yes');
  }

  const validIds = [];
  const seenIds = new Set();
  if (ids !== undefined && ids !== null) {
    if (!Array.isArray(ids)) {
      throw new Error('Invalid ids: expected an array of conversation IDs');
    }
    for (const rawId of ids) {
      if (!isFullSafeConversationId(rawId)) {
        throw new Error(`Invalid conversation id: ${String(rawId)}`);
      }
      if (!seenIds.has(rawId)) {
        seenIds.add(rawId);
        validIds.push(rawId);
      }
    }
  }

  if (mode === 'undo' && validIds.length === 0) {
    throw new Error('Undo requires at least one conversation ID');
  }

  if (validIds.length > 0) {
    args.push('--', ...validIds);
  }

  return args;
};

export const parseConversationsListOutput = (stdout) => {
  const text = String(stdout ?? '');
  const lines = text.split(/\r?\n/);
  let totalCount = null;
  let totalSizeLabel = '0 B';
  let totalBytes = 0;
  let backupCount = 0;
  let backupSizeLabel = '0 B';
  let backupBytes = 0;
  let backupDir = null;
  let sawExplicitEmpty = false;
  let sawSummaryHeader = false;
  let sawBackupSummary = false;
  const conversations = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const summaryMatch = line.match(
      /^Saved conversations:\s*(\d+)\s*\(total\s+([^)]+)\)/i
    );
    if (summaryMatch) {
      totalCount = Number(summaryMatch[1]);
      totalSizeLabel = summaryMatch[2].trim();
      totalBytes = parseHumanBytes(totalSizeLabel);
      sawSummaryHeader = true;
      if (totalCount === 0) sawExplicitEmpty = true;
      continue;
    }
    if (/^No saved conversations(?:\s+found)?\.?$/i.test(line)) {
      totalCount = 0;
      totalSizeLabel = '0 B';
      totalBytes = 0;
      sawExplicitEmpty = true;
      continue;
    }
    const backupMatch = line.match(
      /^(\d+)\s+pre-compact\s+backup(?:\(s\)|s)?\s+uses?\s+(\d+(?:\.\d+)?\s*(?:B|Ki?B|Mi?B|Gi?B|Ti?B|K|M|G|T))\b(?:\s+in\s+(.+?))?\.?$/i
    );
    if (backupMatch) {
      backupCount = Number(backupMatch[1]);
      backupSizeLabel = backupMatch[2].trim();
      backupBytes = parseHumanBytes(backupSizeLabel);
      backupDir = backupMatch[3] ? backupMatch[3].trim().replace(/\.$/, '') || null : null;
      sawBackupSummary = true;
      continue;
    }
    if (/^(?:Undo|Delete backups):\s+agy\s+conversations\s+compact\b/i.test(line)) continue;
    if (/^ID\s+SIZE\s+MODIFIED\s+STATUS\s+TITLE$/i.test(line)) continue;
    if (/^Showing\s+\d+\s+of\s+\d+\s+conversations/i.test(line)) continue;

    const rowMatch = rawLine.match(
      /^\s*([A-Za-z0-9][A-Za-z0-9_-]*)\s+(\d+(?:\.\d+)?\s*(?:B|Ki?B|Mi?B|Gi?B|Ti?B))\s+(\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?)\s+(\S+)\s+(.*?)\s*$/i
    );
    if (rowMatch) {
      const [, id, sizeLabel, modifiedAt, status, title] = rowMatch;
      conversations.push({
        id,
        sizeLabel: sizeLabel.trim(),
        sizeBytes: parseHumanBytes(sizeLabel),
        modifiedAt: modifiedAt.trim(),
        status: status.trim(),
        title: title.trim() || '(untitled)',
      });
    }
  }

  if (!sawExplicitEmpty && !sawSummaryHeader && !sawBackupSummary && conversations.length === 0) {
    throw new SyntaxError('Unrecognized output from `agy conversations list`');
  }

  if (totalCount === null) {
    totalCount = conversations.length;
    totalBytes = conversations.reduce((sum, item) => sum + item.sizeBytes, 0);
  }

  return {
    totalCount,
    totalBytes,
    totalSizeLabel,
    backupCount,
    backupBytes,
    backupSizeLabel,
    backupDir,
    combinedBytes: totalBytes + backupBytes,
    shownCount: conversations.length,
    conversations,
  };
};

export const parseConversationsCleanOutput = (stdout, { dryRun = true } = {}) => {
  const text = String(stdout ?? '');
  const lines = text.split(/\r?\n/);
  let headerMain = null;
  let headerSubagents = null;
  let headerTotal = null;
  let totalSizeLabel = '0 B';
  let totalBytes = 0;
  let sawRecognizedHeader = false;
  let sawExplicitEmpty = false;
  let sawTableHeader = false;
  let unparsedRowCount = 0;
  const items = [];
  let currentMainId = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^No conversations matched\.?$/i.test(trimmed)) {
      sawExplicitEmpty = true;
      return {
        dryRun: Boolean(dryRun),
        matchedMain: 0,
        matchedSubagents: 0,
        totalMatched: 0,
        totalBytes: 0,
        totalSizeLabel: '0 B',
        items: [],
        unparsedRowCount: 0,
      };
    }

    const headerMatch = trimmed.match(
      /^(?:Matched|Deleted|Removed)\s+(\d+)\s+main conversation(?:\(s\)|s)?(?:\s+and\s+(\d+)\s+subagent(?:\(s\)|s)?)?.*?\(([^)]+?)(?:\s+(?:on disk|freed))?\)/i
    );
    if (headerMatch) {
      headerMain = Number(headerMatch[1]);
      headerSubagents = headerMatch[2] ? Number(headerMatch[2]) : 0;
      totalSizeLabel = headerMatch[3].trim();
      totalBytes = parseHumanBytes(totalSizeLabel);
      sawRecognizedHeader = true;
      continue;
    }

    const subagentOnlyHeaderMatch = trimmed.match(
      /^(?:Matched|Deleted|Removed)\s+(\d+)\s+subagent(?:\(s\)|s)?.*?\(([^)]+?)(?:\s+(?:on disk|freed))?\)/i
    );
    if (subagentOnlyHeaderMatch) {
      headerMain = 0;
      headerSubagents = Number(subagentOnlyHeaderMatch[1]);
      totalSizeLabel = subagentOnlyHeaderMatch[2].trim();
      totalBytes = parseHumanBytes(totalSizeLabel);
      sawRecognizedHeader = true;
      continue;
    }

    const simpleHeaderMatch = trimmed.match(
      /^(?:Matched|Deleted|Removed)\s+(\d+)\s+conversation(?:\(s\)|s)?.*?\(([^)]+?)(?:\s+(?:on disk|freed))?\)/i
    );
    if (simpleHeaderMatch) {
      headerTotal = Number(simpleHeaderMatch[1]);
      totalSizeLabel = simpleHeaderMatch[2].trim();
      totalBytes = parseHumanBytes(totalSizeLabel);
      sawRecognizedHeader = true;
      continue;
    }

    if (/^ID\s+SIZE\s+MODIFIED\s+ROLE\s+TITLE$/i.test(trimmed)) {
      sawTableHeader = true;
      continue;
    }
    if (/^Dry run only/i.test(trimmed)) continue;

    // Strip tree drawing prefixes (e.g. `├─ `, `└─ `, `|- `, `\-- `) for subagent rows.
    const cleaned = rawLine.replace(/^\s*(?:[│├└─|+\-\\]+\s*)*/, '');
    const rowMatch = cleaned.match(
      /^([A-Za-z0-9][A-Za-z0-9_-]*)\s+(\d+(?:\.\d+)?\s*(?:B|Ki?B|Mi?B|Gi?B|Ti?B))\s+(\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?)\s+(main|subagent)\s+(.*?)\s*$/i
    );
    if (rowMatch) {
      const [, id, sizeLabel, modifiedAt, rawRole, title] = rowMatch;
      const role = rawRole.toLowerCase() === 'subagent' ? 'subagent' : 'main';
      if (role === 'main') currentMainId = id;
      items.push({
        id,
        sizeLabel: sizeLabel.trim(),
        sizeBytes: parseHumanBytes(sizeLabel),
        modifiedAt: modifiedAt.trim(),
        role,
        parentId: role === 'subagent' ? currentMainId : null,
        title: title.trim() || '(untitled)',
      });
    } else if (sawTableHeader) {
      unparsedRowCount += 1;
    }
  }

  if (!sawExplicitEmpty && !sawRecognizedHeader && items.length === 0) {
    throw new SyntaxError('Unrecognized output from `agy conversations clean`');
  }

  const parsedMain = items.filter((item) => item.role === 'main').length;
  const parsedSubagents = items.filter((item) => item.role === 'subagent').length;
  let matchedMain;
  let matchedSubagents;
  if (items.length > 0) {
    // Reconcile against parsed table rows so single-child or subagent-only
    // dry runs always carry exact main vs subagent counts.
    matchedMain = headerMain !== null ? Math.max(headerMain, parsedMain) : parsedMain;
    matchedSubagents = headerSubagents !== null ? Math.max(headerSubagents, parsedSubagents) : parsedSubagents;
  } else if (headerMain !== null) {
    matchedMain = headerMain;
    matchedSubagents = headerSubagents ?? 0;
  } else if (headerTotal !== null) {
    matchedMain = headerTotal;
    matchedSubagents = 0;
  } else {
    matchedMain = 0;
    matchedSubagents = 0;
  }

  const totalMatched = Math.max(
    matchedMain + matchedSubagents,
    headerTotal ?? 0,
    items.length
  );
  if (totalBytes === 0 && items.length > 0) {
    totalBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);
  }

  return {
    dryRun: Boolean(dryRun),
    matchedMain,
    matchedSubagents,
    totalMatched,
    totalBytes,
    totalSizeLabel,
    items,
    unparsedRowCount,
  };
};

export const parseConversationsCompactOutput = (stdout, { dryRun = true } = {}) => {
  const text = String(stdout ?? '');
  const lines = text.split(/\r?\n/);
  let matchedCount = null;
  let totalSizeLabel = '0 B';
  let totalBytes = 0;
  let skippedRecentCount = 0;
  let skippedRecentWindow = null;
  let backupDir = null;
  let compactedCount = null;
  let beforeBytes = 0;
  let beforeSizeLabel = null;
  let afterBytes = 0;
  let afterSizeLabel = null;
  let sawExplicitEmpty = false;
  let sawMatchedHeader = false;
  let sawCompactedSummary = false;
  let sawDryRunNotice = false;
  let inTable = false;
  let unparsedRowCount = 0;
  const items = [];
  const itemsById = new Map();
  const failedItems = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (/^No conversations to compact\.?$/i.test(trimmed)) {
      sawExplicitEmpty = true;
      inTable = false;
      continue;
    }

    const skippedMatch = trimmed.match(
      /^Skipping\s+(\d+)\s+conversation(?:\(s\)|s)?\s+modified\s+in\s+the\s+last\s+([^.]+)\.?$/i
    );
    if (skippedMatch) {
      skippedRecentCount = Number(skippedMatch[1]);
      skippedRecentWindow = skippedMatch[2].trim();
      inTable = false;
      continue;
    }

    const matchedMatch = trimmed.match(
      /^Matched\s+(\d+)\s+conversation(?:\(s\)|s)?\s+to\s+compact\s*\(([^)]+?)(?:\s+on disk)?\):?$/i
    );
    if (matchedMatch) {
      matchedCount = Number(matchedMatch[1]);
      totalSizeLabel = matchedMatch[2].trim();
      totalBytes = parseHumanBytes(totalSizeLabel);
      sawMatchedHeader = true;
      inTable = false;
      continue;
    }

    const backupDirMatch = trimmed.match(
      /^Originals are kept as backups in\s+(.+?)\s+until you delete them\.?$/i
    );
    if (backupDirMatch) {
      backupDir = backupDirMatch[1].trim() || null;
      inTable = false;
      continue;
    }

    if (/^ID\s+SIZE\s+MODIFIED\s+TITLE$/i.test(trimmed)) {
      inTable = true;
      continue;
    }

    if (/^Dry run only/i.test(trimmed)) {
      sawDryRunNotice = true;
      inTable = false;
      continue;
    }

    if (/^(?:Undo|Delete backups):\s+agy\s+conversations\s+compact\b/i.test(trimmed)) {
      inTable = false;
      continue;
    }

    const compactedSummaryMatch = trimmed.match(
      /^Compacted\s+(\d+)\s+conversation(?:\(s\)|s)?(?::\s*(\d+(?:\.\d+)?\s*(?:B|Ki?B|Mi?B|Gi?B|Ti?B|K|M|G|T))\s*->\s*(\d+(?:\.\d+)?\s*(?:B|Ki?B|Mi?B|Gi?B|Ti?B|K|M|G|T)))?/i
    );
    if (compactedSummaryMatch) {
      compactedCount = Number(compactedSummaryMatch[1]);
      if (compactedSummaryMatch[2] && compactedSummaryMatch[3]) {
        beforeSizeLabel = compactedSummaryMatch[2].trim();
        beforeBytes = parseHumanBytes(beforeSizeLabel);
        afterSizeLabel = compactedSummaryMatch[3].trim();
        afterBytes = parseHumanBytes(afterSizeLabel);
      }
      sawCompactedSummary = true;
      inTable = false;
      continue;
    }

    const failedRowMatch = trimmed.match(/^([A-Za-z0-9][A-Za-z0-9_-]*)\s+failed:\s*(.+)$/i);
    if (failedRowMatch) {
      inTable = false;
      failedItems.push({
        id: failedRowMatch[1],
        error: failedRowMatch[2].trim(),
      });
      continue;
    }

    const transitionRowMatch = trimmed.match(
      /^([A-Za-z0-9][A-Za-z0-9_-]*)\s+(\d+(?:\.\d+)?\s*(?:B|Ki?B|Mi?B|Gi?B|Ti?B|K|M|G|T))\s*->\s*(\d+(?:\.\d+)?\s*(?:B|Ki?B|Mi?B|Gi?B|Ti?B|K|M|G|T))$/i
    );
    if (transitionRowMatch) {
      inTable = false;
      const [, id, beforeLbl, afterLbl] = transitionRowMatch;
      const bBytes = parseHumanBytes(beforeLbl);
      const aBytes = parseHumanBytes(afterLbl);
      const saved = Math.max(0, bBytes - aBytes);
      const existing = itemsById.get(id);
      if (existing) {
        existing.beforeSizeLabel = beforeLbl.trim();
        existing.beforeBytes = bBytes;
        existing.afterSizeLabel = afterLbl.trim();
        existing.afterBytes = aBytes;
        existing.savedBytes = saved;
      } else {
        const entry = {
          id,
          sizeLabel: beforeLbl.trim(),
          sizeBytes: bBytes,
          beforeSizeLabel: beforeLbl.trim(),
          beforeBytes: bBytes,
          afterSizeLabel: afterLbl.trim(),
          afterBytes: aBytes,
          savedBytes: saved,
        };
        items.push(entry);
        itemsById.set(id, entry);
      }
      continue;
    }

    if (inTable) {
      const rowMatch = rawLine.match(
        /^\s*([A-Za-z0-9][A-Za-z0-9_-]*)\s+(\d+(?:\.\d+)?\s*(?:B|Ki?B|Mi?B|Gi?B|Ti?B|K|M|G|T))\s+(\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?)\s+(.*?)\s*$/i
      );
      if (rowMatch) {
        const [, id, sizeLabel, modifiedAt, title] = rowMatch;
        const entry = {
          id,
          sizeLabel: sizeLabel.trim(),
          sizeBytes: parseHumanBytes(sizeLabel),
          modifiedAt: modifiedAt.trim(),
          title: title.trim() || '(untitled)',
        };
        items.push(entry);
        itemsById.set(id, entry);
      } else {
        unparsedRowCount += 1;
      }
    }
  }

  if (!dryRun) {
    if (sawDryRunNotice || (!sawExplicitEmpty && !sawCompactedSummary)) {
      throw new SyntaxError('Unrecognized output from `agy conversations compact` (missing completion summary)');
    }
  } else if (!sawExplicitEmpty && !sawMatchedHeader && !sawCompactedSummary && items.length === 0) {
    throw new SyntaxError('Unrecognized output from `agy conversations compact`');
  }

  const totalMatched = sawExplicitEmpty
    ? 0
    : Math.max(matchedCount ?? 0, items.length);
  if (totalBytes === 0 && items.length > 0) {
    totalBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);
    totalSizeLabel = formatStorageBytes(totalBytes);
  }
  const savedBytes = beforeBytes > 0 ? Math.max(0, beforeBytes - afterBytes) : 0;

  return {
    mode: 'compact',
    dryRun: Boolean(dryRun),
    totalMatched,
    totalBytes,
    totalSizeLabel,
    items,
    unparsedRowCount,
    skippedRecentCount,
    skippedRecentWindow,
    backupDir,
    ...(dryRun
      ? {}
      : {
          compactedCount: sawExplicitEmpty ? 0 : compactedCount,
          beforeBytes,
          beforeSizeLabel,
          afterBytes,
          afterSizeLabel,
          savedBytes,
          savedSizeLabel: formatStorageBytes(savedBytes),
          failedItems,
        }),
  };
};

export const parseConversationsDeleteBackupsOutput = (stdout, { dryRun = true } = {}) => {
  const text = String(stdout ?? '');
  const lines = text.split(/\r?\n/);
  let sawExplicitEmpty = false;
  let sawDryRunNotice = false;
  let sawDeletedSummary = false;
  let deletedCount = null;
  let freedBytes = 0;
  let freedSizeLabel = null;
  let unparsedRowCount = 0;
  const items = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (/^No pre-compact backups found\.?$/i.test(trimmed)) {
      sawExplicitEmpty = true;
      continue;
    }
    if (/^Dry run only/i.test(trimmed)) {
      sawDryRunNotice = true;
      continue;
    }
    const deletedMatch = trimmed.match(
      /^Deleted\s+(\d+)\s+backup(?:\(s\)|s)?,\s*freed\s+(\d+(?:\.\d+)?\s*(?:B|Ki?B|Mi?B|Gi?B|Ti?B|K|M|G|T))\.?$/i
    );
    if (deletedMatch) {
      deletedCount = Number(deletedMatch[1]);
      freedSizeLabel = deletedMatch[2].trim();
      freedBytes = parseHumanBytes(freedSizeLabel);
      sawDeletedSummary = true;
      continue;
    }

    const rowMatch = rawLine.match(
      /^\s*([A-Za-z0-9][A-Za-z0-9_-]*)\s+(\d+(?:\.\d+)?\s*(?:B|Ki?B|Mi?B|Gi?B|Ti?B|K|M|G|T))\s*$/i
    );
    if (rowMatch) {
      const [, id, sizeLabel] = rowMatch;
      items.push({
        id,
        sizeLabel: sizeLabel.trim(),
        sizeBytes: parseHumanBytes(sizeLabel),
      });
    } else {
      unparsedRowCount += 1;
    }
  }

  if (!dryRun) {
    if (sawDryRunNotice || (!sawExplicitEmpty && !sawDeletedSummary)) {
      throw new SyntaxError(
        'Unrecognized output from `agy conversations compact --delete-backups` (missing completion summary)'
      );
    }
  } else if (!sawExplicitEmpty && !sawDeletedSummary && !sawDryRunNotice && items.length === 0) {
    throw new SyntaxError('Unrecognized output from `agy conversations compact --delete-backups`');
  }

  const totalMatched = sawExplicitEmpty ? 0 : Math.max(deletedCount ?? 0, items.length);
  const sumBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);
  const totalBytes = freedBytes > 0 ? freedBytes : sumBytes;
  const totalSizeLabel = freedSizeLabel || formatStorageBytes(totalBytes);

  return {
    mode: 'delete-backups',
    dryRun: Boolean(dryRun),
    totalMatched,
    totalBytes,
    totalSizeLabel,
    items,
    unparsedRowCount,
    ...(dryRun
      ? {}
      : {
          deletedCount: sawExplicitEmpty ? 0 : deletedCount,
          freedBytes: totalBytes,
          freedSizeLabel: totalSizeLabel,
        }),
  };
};

export const parseConversationsUndoOutput = (stdout, { dryRun = true } = {}) => {
  const text = String(stdout ?? '');
  const lines = text.split(/\r?\n/);
  let sawExplicitEmpty = false;
  let sawDryRunNotice = false;
  let sawRestoredSummary = false;
  let restoredCount = null;
  let unparsedRowCount = 0;
  const items = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (/^No pre-compact backups found\.?$/i.test(trimmed)) {
      sawExplicitEmpty = true;
      continue;
    }
    if (/^Dry run only/i.test(trimmed)) {
      sawDryRunNotice = true;
      continue;
    }
    const restoredMatch = trimmed.match(/^Restored\s+(\d+)\s+conversation(?:\(s\)|s)?\.?$/i);
    if (restoredMatch) {
      restoredCount = Number(restoredMatch[1]);
      sawRestoredSummary = true;
      continue;
    }

    const rowMatch = rawLine.match(
      /^\s*([A-Za-z0-9][A-Za-z0-9_-]*)\s+(\d+(?:\.\d+)?\s*(?:B|Ki?B|Mi?B|Gi?B|Ti?B|K|M|G|T))\s*$/i
    );
    if (rowMatch) {
      const [, id, sizeLabel] = rowMatch;
      items.push({
        id,
        sizeLabel: sizeLabel.trim(),
        sizeBytes: parseHumanBytes(sizeLabel),
      });
    } else {
      unparsedRowCount += 1;
    }
  }

  if (!dryRun) {
    if (sawDryRunNotice || (!sawExplicitEmpty && !sawRestoredSummary)) {
      throw new SyntaxError(
        'Unrecognized output from `agy conversations compact --undo` (missing completion summary)'
      );
    }
  } else if (!sawExplicitEmpty && !sawRestoredSummary && !sawDryRunNotice && items.length === 0) {
    throw new SyntaxError('Unrecognized output from `agy conversations compact --undo`');
  }

  const totalMatched = sawExplicitEmpty ? 0 : Math.max(restoredCount ?? 0, items.length);
  const totalBytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);
  const totalSizeLabel = formatStorageBytes(totalBytes);

  return {
    mode: 'undo',
    dryRun: Boolean(dryRun),
    totalMatched,
    totalBytes,
    totalSizeLabel,
    items,
    unparsedRowCount,
    ...(dryRun
      ? {}
      : {
          restoredCount: sawExplicitEmpty ? 0 : restoredCount,
        }),
  };
};

let cachedAgyVersion = null;
const resolveAgyBin = async (command) => {
  if (typeof command === 'string' && command.trim()) return command.trim();
  return resolveCommandPath('agy');
};

const cliEnv = () => ({
  ...process.env,
  FORCE_COLOR: '0',
  NO_COLOR: '1',
});

export const getAntigravityCliVersion = async ({
  execFile = execFileAsync,
  command = null,
  timeoutMs = 5_000,
  bypassCache = false,
  signal = undefined,
} = {}) => {
  const isDefaultRunner = execFile === execFileAsync && !command;
  if (
    isDefaultRunner &&
    !bypassCache &&
    cachedAgyVersion &&
    cachedAgyVersion.expiresAt > Date.now()
  ) {
    return {
      installed: cachedAgyVersion.installed,
      command: cachedAgyVersion.command,
      version: cachedAgyVersion.version,
    };
  }
  if (signal?.aborted) {
    return { installed: false, command: null, version: null };
  }
  const agyBin = await resolveAgyBin(command);
  if (!agyBin) {
    const result = { installed: false, command: null, version: null };
    if (isDefaultRunner) {
      cachedAgyVersion = { ...result, expiresAt: Date.now() + 10_000 };
    }
    return result;
  }
  if (signal?.aborted) {
    return { installed: false, command: agyBin, version: null };
  }
  try {
    const { stdout } = await execFile(agyBin, ['--version'], {
      timeout: timeoutMs,
      env: cliEnv(),
      maxBuffer: 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
    const version = extractSemverVersion(String(stdout ?? ''));
    const result = { installed: true, command: agyBin, version };
    if (isDefaultRunner) {
      cachedAgyVersion = { ...result, expiresAt: Date.now() + AGY_VERSION_CACHE_TTL_MS };
    }
    return result;
  } catch {
    return { installed: false, command: agyBin, version: null };
  }
};

export const listAntigravityConversations = async ({
  limit = 20,
  sort = 'size',
  timeoutMs = DEFAULT_CLI_TIMEOUT_MS,
  execFile = execFileAsync,
  command = null,
  signal = undefined,
} = {}) => {
  let args;
  try {
    args = buildConversationsListArgs({ limit, sort });
  } catch (error) {
    return {
      ok: false,
      supported: false,
      reason: 'invalid-args',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const cli = await getAntigravityCliVersion({ execFile, command, signal });
  if (!cli.installed || !cli.command) {
    return {
      ok: false,
      supported: false,
      reason: 'not-installed',
      version: null,
      error: 'Antigravity CLI (agy) is not installed.',
    };
  }
  if (!isAntigravityVersionAtLeast(cli.version, ANTIGRAVITY_CONVERSATIONS_MIN_VERSION)) {
    return {
      ok: false,
      supported: false,
      reason: 'unsupported-version',
      version: cli.version,
      error: `Antigravity ${cli.version ?? 'unknown'} does not support \`agy conversations\`. Update to ${ANTIGRAVITY_CONVERSATIONS_MIN_VERSION} or newer.`,
    };
  }

  try {
    const { stdout } = await execFile(cli.command, args, {
      timeout: timeoutMs,
      env: cliEnv(),
      maxBuffer: 8 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
    const parsed = parseConversationsListOutput(stdout);
    return {
      ok: true,
      supported: true,
      version: cli.version,
      supportsCompact: isAntigravityVersionAtLeast(cli.version, ANTIGRAVITY_COMPACT_MIN_VERSION),
      ...parsed,
    };
  } catch (error) {
    return {
      ok: false,
      supported: true,
      reason: error instanceof SyntaxError ? 'parse-error' : 'error',
      version: cli.version,
      error:
        (typeof error?.stderr === 'string' && error.stderr.trim()) ||
        (error instanceof Error ? error.message : String(error)),
    };
  }
};

export const cleanAntigravityConversations = async ({
  dryRun = true,
  olderThan,
  keepRecent,
  minSize,
  ids,
  timeoutMs = DEFAULT_CLEAN_TIMEOUT_MS,
  execFile = execFileAsync,
  command = null,
} = {}) => {
  let args;
  try {
    args = buildConversationsCleanArgs({ dryRun, olderThan, keepRecent, minSize, ids });
  } catch (error) {
    return {
      ok: false,
      supported: false,
      reason: 'invalid-args',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const cli = await getAntigravityCliVersion({ execFile, command });
  if (!cli.installed || !cli.command) {
    return {
      ok: false,
      supported: false,
      reason: 'not-installed',
      version: null,
      error: 'Antigravity CLI (agy) is not installed.',
    };
  }
  if (!isAntigravityVersionAtLeast(cli.version, ANTIGRAVITY_CONVERSATIONS_MIN_VERSION)) {
    return {
      ok: false,
      supported: false,
      reason: 'unsupported-version',
      version: cli.version,
      error: `Antigravity ${cli.version ?? 'unknown'} does not support \`agy conversations clean\`. Update to ${ANTIGRAVITY_CONVERSATIONS_MIN_VERSION} or newer.`,
    };
  }

  try {
    const { stdout } = await execFile(cli.command, args, {
      timeout: timeoutMs,
      env: cliEnv(),
      maxBuffer: 8 * 1024 * 1024,
    });
    const parsed = parseConversationsCleanOutput(stdout, { dryRun: dryRun !== false });
    return {
      ok: true,
      supported: true,
      version: cli.version,
      ...parsed,
    };
  } catch (error) {
    return {
      ok: false,
      supported: true,
      reason: error instanceof SyntaxError ? 'parse-error' : 'error',
      version: cli.version,
      error:
        (typeof error?.stderr === 'string' && error.stderr.trim()) ||
        (error instanceof Error ? error.message : String(error)),
    };
  }
};

export const compactAntigravityConversations = async ({
  mode = 'compact',
  dryRun = true,
  ids,
  timeoutMs,
  execFile = execFileAsync,
  command = null,
} = {}) => {
  let args;
  try {
    args = buildConversationsCompactArgs({ mode, dryRun, ids });
  } catch (error) {
    return {
      ok: false,
      supported: false,
      mode: VALID_COMPACT_MODES.has(mode) ? mode : undefined,
      reason: 'invalid-args',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const cli = await getAntigravityCliVersion({ execFile, command });
  if (!cli.installed || !cli.command) {
    return {
      ok: false,
      supported: false,
      mode,
      reason: 'not-installed',
      version: null,
      error: 'Antigravity CLI (agy) is not installed.',
    };
  }
  if (!isAntigravityVersionAtLeast(cli.version, ANTIGRAVITY_COMPACT_MIN_VERSION)) {
    return {
      ok: false,
      supported: false,
      mode,
      reason: 'unsupported-version',
      version: cli.version,
      error: `Antigravity ${cli.version ?? 'unknown'} does not support \`agy conversations compact\`. Update to ${ANTIGRAVITY_COMPACT_MIN_VERSION} or newer.`,
    };
  }

  const effectiveTimeout =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : mode === 'compact' && dryRun === false
        ? DEFAULT_COMPACT_TIMEOUT_MS
        : DEFAULT_CLEAN_TIMEOUT_MS;

  const parseForMode = (stdout) => {
    const isDryRun = dryRun !== false;
    if (mode === 'delete-backups') {
      return parseConversationsDeleteBackupsOutput(stdout, { dryRun: isDryRun });
    }
    if (mode === 'undo') {
      return parseConversationsUndoOutput(stdout, { dryRun: isDryRun });
    }
    return parseConversationsCompactOutput(stdout, { dryRun: isDryRun });
  };

  try {
    const { stdout } = await execFile(cli.command, args, {
      timeout: effectiveTimeout,
      env: cliEnv(),
      maxBuffer: 8 * 1024 * 1024,
    });
    const parsed = parseForMode(stdout);
    return {
      ok: true,
      supported: true,
      version: cli.version,
      ...parsed,
    };
  } catch (error) {
    let partial = null;
    if (
      !(error instanceof SyntaxError) &&
      mode === 'compact' &&
      dryRun === false &&
      typeof error?.stdout === 'string' &&
      error.stdout.trim()
    ) {
      try {
        partial = parseConversationsCompactOutput(error.stdout, { dryRun: false });
      } catch {}
    }
    const stderrText = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
    const firstFailure = partial?.failedItems?.[0];
    const baseError =
      stderrText ||
      (error instanceof Error ? error.message : String(error));
    const detailedError =
      firstFailure && !baseError.includes(firstFailure.error)
        ? `${baseError} (${firstFailure.id}: ${firstFailure.error})`
        : baseError;

    return {
      ok: false,
      supported: true,
      mode,
      reason: error instanceof SyntaxError ? 'parse-error' : 'error',
      version: cli.version,
      error: detailedError,
      ...(partial
        ? {
            compactedCount: partial.compactedCount,
            failedItems: partial.failedItems,
          }
        : {}),
    };
  }
};

/**
 * Strictly scoped argv builder for single-thread Antigravity deletion.
 * Accepts ONLY a single validated, non-empty, non-flag session ID and NEVER
 * emits filter flags (`--older-than`, `--min-size`, `--keep-recent`).
 */
export const buildSingleConversationCleanArgs = (sessionId) => {
  if (typeof sessionId !== 'string' || !isFullSafeConversationId(sessionId)) {
    throw new Error('Invalid Antigravity session id');
  }
  return ['conversations', 'clean', '--yes', '--', sessionId];
};

export const buildSingleConversationCleanDryRunArgs = (sessionId) => {
  if (typeof sessionId !== 'string' || !isFullSafeConversationId(sessionId)) {
    throw new Error('Invalid Antigravity session id');
  }
  return ['conversations', 'clean', '--dry-run', '--', sessionId];
};

const isNotFoundCleanError = (message) =>
  /conversation\s+["']?[^"'\s]+["']?\s+not\s+found/i.test(String(message ?? '')) ||
  /no\s+conversations?\s+matched/i.test(String(message ?? ''));

const alreadyRemovedSingleCleanResult = (version) => ({
  ok: true,
  supported: true,
  alreadyRemoved: true,
  version,
  dryRun: false,
  matchedMain: 0,
  matchedSubagents: 0,
  totalMatched: 0,
  totalBytes: 0,
  totalSizeLabel: '0 B',
  items: [],
});

/**
 * Strictly scoped single-thread Antigravity conversation deletion for
 * thread-delete sync. Enforces:
 * - Strict single sessionId validation (rejects flags, empty, whitespace,
 *   traversal, metacharacters, truncated IDs, or non-strings).
 * - Never passes `--older-than`, `--min-size`, or `--keep-recent`.
 * - Refuses to delete if `remainingSessionIds` still references `sessionId`.
 * - Reserves and evicts any active warm ACP session for `sessionId` (failing
 *   closed if teardown fails or another live owner holds the session).
 * - Runs `agy conversations clean --dry-run -- <sessionId>` FIRST and requires
 *   an exact, verifiable single-ID match (`totalMatched === 1` and parsed IDs
 *   === `[sessionId]`) before invoking `--yes` (fail-closed on subagent
 *   cascades or truncated/unverifiable output).
 * - Handles missing `agy`, older versions, or already-removed sessions cleanly.
 */
export const deleteSingleAntigravityConversation = async ({
  sessionId,
  remainingSessionIds = [],
  closeWarmSession = null,
  withCleanupReservation = null,
  timeoutMs = DEFAULT_CLEAN_TIMEOUT_MS,
  execFile = execFileAsync,
  command = null,
} = {}) => {
  let dryRunArgs;
  let yesArgs;
  try {
    dryRunArgs = buildSingleConversationCleanDryRunArgs(sessionId);
    yesArgs = buildSingleConversationCleanArgs(sessionId);
  } catch (error) {
    return {
      ok: false,
      supported: false,
      reason: 'invalid-session-id',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (!Array.isArray(remainingSessionIds) || !remainingSessionIds.every((id) => typeof id === 'string')) {
    return {
      ok: false,
      supported: false,
      reason: 'invalid-args',
      error: 'Invalid remainingSessionIds: expected an array of session IDs.',
    };
  }

  if (remainingSessionIds.includes(sessionId)) {
    return {
      ok: false,
      skipped: true,
      supported: true,
      reason: 'shared-session',
      error: 'Another active thread still uses this Antigravity conversation.',
    };
  }

  const cli = await getAntigravityCliVersion({ execFile, command });
  if (!cli.installed || !cli.command) {
    return {
      ok: false,
      supported: false,
      reason: 'not-installed',
      version: null,
      error: 'Antigravity CLI (agy) is not installed.',
    };
  }
  if (!isAntigravityVersionAtLeast(cli.version, ANTIGRAVITY_CONVERSATIONS_MIN_VERSION)) {
    return {
      ok: false,
      supported: false,
      reason: 'unsupported-version',
      version: cli.version,
      error: `Antigravity ${cli.version ?? 'unknown'} does not support \`agy conversations clean\`. Update to ${ANTIGRAVITY_CONVERSATIONS_MIN_VERSION} or newer.`,
    };
  }

  const runDryRunAndDelete = async () => {
    let preview;
    try {
      const { stdout: dryRunStdout } = await execFile(cli.command, dryRunArgs, {
        timeout: timeoutMs,
        env: cliEnv(),
        maxBuffer: 8 * 1024 * 1024,
      });
      preview = parseConversationsCleanOutput(dryRunStdout, { dryRun: true });
    } catch (error) {
      const detail =
        (typeof error?.stderr === 'string' && error.stderr.trim()) ||
        (typeof error?.stdout === 'string' && error.stdout.trim()) ||
        (error instanceof Error ? error.message : String(error));
      if (isNotFoundCleanError(detail)) {
        return alreadyRemovedSingleCleanResult(cli.version);
      }
      return {
        ok: false,
        supported: true,
        reason: error instanceof SyntaxError ? 'parse-error' : 'error',
        version: cli.version,
        error: detail,
      };
    }

    if (preview.totalMatched === 0) {
      return alreadyRemovedSingleCleanResult(cli.version);
    }

    const previewItems = Array.isArray(preview.items) ? preview.items : [];
    const hasCascade =
      preview.totalMatched > 1 ||
      previewItems.length > 1 ||
      (preview.matchedMain > 0 && preview.matchedSubagents > 0);
    if (hasCascade) {
      return {
        ok: false,
        supported: true,
        reason: 'cascade-blocked',
        version: cli.version,
        error:
          'Refused to delete this Antigravity conversation because cleanup would also delete additional or subagent conversations.',
      };
    }

    const exactSingleMatch =
      preview.totalMatched === 1 &&
      preview.unparsedRowCount === 0 &&
      previewItems.length === 1 &&
      isFullSafeConversationId(previewItems[0]?.id) &&
      previewItems[0].id === sessionId;
    if (!exactSingleMatch) {
      return {
        ok: false,
        supported: true,
        reason: 'unverified-target',
        version: cli.version,
        error:
          'Refused to delete Antigravity conversation because dry-run preview did not verify an exact single-ID match.',
      };
    }

    try {
      const { stdout } = await execFile(cli.command, yesArgs, {
        timeout: timeoutMs,
        env: cliEnv(),
        maxBuffer: 8 * 1024 * 1024,
      });
      const parsed = parseConversationsCleanOutput(stdout, { dryRun: false });
      return {
        ok: true,
        supported: true,
        alreadyRemoved: parsed.totalMatched === 0,
        version: cli.version,
        ...parsed,
      };
    } catch (error) {
      const detail =
        (typeof error?.stderr === 'string' && error.stderr.trim()) ||
        (typeof error?.stdout === 'string' && error.stdout.trim()) ||
        (error instanceof Error ? error.message : String(error));
      if (isNotFoundCleanError(detail)) {
        return alreadyRemovedSingleCleanResult(cli.version);
      }
      return {
        ok: false,
        supported: true,
        reason: error instanceof SyntaxError ? 'parse-error' : 'error',
        version: cli.version,
        error: detail,
      };
    }
  };

  if (typeof withCleanupReservation === 'function') {
    try {
      return await withCleanupReservation(sessionId, runDryRunAndDelete);
    } catch (error) {
      const code = error?.code;
      return {
        ok: false,
        supported: true,
        reason:
          code === 'SESSION_ACTIVE' || code === 'CLEANUP_IN_PROGRESS'
            ? 'session-active'
            : 'teardown-failed',
        version: cli.version,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (typeof closeWarmSession === 'function') {
    try {
      await Promise.resolve(closeWarmSession(sessionId));
    } catch (error) {
      return {
        ok: false,
        supported: true,
        reason: 'teardown-failed',
        version: cli.version,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return await runDryRunAndDelete();
};

/**
 * Main-process cleanup preview token store for Settings UI IPC.
 * Dry-run previews mint a short-lived token bound to the exact full conversation
 * IDs matched; destructive cleanup requires that token, re-verifies the exact
 * cascade set has not grown since preview, and deletes ONLY those exact IDs
 * (never re-evaluating age/size filters at delete time).
 */
export const createAntigravityCleanupController = ({
  cleanFn = cleanAntigravityConversations,
  previewTtlMs = 5 * 60_000,
  maxPreviews = 20,
  nowFn = () => Date.now(),
  withMutationLock = (fn) => fn(),
  withSessionReservation = null,
  onMutated = null,
} = {}) => {
  const previews = new Map();
  let mutationEpoch = 0;

  const invalidatePreviews = () => {
    mutationEpoch += 1;
    previews.clear();
  };

  const pruneExpired = (now) => {
    for (const [token, entry] of previews) {
      if (entry.expiresAt <= now) previews.delete(token);
    }
    while (previews.size > maxPreviews) {
      const oldest = previews.keys().next().value;
      if (oldest === undefined) break;
      previews.delete(oldest);
    }
  };

  const handleClean = async (input = {}) => {
    const dryRun = input?.dryRun !== false;
    const now = nowFn();
    pruneExpired(now);

    if (dryRun) {
      if (input?.ids !== undefined && !Array.isArray(input.ids)) {
        return {
          ok: false,
          supported: false,
          reason: 'invalid-args',
          error: 'Invalid ids: expected an array of conversation IDs',
        };
      }
      const previewEpoch = mutationEpoch;
      const result = await cleanFn({
        dryRun: true,
        olderThan: input?.olderThan,
        keepRecent: input?.keepRecent,
        minSize: input?.minSize,
        ids: input?.ids,
      });
      if (!result?.ok) return result;
      if (result.totalMatched === 0) {
        return { ...result, previewToken: null };
      }

      const items = Array.isArray(result.items) ? result.items : [];
      const uniqueAllIds = [...new Set(items.map((item) => item?.id))];
      const validItems =
        (result.unparsedRowCount ?? 0) === 0 &&
        items.length > 0 &&
        items.length === uniqueAllIds.length &&
        uniqueAllIds.length === result.totalMatched &&
        uniqueAllIds.every((id) => isFullSafeConversationId(id));
      if (!validItems) {
        return {
          ok: false,
          supported: true,
          reason: 'parse-error',
          version: result.version ?? null,
          error: 'Cleanup preview could not verify exact conversation IDs. Delete aborted.',
        };
      }
      const mainIds = items.filter((item) => item.role === 'main').map((item) => item.id);
      const targetIds = mainIds.length > 0 ? mainIds : uniqueAllIds;
      const previewToken = crypto.randomUUID();
      const mintedAt = nowFn();
      previews.set(previewToken, {
        targetIds: [...new Set(targetIds)],
        allIds: new Set(uniqueAllIds),
        createdEpoch: previewEpoch,
        createdAt: mintedAt,
        expiresAt: mintedAt + previewTtlMs,
      });
      pruneExpired(mintedAt);
      return { ...result, previewToken };
    }

    // Destructive delete: MUST present a valid, unexpired previewToken.
    const token = typeof input?.previewToken === 'string' ? input.previewToken.trim() : '';
    if (!token) {
      return {
        ok: false,
        supported: true,
        reason: 'preview-expired',
        error: 'A confirmed cleanup preview is required before deleting conversations.',
      };
    }
    const stored = previews.get(token);
    if (!stored || stored.expiresAt <= now) {
      previews.delete(token);
      return {
        ok: false,
        supported: true,
        reason: 'preview-expired',
        error: 'Cleanup preview expired. Preview cleanup again before deleting.',
      };
    }

    // Consume token immediately so it cannot be replayed concurrently.
    previews.delete(token);

    return await withMutationLock(async () => {
      if (stored.expiresAt <= nowFn()) {
        return {
          ok: false,
          supported: true,
          reason: 'preview-expired',
          error: 'Cleanup preview expired. Preview cleanup again before deleting.',
        };
      }
      if (stored.createdEpoch !== mutationEpoch) {
        return {
          ok: false,
          supported: true,
          reason: 'preview-stale',
          error: 'Storage changed since preview. Please preview cleanup again.',
        };
      }

      // Re-verify via dry-run on the exact previewed IDs that the cascade set
      // parses completely and has not expanded beyond what the user confirmed.
      const verify = await cleanFn({ dryRun: true, ids: stored.targetIds });
      if (!verify?.ok) return verify;
      const verifyItems = Array.isArray(verify.items) ? verify.items : [];
      const verifyUniqueIds = [...new Set(verifyItems.map((item) => item?.id))];
      const verifyComplete =
        (verify.unparsedRowCount ?? 0) === 0 &&
        verifyItems.length === verifyUniqueIds.length &&
        verifyUniqueIds.length === verify.totalMatched &&
        verifyUniqueIds.every((id) => isFullSafeConversationId(id));
      if (!verifyComplete) {
        return {
          ok: false,
          supported: true,
          reason: 'parse-error',
          version: verify.version ?? null,
          error: 'Cleanup re-verification could not verify exact conversation IDs. Delete aborted.',
        };
      }
      const unexpected = verifyUniqueIds.some((id) => !stored.allIds.has(id));
      if (unexpected) {
        return {
          ok: false,
          supported: true,
          reason: 'preview-stale',
          version: verify.version ?? null,
          error: 'Matched conversations changed since preview. Please preview cleanup again.',
        };
      }
      if (verify.totalMatched === 0) {
        return { ...verify, dryRun: false };
      }

      if (stored.expiresAt <= nowFn()) {
        return {
          ok: false,
          supported: true,
          reason: 'preview-expired',
          version: verify.version ?? null,
          error: 'Cleanup preview expired. Preview cleanup again before deleting.',
        };
      }

      const runClean = async () => {
        try {
          return await cleanFn({ dryRun: false, ids: stored.targetIds });
        } finally {
          invalidatePreviews();
          onMutated?.();
        }
      };

      if (typeof withSessionReservation === 'function') {
        try {
          return await withSessionReservation(verifyUniqueIds, runClean);
        } catch (error) {
          const code = error?.code;
          return {
            ok: false,
            supported: true,
            reason:
              code === 'SESSION_ACTIVE' || code === 'CLEANUP_IN_PROGRESS'
                ? 'session-active'
                : 'teardown-failed',
            version: verify.version ?? null,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }

      return await runClean();
    });
  };

  return { handleClean, invalidatePreviews };
};

/**
 * Main-process preview-token controller for `agy conversations compact`
 * (compact, undo/restore, and delete-backups).
 * Every mutating operation (`dryRun: false`) requires a short-lived single-use
 * previewToken minted by a dry-run of the SAME mode, re-verifies exact IDs and
 * CLI-reported sizes before executing under `withMutationLock`, and optionally
 * reserves/evicts idle warm ACP sessions via `withSessionReservation` for
 * `compact` and `undo`.
 */
export const createAntigravityCompactController = ({
  compactFn = compactAntigravityConversations,
  previewTtlMs = 5 * 60_000,
  maxPreviews = 20,
  nowFn = () => Date.now(),
  withMutationLock = (fn) => fn(),
  withSessionReservation = null,
  onMutated = null,
} = {}) => {
  const previews = new Map();
  let mutationEpoch = 0;

  const invalidatePreviews = () => {
    mutationEpoch += 1;
    previews.clear();
  };

  const pruneExpired = (now) => {
    for (const [token, entry] of previews) {
      if (entry.expiresAt <= now) previews.delete(token);
    }
    while (previews.size > maxPreviews) {
      const oldest = previews.keys().next().value;
      if (oldest === undefined) break;
      previews.delete(oldest);
    }
  };

  const handleCompact = async (input = {}) => {
    const mode = input?.mode === undefined ? 'compact' : input.mode;
    if (!VALID_COMPACT_MODES.has(mode)) {
      return {
        ok: false,
        supported: false,
        reason: 'invalid-args',
        error: 'Invalid compact mode: expected "compact", "undo", or "delete-backups".',
      };
    }

    const dryRun = input?.dryRun !== false;
    const now = nowFn();
    pruneExpired(now);

    if (dryRun) {
      let requestedIds;
      if (input?.ids !== undefined && input?.ids !== null) {
        if (!Array.isArray(input.ids)) {
          return {
            ok: false,
            supported: false,
            mode,
            reason: 'invalid-args',
            error: 'Invalid ids: expected an array of conversation IDs.',
          };
        }
        requestedIds = [];
        for (const rawId of input.ids) {
          if (!isFullSafeConversationId(rawId)) {
            return {
              ok: false,
              supported: false,
              mode,
              reason: 'invalid-args',
              error: `Invalid conversation id: ${String(rawId)}`,
            };
          }
          if (!requestedIds.includes(rawId)) requestedIds.push(rawId);
        }
      }
      if (mode === 'undo' && (!requestedIds || requestedIds.length === 0)) {
        return {
          ok: false,
          supported: false,
          mode,
          reason: 'invalid-args',
          error: 'Undo requires at least one conversation ID.',
        };
      }

      const previewEpoch = mutationEpoch;
      const result = await compactFn({
        mode,
        dryRun: true,
        ids: requestedIds,
      });
      if (!result?.ok) return result;
      if (result.totalMatched === 0) {
        return { ...result, previewToken: null };
      }

      const items = Array.isArray(result.items) ? result.items : [];
      const uniqueIds = [...new Set(items.map((item) => item?.id))];
      const requestedSet = requestedIds && requestedIds.length > 0 ? new Set(requestedIds) : null;
      const validItems =
        items.length > 0 &&
        (result.unparsedRowCount ?? 0) === 0 &&
        items.length === uniqueIds.length &&
        uniqueIds.length === result.totalMatched &&
        uniqueIds.every((id) => isFullSafeConversationId(id)) &&
        (!requestedSet || uniqueIds.every((id) => requestedSet.has(id)));
      if (!validItems) {
        return {
          ok: false,
          supported: true,
          mode,
          reason: 'parse-error',
          version: result.version ?? null,
          error: 'Preview could not verify exact conversation IDs. Operation aborted.',
        };
      }

      const itemSizesById = new Map(
        items.map((item) => [
          item.id,
          {
            sizeBytes: item.sizeBytes,
            sizeLabel: item.sizeLabel ?? null,
          },
        ])
      );
      const previewToken = crypto.randomUUID();
      const mintedAt = nowFn();
      previews.set(previewToken, {
        mode,
        targetIds: uniqueIds,
        allIds: new Set(uniqueIds),
        totalBytes: result.totalBytes,
        totalSizeLabel: result.totalSizeLabel ?? null,
        itemSizesById,
        createdEpoch: previewEpoch,
        createdAt: mintedAt,
        expiresAt: mintedAt + previewTtlMs,
      });
      pruneExpired(mintedAt);
      return { ...result, previewToken };
    }

    // Mutating operation: MUST present a valid, unexpired previewToken for the SAME mode.
    const token = typeof input?.previewToken === 'string' ? input.previewToken.trim() : '';
    if (!token) {
      return {
        ok: false,
        supported: true,
        mode,
        reason: 'preview-expired',
        error: 'A confirmed dry-run preview is required before running this operation.',
      };
    }
    const stored = previews.get(token);
    if (!stored || stored.expiresAt <= now) {
      previews.delete(token);
      return {
        ok: false,
        supported: true,
        mode,
        reason: 'preview-expired',
        error: 'Preview expired. Run a fresh preview before continuing.',
      };
    }
    if (stored.mode !== mode) {
      return {
        ok: false,
        supported: true,
        mode,
        reason: 'preview-mismatch',
        error: 'Preview token does not match the requested operation. Run a fresh preview.',
      };
    }

    // Consume token immediately so it cannot be replayed concurrently.
    previews.delete(token);

    return await withMutationLock(async () => {
      if (stored.expiresAt <= nowFn()) {
        return {
          ok: false,
          supported: true,
          mode,
          reason: 'preview-expired',
          error: 'Preview expired. Run a fresh preview before continuing.',
        };
      }
      if (stored.createdEpoch !== mutationEpoch) {
        return {
          ok: false,
          supported: true,
          mode,
          reason: 'preview-stale',
          error: 'Storage changed since preview. Please preview again.',
        };
      }

      const verify = await compactFn({ mode, dryRun: true, ids: stored.targetIds });
      if (!verify?.ok) return verify;
      const verifyItems = Array.isArray(verify.items) ? verify.items : [];
      const verifyUniqueIds = [...new Set(verifyItems.map((item) => item?.id))];
      const verifyComplete =
        (verify.unparsedRowCount ?? 0) === 0 &&
        verifyItems.length === verifyUniqueIds.length &&
        verifyUniqueIds.length === verify.totalMatched &&
        verifyUniqueIds.every((id) => isFullSafeConversationId(id));
      if (!verifyComplete) {
        return {
          ok: false,
          supported: true,
          mode,
          reason: 'parse-error',
          version: verify.version ?? null,
          error: 'Re-verification could not verify exact conversation IDs. Operation aborted.',
        };
      }

      const sameIdSet =
        verifyUniqueIds.length === stored.allIds.size &&
        verifyUniqueIds.every((id) => stored.allIds.has(id));
      const sameTotalSize =
        verify.totalBytes === stored.totalBytes &&
        (stored.totalSizeLabel == null ||
          verify.totalSizeLabel == null ||
          verify.totalSizeLabel === stored.totalSizeLabel);
      const sameItemSizes = verifyItems.every((item) => {
        const expected = stored.itemSizesById.get(item.id);
        if (!expected) return false;
        return (
          item.sizeBytes === expected.sizeBytes &&
          (expected.sizeLabel == null ||
            item.sizeLabel == null ||
            item.sizeLabel === expected.sizeLabel)
        );
      });
      if (!sameIdSet || !sameTotalSize || !sameItemSizes) {
        return {
          ok: false,
          supported: true,
          mode,
          reason: 'preview-stale',
          version: verify.version ?? null,
          error: 'Matched conversations changed since preview. Please preview again.',
        };
      }

      if (stored.expiresAt <= nowFn()) {
        return {
          ok: false,
          supported: true,
          mode,
          reason: 'preview-expired',
          version: verify.version ?? null,
          error: 'Preview expired. Run a fresh preview before continuing.',
        };
      }

      const runMutation = async () => {
        try {
          return await compactFn({ mode, dryRun: false, ids: verifyUniqueIds });
        } finally {
          invalidatePreviews();
          onMutated?.();
        }
      };

      if ((mode === 'compact' || mode === 'undo') && typeof withSessionReservation === 'function') {
        try {
          return await withSessionReservation(verifyUniqueIds, runMutation);
        } catch (error) {
          const code = error?.code;
          return {
            ok: false,
            supported: true,
            mode,
            reason:
              code === 'SESSION_ACTIVE' || code === 'CLEANUP_IN_PROGRESS'
                ? 'session-active'
                : 'teardown-failed',
            version: verify.version ?? null,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }

      return await runMutation();
    });
  };

  return { handleCompact, invalidatePreviews };
};

export const antigravityCliHome = () => path.join(os.homedir(), '.gemini', 'antigravity-cli');

const isSafeSegment = (segment) =>
  typeof segment === 'string' &&
  segment.length > 0 &&
  segment !== '.' &&
  segment !== '..' &&
  !segment.includes('/') &&
  !segment.includes('\\') &&
  !segment.includes('\0');

/**
 * Minimal protobuf wire reader that extracts all length-delimited (wire type 2)
 * fields as a Map<fieldNumber, Uint8Array[]>. Safely skips varint/fixed fields
 * and stops on truncated or malformed input without throwing.
 */
export const protoFields = (input) => {
  const fields = new Map();
  if (!input) return fields;
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let offset = 0;

  const readVarint = () => {
    let result = 0;
    let multiplier = 1;
    let count = 0;
    while (offset < bytes.length && count < 10) {
      const byte = bytes[offset++];
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) return result;
      multiplier *= 128;
      count += 1;
    }
    return null;
  };

  while (offset < bytes.length) {
    const tag = readVarint();
    if (tag === null || tag <= 0) break;
    const wireType = tag & 7;
    const fieldNumber = Math.floor(tag / 8);
    if (fieldNumber <= 0) break;

    if (wireType === 0) {
      if (readVarint() === null) break;
    } else if (wireType === 1) {
      if (offset + 8 > bytes.length) break;
      offset += 8;
    } else if (wireType === 2) {
      const length = readVarint();
      if (length === null || length < 0 || offset + length > bytes.length) break;
      const slice = bytes.subarray(offset, offset + length);
      offset += length;
      let list = fields.get(fieldNumber);
      if (!list) {
        list = [];
        fields.set(fieldNumber, list);
      }
      list.push(slice);
    } else if (wireType === 5) {
      if (offset + 4 > bytes.length) break;
      offset += 4;
    } else {
      break;
    }
  }

  return fields;
};

const utf8Decoder = new TextDecoder();

const workspaceUriToPath = (raw) => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      try {
        return decodeURIComponent(trimmed.replace(/^file:\/\//i, ''));
      } catch {
        return null;
      }
    }
  }
  return trimmed;
};

/** Decodes `trajectory_metadata_blob` bytes into `{ sessionId, workspaceUris, workspacePaths }`. */
export const decodeTrajectoryMetadata = (bytes) => {
  const fields = protoFields(bytes);
  const sessionBytes = fields.get(TRAJECTORY_SESSION_ID)?.[0];
  const sessionId = sessionBytes ? utf8Decoder.decode(sessionBytes).trim() || null : null;

  const uriSet = new Set();
  for (const wsBytes of fields.get(TRAJECTORY_WORKSPACES) ?? []) {
    const wsFields = protoFields(wsBytes);
    for (const uriBytes of wsFields.get(WORKSPACE_URI) ?? []) {
      const uri = utf8Decoder.decode(uriBytes).trim();
      if (uri) uriSet.add(uri);
    }
  }
  for (const uriBytes of fields.get(TRAJECTORY_WORKSPACE_URIS) ?? []) {
    const uri = utf8Decoder.decode(uriBytes).trim();
    if (uri) uriSet.add(uri);
  }

  const workspaceUris = [...uriSet];
  const workspacePaths = workspaceUris.map(workspaceUriToPath).filter(Boolean);
  return { sessionId, workspaceUris, workspacePaths };
};

// Canonicalizes an existing OR deleted path by resolving the deepest existing
// ancestor with `realpathSync` and appending the missing relative suffix.
const canonicalizePath = (targetPath) => {
  const resolved = path.resolve(targetPath);
  let ancestor = resolved;
  while (true) {
    try {
      const realAncestor = fs.realpathSync(ancestor);
      const suffix = path.relative(ancestor, resolved);
      return suffix ? path.resolve(realAncestor, suffix) : realAncestor;
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return resolved;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return resolved;
      ancestor = parent;
    }
  }
};

const normalizeForCompare = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);

const samePath = (a, b) => normalizeForCompare(canonicalizePath(a)) === normalizeForCompare(canonicalizePath(b));

const resolveSafeCliHome = (cliHome) => {
  if (cliHome) {
    try {
      const stat = fs.lstatSync(cliHome);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
      return fs.realpathSync(cliHome);
    } catch {
      return null;
    }
  }
  let realHome;
  try {
    realHome = fs.realpathSync(os.homedir());
  } catch {
    return null;
  }
  let current = realHome;
  for (const segment of ['.gemini', 'antigravity-cli']) {
    current = path.join(current, segment);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  try {
    const realTarget = fs.realpathSync(current);
    return realTarget === current ? realTarget : null;
  } catch {
    return null;
  }
};

const resolveSafeManagedPath = (realCliHome, segments, expectedType) => {
  if (!realCliHome) return null;
  let current = realCliHome;
  let stat = null;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!isSafeSegment(segment)) return null;
    current = path.join(current, segment);
    try {
      stat = fs.lstatSync(current);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    const isLeaf = index === segments.length - 1;
    if (isLeaf) {
      if (expectedType === 'file' && !stat.isFile()) return null;
      if (expectedType === 'dir' && !stat.isDirectory()) return null;
    } else if (!stat.isDirectory()) {
      return null;
    }
  }
  try {
    const realTarget = fs.realpathSync(current);
    return realTarget === current ? { path: realTarget, stat } : null;
  } catch {
    return null;
  }
};

let sqliteModule;
const loadSqlite = async () => {
  if (sqliteModule === undefined) {
    try {
      sqliteModule = await import('node:sqlite');
    } catch {
      sqliteModule = null;
    }
  }
  return sqliteModule;
};

const extractWorkspacePathsFromMetaJson = (parsed) => {
  if (!parsed || typeof parsed !== 'object') return [];
  const raw = [];
  const push = (value) => {
    if (typeof value === 'string' && value.trim()) raw.push(value.trim());
  };
  push(parsed.cwd);
  push(parsed.workspace);
  push(parsed.workspaceUri);
  push(parsed.workspace_uri);
  push(parsed.workspacePath);
  push(parsed.workspace_path);
  for (const key of ['workspaceUris', 'workspace_uris', 'workspacePaths', 'workspace_paths']) {
    if (Array.isArray(parsed[key])) {
      for (const item of parsed[key]) push(item);
    }
  }
  if (Array.isArray(parsed.workspaces)) {
    for (const item of parsed.workspaces) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object') {
        push(item.uri);
        push(item.workspaceUri);
        push(item.workspace_uri);
        push(item.path);
        push(item.workspacePath);
        push(item.workspace_path);
        push(item.cwd);
      }
    }
  }
  return raw.map(workspaceUriToPath).filter(Boolean);
};

const resolveSafeCliHomeAsync = async (cliHome) => {
  if (cliHome) {
    try {
      const stat = await fsPromises.lstat(cliHome);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
      return await fsPromises.realpath(cliHome);
    } catch {
      return null;
    }
  }
  let realHome;
  try {
    realHome = await fsPromises.realpath(os.homedir());
  } catch {
    return null;
  }
  let current = realHome;
  for (const segment of ['.gemini', 'antigravity-cli']) {
    current = path.join(current, segment);
    try {
      const stat = await fsPromises.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  try {
    const realTarget = await fsPromises.realpath(current);
    return realTarget === current ? realTarget : null;
  } catch {
    return null;
  }
};

const resolveSafeManagedPathAsync = async (realCliHome, segments, expectedType) => {
  if (!realCliHome) return null;
  let current = realCliHome;
  let stat = null;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!isSafeSegment(segment)) return null;
    current = path.join(current, segment);
    try {
      stat = await fsPromises.lstat(current);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    const isLeaf = index === segments.length - 1;
    if (isLeaf) {
      if (expectedType === 'file' && !stat.isFile()) return null;
      if (expectedType === 'dir' && !stat.isDirectory()) return null;
    } else if (!stat.isDirectory()) {
      return null;
    }
  }
  try {
    const realTarget = await fsPromises.realpath(current);
    return realTarget === current ? { path: realTarget, stat } : null;
  } catch {
    return null;
  }
};

const readSessionWorkspacesFromMetaAsync = async (realCliHome, sessionId) => {
  const resolved = await resolveSafeManagedPathAsync(realCliHome, ['conversations', `${sessionId}.meta`], 'file');
  if (!resolved || resolved.stat.size > META_MAX_BYTES) return [];
  let bytes;
  try {
    bytes = await fsPromises.readFile(resolved.path);
  } catch {
    return [];
  }
  const text = bytes.toString('utf8').trim();
  if (text.startsWith('{')) {
    try {
      return extractWorkspacePathsFromMetaJson(JSON.parse(text));
    } catch {}
  }
  return decodeTrajectoryMetadata(bytes).workspacePaths;
};

const readSessionWorkspacesFromDb = async (realCliHome, sessionId) => {
  const sqlite = await loadSqlite();
  if (!sqlite) return [];
  const resolved = await resolveSafeManagedPathAsync(realCliHome, ['conversations', `${sessionId}.db`], 'file');
  if (!resolved) return [];
  let database = null;
  try {
    database = new sqlite.DatabaseSync(resolved.path, { readOnly: true });
    const afterStat = fs.lstatSync(resolved.path);
    if (
      afterStat.isSymbolicLink() ||
      !afterStat.isFile() ||
      afterStat.dev !== resolved.stat.dev ||
      afterStat.ino !== resolved.stat.ino
    ) {
      return [];
    }
    database.exec('PRAGMA busy_timeout = 100');
    const hasTable = database
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'trajectory_metadata_blob'")
      .get();
    if (!hasTable) return [];
    const row =
      database.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1").get() ??
      database.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
    if (!row?.data) return [];
    return decodeTrajectoryMetadata(row.data).workspacePaths;
  } catch {
    return [];
  } finally {
    try {
      database?.close();
    } catch {}
  }
};

const readSessionWorkspacePaths = async (realCliHome, sessionId) => {
  const combined = new Map();
  const add = (wsPath) => {
    const canonical = canonicalizePath(wsPath);
    const key = normalizeForCompare(canonical);
    if (!combined.has(key)) combined.set(key, canonical);
  };
  for (const wsPath of await readSessionWorkspacesFromMetaAsync(realCliHome, sessionId)) add(wsPath);
  for (const wsPath of await readSessionWorkspacesFromDb(realCliHome, sessionId)) add(wsPath);
  return [...combined.values()];
};

const measurePathBytesNoFollowAsync = async (targetPath) => {
  let stat;
  try {
    stat = await fsPromises.lstat(targetPath);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  let entries;
  try {
    entries = await fsPromises.readdir(targetPath);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    total += await measurePathBytesNoFollowAsync(path.join(targetPath, entry));
  }
  return total;
};

const measureSafeManagedTargetsAsync = async (realCliHome, sessionId) => {
  let total = 0;
  for (const segments of MANAGED_FILE_SEGMENTS(sessionId)) {
    const resolved = await resolveSafeManagedPathAsync(realCliHome, segments, 'file');
    if (resolved) total += resolved.stat.size;
  }
  const brainDir = await resolveSafeManagedPathAsync(realCliHome, ['brain', sessionId], 'dir');
  if (brainDir) total += await measurePathBytesNoFollowAsync(brainDir.path);
  return total;
};

const unlinkSafeManagedTargetsAsync = async (realCliHome, sessionId) => {
  let removedAny = false;
  let bytesFreed = 0;

  for (const segments of MANAGED_FILE_SEGMENTS(sessionId)) {
    const resolved = await resolveSafeManagedPathAsync(realCliHome, segments, 'file');
    if (!resolved) continue;
    const size = resolved.stat.size;
    try {
      await fsPromises.unlink(resolved.path);
      removedAny = true;
      bytesFreed += size;
    } catch {}
  }

  const brainDir = await resolveSafeManagedPathAsync(realCliHome, ['brain', sessionId], 'dir');
  if (brainDir) {
    const size = await measurePathBytesNoFollowAsync(brainDir.path);
    try {
      await fsPromises.rm(brainDir.path, { recursive: true, force: true });
      removedAny = true;
      bytesFreed += size;
    } catch {}
  }

  return { removed: removedAny, bytesFreed };
};

const measurePathBytesNoFollow = (targetPath) => {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(targetPath);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    total += measurePathBytesNoFollow(path.join(targetPath, entry));
  }
  return total;
};

const MANAGED_FILE_SEGMENTS = (sessionId) => [
  ['conversations', `${sessionId}.db`],
  ['conversations', `${sessionId}.db-wal`],
  ['conversations', `${sessionId}.db-shm`],
  ['conversations', `${sessionId}.db-journal`],
  ['conversations', `${sessionId}.meta`],
  ['annotations', `${sessionId}.pbtxt`],
];

const measureSafeManagedTargets = (realCliHome, sessionId) => {
  let total = 0;
  for (const segments of MANAGED_FILE_SEGMENTS(sessionId)) {
    const resolved = resolveSafeManagedPath(realCliHome, segments, 'file');
    if (resolved) total += resolved.stat.size;
  }
  const brainDir = resolveSafeManagedPath(realCliHome, ['brain', sessionId], 'dir');
  if (brainDir) total += measurePathBytesNoFollow(brainDir.path);
  return total;
};

const unlinkSafeManagedTargets = (realCliHome, sessionId) => {
  let removedAny = false;
  let bytesFreed = 0;

  for (const segments of MANAGED_FILE_SEGMENTS(sessionId)) {
    const resolved = resolveSafeManagedPath(realCliHome, segments, 'file');
    if (!resolved) continue;
    const size = resolved.stat.size;
    try {
      fs.unlinkSync(resolved.path);
      removedAny = true;
      bytesFreed += size;
    } catch {}
  }

  const brainDir = resolveSafeManagedPath(realCliHome, ['brain', sessionId], 'dir');
  if (brainDir) {
    const size = measurePathBytesNoFollow(brainDir.path);
    try {
      fs.rmSync(brainDir.path, { recursive: true, force: true });
      removedAny = true;
      bytesFreed += size;
    } catch {}
  }

  return { removed: removedAny, bytesFreed };
};

const shouldUseConversationsCli = ({ realCliHome, useCli = true, execFile }) => {
  if (useCli === false) return false;
  // Injected test runners explicitly exercise the CLI path against temp fixtures.
  if (typeof execFile === 'function' && execFile !== execFileAsync) return true;
  // `agy conversations` always targets `~/.gemini/antigravity-cli`, so only
  // invoke the real binary when operating on that default home.
  return samePath(realCliHome, antigravityCliHome());
};

const isCliUnavailableOrUnsupported = (result) =>
  result?.reason === 'not-installed' || result?.reason === 'unsupported-version';

const verifyDryRunMatchesAllowed = async ({ preview, allowedIds, verifyExtraId }) => {
  if (!preview?.ok) return false;
  if (preview.totalMatched === 0) return true;
  const items = Array.isArray(preview.items) ? preview.items : [];
  if (items.length === 0) return false;
  for (const item of items) {
    if (!item?.id || !isSafeAntigravitySessionId(item.id)) return false;
    if (allowedIds.has(item.id)) continue;
    if (typeof verifyExtraId === 'function' && (await verifyExtraId(item.id))) {
      allowedIds.add(item.id);
      continue;
    }
    return false;
  }
  return true;
};

/**
 * Verifies that `sessionId` belongs to `cwd` via `<sessionId>.meta` or
 * `trajectory_metadata_blob` in `<sessionId>.db` (symlink-safe), then deletes
 * all session files (`.db*`, `.meta`, `brain/<id>`, `annotations/<id>.pbtxt`).
 * Prefers `agy conversations clean --yes -- <id>` on `agy >= 1.5.19` after
 * verifying via dry-run that no unverified subagents would be cascade-deleted.
 * Falls back to direct file deletion ONLY when `agy` is unavailable, older
 * than `1.5.19`, or would cascade beyond the verified ownership set (never on
 * operational errors like a locked DB or timeout).
 */
export const removeAntigravitySessionFiles = async ({
  sessionId,
  cwd,
  cliHome,
  useCli = true,
  execFile = execFileAsync,
  command = null,
  timeoutMs = DEFAULT_CLEAN_TIMEOUT_MS,
} = {}) => {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    return { removed: false, bytesFreed: 0 };
  }
  if (typeof cwd !== 'string' || !cwd.trim()) {
    return { removed: false, bytesFreed: 0 };
  }
  const realCliHome = resolveSafeCliHome(cliHome);
  if (!realCliHome) return { removed: false, bytesFreed: 0 };

  const workspacePaths = await readSessionWorkspacePaths(realCliHome, sessionId);
  if (!workspacePaths.length) return { removed: false, bytesFreed: 0 };
  if (!workspacePaths.every((wsPath) => samePath(wsPath, cwd))) {
    return { removed: false, bytesFreed: 0 };
  }

  const measuredBefore = measureSafeManagedTargets(realCliHome, sessionId);
  if (shouldUseConversationsCli({ realCliHome, useCli, execFile })) {
    const preview = await cleanAntigravityConversations({
      dryRun: true,
      ids: [sessionId],
      timeoutMs,
      execFile,
      command,
    }).catch((error) => ({
      ok: false,
      reason: 'error',
      error: error instanceof Error ? error.message : String(error),
    }));

    if (!preview?.ok) {
      if (!isCliUnavailableOrUnsupported(preview)) {
        return {
          removed: false,
          bytesFreed: 0,
          method: 'cli',
          error: preview?.error || 'Antigravity CLI cleanup preview failed',
        };
      }
      const fallback = unlinkSafeManagedTargets(realCliHome, sessionId);
      return { ...fallback, method: 'fallback' };
    }

    const allowedIds = new Set([sessionId]);
    const cascadeSafe = await verifyDryRunMatchesAllowed({
      preview,
      allowedIds,
      verifyExtraId: async (extraId) => {
        const extraWorkspaces = await readSessionWorkspacePaths(realCliHome, extraId);
        return (
          extraWorkspaces.length > 0 &&
          extraWorkspaces.every((wsPath) => samePath(wsPath, cwd))
        );
      },
    });

    if (!cascadeSafe) {
      // Unverified subagent(s) would be cascade-deleted by `agy conversations clean`;
      // delete ONLY the verified session files directly instead.
      const fallback = unlinkSafeManagedTargets(realCliHome, sessionId);
      return { ...fallback, method: 'fallback' };
    }

    const cliResult = await cleanAntigravityConversations({
      dryRun: false,
      ids: [sessionId],
      timeoutMs,
      execFile,
      command,
    }).catch((error) => ({
      ok: false,
      reason: 'error',
      error: error instanceof Error ? error.message : String(error),
    }));

    if (cliResult?.ok) {
      let leftoversFreed = 0;
      if (execFile === execFileAsync) {
        const leftover = unlinkSafeManagedTargets(realCliHome, sessionId);
        leftoversFreed = leftover.bytesFreed;
      }
      return {
        removed: true,
        bytesFreed: Math.max(measuredBefore, cliResult.totalBytes ?? 0, leftoversFreed),
        method: 'cli',
      };
    }

    if (!isCliUnavailableOrUnsupported(cliResult)) {
      return {
        removed: false,
        bytesFreed: 0,
        method: 'cli',
        error: cliResult?.error || 'Antigravity CLI cleanup failed',
      };
    }
  }

  const fallback = unlinkSafeManagedTargets(realCliHome, sessionId);
  return { ...fallback, method: 'fallback' };
};

const tempRootPrefixes = () => {
  const candidates = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders', os.tmpdir()];
  const roots = new Set();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    roots.add(normalizeForCompare(resolved));
    roots.add(normalizeForCompare(canonicalizePath(resolved)));
  }
  return [...roots].map((root) => (root.endsWith(path.sep) ? root : `${root}${path.sep}`));
};

const isInsideTempDir = (targetPath, prefixes) => {
  const canonical = normalizeForCompare(canonicalizePath(targetPath));
  const resolved = normalizeForCompare(path.resolve(targetPath));
  return prefixes.some(
    (prefix) =>
      (canonical.startsWith(prefix) && canonical.length > prefix.length) ||
      (resolved.startsWith(prefix) && resolved.length > prefix.length)
  );
};

const pathExistsOnDiskAsync = async (targetPath) => {
  try {
    await fsPromises.lstat(targetPath);
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR';
  }
};

export const DURANGO_ANTIGRAVITY_TEMP_PREFIXES = [
  'durango-agy-oneshot-',
  'durango-agy-models-',
];

const hasOwnedTempBasename = (targetPath, ownedPrefixes) => {
  if (!ownedPrefixes || ownedPrefixes.length === 0) return true;
  const base = path.basename(targetPath);
  return ownedPrefixes.some((prefix) => base.startsWith(prefix));
};

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Sweeps orphaned Durango-created temporary Antigravity sessions whose ALL
 * workspace paths live inside OS temp directories, match Durango's own temp
 * prefixes (`durango-agy-oneshot-`, `durango-agy-models-`), and no longer
 * exist on disk. Uses async fs.promises throughout and yields between entries
 * so startup never blocks Electron.
 */
export const sweepOrphanAntigravityTempSessions = async ({
  cliHome,
  excludeSessionIds,
  ownedPrefixes = DURANGO_ANTIGRAVITY_TEMP_PREFIXES,
  useCli = true,
  execFile = execFileAsync,
  command = null,
  timeoutMs = DEFAULT_CLEAN_TIMEOUT_MS,
} = {}) => {
  const realCliHome = await resolveSafeCliHomeAsync(cliHome);
  if (!realCliHome) return { removed: [], bytesFreed: 0 };

  const conversationsDir = await resolveSafeManagedPathAsync(realCliHome, ['conversations'], 'dir');
  if (!conversationsDir) return { removed: [], bytesFreed: 0 };

  const excluded = new Set(excludeSessionIds ? [...excludeSessionIds] : []);
  const prefixes = tempRootPrefixes();
  const removed = [];
  let bytesFreed = 0;

  let entries;
  try {
    entries = await fsPromises.readdir(conversationsDir.path);
  } catch {
    return { removed: [], bytesFreed: 0 };
  }

  const orphanCandidates = [];
  let processed = 0;
  for (const entry of entries) {
    if (!entry.endsWith('.db')) continue;
    const sessionId = entry.slice(0, -'.db'.length);
    if (!SESSION_ID.test(sessionId) || excluded.has(sessionId)) continue;

    processed += 1;
    if (processed % 4 === 0) await yieldToEventLoop();

    // Skip symlinked or non-regular DB files.
    const dbTarget = await resolveSafeManagedPathAsync(realCliHome, ['conversations', entry], 'file');
    if (!dbTarget) continue;

    const workspacePaths = await readSessionWorkspacePaths(realCliHome, sessionId);
    if (!workspacePaths.length) continue;

    let allOrphanTemp = true;
    for (const wsPath of workspacePaths) {
      if (
        !isInsideTempDir(wsPath, prefixes) ||
        !hasOwnedTempBasename(wsPath, ownedPrefixes) ||
        (await pathExistsOnDiskAsync(wsPath))
      ) {
        allOrphanTemp = false;
        break;
      }
    }
    if (!allOrphanTemp) continue;

    orphanCandidates.push({
      sessionId,
      measuredBytes: await measureSafeManagedTargetsAsync(realCliHome, sessionId),
    });
  }

  if (orphanCandidates.length === 0) return { removed, bytesFreed };

  if (shouldUseConversationsCli({ realCliHome, useCli, execFile })) {
    const ids = orphanCandidates.map((item) => item.sessionId);
    const preview = await cleanAntigravityConversations({
      dryRun: true,
      ids,
      timeoutMs,
      execFile,
      command,
    }).catch((error) => ({
      ok: false,
      reason: 'error',
      error: error instanceof Error ? error.message : String(error),
    }));

    if (!preview?.ok) {
      if (!isCliUnavailableOrUnsupported(preview)) {
        return {
          removed: [],
          bytesFreed: 0,
          method: 'cli',
          error: preview?.error || 'Antigravity CLI cleanup preview failed',
        };
      }
    } else {
      const allowedIds = new Set(ids);
      const cascadeSafe = await verifyDryRunMatchesAllowed({
        preview,
        allowedIds,
        verifyExtraId: async (extraId) => {
          if (excluded.has(extraId)) return false;
          const extraWorkspaces = await readSessionWorkspacePaths(realCliHome, extraId);
          if (extraWorkspaces.length === 0) return false;
          for (const wsPath of extraWorkspaces) {
            if (
              !isInsideTempDir(wsPath, prefixes) ||
              !hasOwnedTempBasename(wsPath, ownedPrefixes) ||
              (await pathExistsOnDiskAsync(wsPath))
            ) {
              return false;
            }
          }
          return true;
        },
      });

      if (cascadeSafe) {
        const cliResult = await cleanAntigravityConversations({
          dryRun: false,
          ids,
          timeoutMs,
          execFile,
          command,
        }).catch((error) => ({
          ok: false,
          reason: 'error',
          error: error instanceof Error ? error.message : String(error),
        }));
        if (cliResult?.ok) {
          for (const candidate of orphanCandidates) {
            if (execFile === execFileAsync) {
              await unlinkSafeManagedTargetsAsync(realCliHome, candidate.sessionId);
            }
            removed.push(candidate.sessionId);
            bytesFreed += candidate.measuredBytes;
          }
          return {
            removed,
            bytesFreed: Math.max(bytesFreed, cliResult.totalBytes ?? 0),
            method: 'cli',
          };
        }
        if (!isCliUnavailableOrUnsupported(cliResult)) {
          return {
            removed: [],
            bytesFreed: 0,
            method: 'cli',
            error: cliResult?.error || 'Antigravity CLI cleanup failed',
          };
        }
      }
    }
  }

  for (const candidate of orphanCandidates) {
    const outcome = await unlinkSafeManagedTargetsAsync(realCliHome, candidate.sessionId);
    if (outcome.removed) {
      removed.push(candidate.sessionId);
      bytesFreed += outcome.bytesFreed;
    }
  }

  return { removed, bytesFreed, method: 'fallback' };
};
