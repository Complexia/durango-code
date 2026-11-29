import type { Message, Thread } from './store';
import type { ImportableSessionSummary } from './types';

export type ImportDateRangeId = 'any' | 'today' | '7d' | '30d' | '90d';

export declare const ANTIGRAVITY_RESUME_PLACEHOLDER_TEXT: string;

export declare const IMPORT_DATE_RANGES: ReadonlyArray<{
  value: ImportDateRangeId;
  label: string;
  days: number | null;
}>;

export declare function normalizeImportPath(value: string): string;
export declare function importPathComparisonKey(
  value: string,
  options?: { caseInsensitive?: boolean }
): string;
export declare function importFolderName(value: string): string;

export declare function isSessionInDateRange(
  session: Pick<ImportableSessionSummary, 'updatedAt'>,
  dateRange: ImportDateRangeId | 'all',
  nowMs?: number
): boolean;

export declare function filterImportableSessions<T extends ImportableSessionSummary>(
  sessions: readonly T[],
  options?: {
    query?: string;
    projectCwd?: string;
    dateRange?: ImportDateRangeId | 'all';
    providerId?: 'all' | ImportableSessionSummary['providerId'];
    nowMs?: number;
    caseInsensitive?: boolean;
  }
): T[];

export type ImportProjectOption = {
  cwd: string;
  name: string;
  count: number;
  isCurrent: boolean;
};

export declare function distinctImportProjects(
  sessions: ReadonlyArray<Pick<ImportableSessionSummary, 'cwd'>>,
  currentProjectPath?: string | null,
  options?: { caseInsensitive?: boolean }
): ImportProjectOption[];

export declare function providerSessionKey(providerId: string, sessionId: string): string;

export type LinkedImportThreadEntry<T extends Thread = Thread> = {
  thread: T;
  explicitOwner: boolean;
  ambiguous: boolean;
  candidates: T[];
};

export declare function indexLinkedImportThreads<T extends Thread = Thread>(
  threads: readonly T[]
): Map<string, LinkedImportThreadEntry<T>>;

export declare function findLinkedImportThread<T extends Thread = Thread>(
  threads: readonly T[],
  providerId: string,
  sessionId: string
): T | null;

export type ImportedSessionUpdateCheck = {
  hasUpdates: boolean;
  newMessagesEstimate: number;
  reason: 'transcript-available' | 'message-count' | 'turn-count' | 'timestamp' | null;
};

export declare function detectImportedSessionUpdate(
  summary: Pick<ImportableSessionSummary, 'updatedAt' | 'messageCount' | 'turnCount'> | null | undefined,
  thread: Pick<Thread, 'createdAt' | 'importedFrom' | 'summary'> | null | undefined
): ImportedSessionUpdateCheck;

export type ReconciledMessagesResult = {
  messages: Message[];
  addedCount: number;
  updatedCount: number;
  changed: boolean;
};

export declare function reconcileImportedMessages(
  existingMessages: readonly Message[],
  incomingMessages: readonly Message[]
): ReconciledMessagesResult;

export declare function shouldUpdateImportedTitle(
  currentTitle: string | null | undefined,
  incomingTitle: string | null | undefined
): boolean;
