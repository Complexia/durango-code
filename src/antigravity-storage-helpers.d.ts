import type { Thread } from './store';
import type { AntigravityCompactFailedItem, AntigravityConversationsListResult } from './types';

export type StorageThresholdPreset = {
  value: string;
  label: string;
  bytes: number | null;
};

export declare const ANTIGRAVITY_STORAGE_THRESHOLD_PRESETS: readonly StorageThresholdPreset[];
export declare const ANTIGRAVITY_COMPACT_MIN_VERSION: string;

export declare function supportsAntigravityCompact(
  status: AntigravityConversationsListResult | null | undefined
): boolean;

export type AntigravityCompactFailureSummary = {
  partial: boolean;
  compactedCount: number;
  failedCount: number;
  message: string;
};

export declare function formatAntigravityCompactFailure(
  result:
    | {
        error?: string | null;
        compactedCount?: number;
        failedItems?: AntigravityCompactFailedItem[];
      }
    | null
    | undefined
): AntigravityCompactFailureSummary;

export declare function formatStorageBytes(bytes: number | null | undefined): string;
export declare function formatEditableStorageThreshold(bytes: number | null | undefined): string;
export declare function nextAntigravityStorageStatusSeq(): number;

export declare function thresholdPresetValueForBytes(bytes: number | null | undefined): string;

export declare function parseStorageThresholdInput(
  raw: string
): { ok: true; bytes: number | null } | { ok: false; error: string };

export type StorageThresholdEvaluation = {
  exceeded: boolean;
  totalBytes: number;
  savedBytes: number;
  backupBytes: number;
  thresholdBytes: number | null;
  overByBytes: number;
  totalLabel: string;
  savedLabel: string;
  backupLabel: string;
  thresholdLabel: string | null;
};

export declare function evaluateStorageThreshold(
  status: AntigravityConversationsListResult | null | undefined,
  thresholdBytes: number | null | undefined
): StorageThresholdEvaluation;

export declare function getProtectedAntigravitySessionIds(
  thread:
    | (Pick<Thread, 'agentSessionIds' | 'importedFrom' | 'remote'> & { antigravitySessionId?: string | null })
    | null
    | undefined
): string[];

export declare function getLocalAntigravitySessionId(
  thread:
    | (Pick<Thread, 'agentSessionIds' | 'importedFrom' | 'remote'> & { antigravitySessionId?: string | null })
    | null
    | undefined
): string | null;

export type AntigravityCleanupTargets = {
  cleanableSessionIds: string[];
  skippedSharedSessionIds: string[];
  remainingAntigravitySessionIds: string[];
};

export declare function collectAntigravityCleanupTargets(
  removedThreads: ReadonlyArray<Pick<Thread, 'agentSessionIds' | 'importedFrom' | 'remote'>>,
  remainingThreads: ReadonlyArray<Pick<Thread, 'agentSessionIds' | 'importedFrom' | 'remote'>>
): AntigravityCleanupTargets;
