import React, { useSyncExternalStore } from 'react';
import { TriangleAlert } from 'lucide-react';
import { ensureThreadTranscript, retryStorage } from '../store/persistence';
import { getStorageHealth, subscribeStorageHealth, threadLoadFailed } from '../store/storageHealth';

const retryStyle = 'shrink-0 rounded-md border border-[var(--border-default)] bg-[var(--bg-raised)] px-2.5 py-1 text-xs font-medium hover:border-[var(--text-muted)] disabled:opacity-60';

// A failed settings read can make an existing installation look new.
// Keep the retry action reachable instead of opening the onboarding modal.
const startupBlocked = () => {
  const status = getStorageHealth();
  return status.settingsUnavailable || status.historyUnavailable;
};
export const useStorageStartupBlocked = () =>
  useSyncExternalStore(subscribeStorageHealth, startupBlocked, () => false);

export function StorageRecoveryBanner() {
  const status = useSyncExternalStore(subscribeStorageHealth, getStorageHealth, getStorageHealth);
  const warnings = [];
  if (status.historyUnavailable) warnings.push('Couldn’t open thread history. Existing files are protected.');
  else if (status.threadSaveFailed) warnings.push('Thread changes haven’t saved. Retrying automatically.');
  if (status.settingsUnavailable) warnings.push('Couldn’t open settings. Changes and drafts are only in memory.');
  else if (status.settingsSaveFailed) warnings.push('Settings and drafts haven’t saved.');
  if (status.journalFailed) warnings.push('The recovery file is unavailable. Keep this window open.');
  else if (status.historyUnavailable || status.threadSaveFailed) warnings.push('New local messages use a separate recovery file.');
  if (!warnings.length) return null;
  return (
    <div role="alert" className="relative z-[76] flex shrink-0 items-center gap-2 border-b border-[var(--border-default)] bg-[var(--bg-raised)] px-4 py-2 text-xs text-[var(--text-primary)]">
      <TriangleAlert aria-hidden size={15} className="shrink-0 text-[var(--danger)]" />
      <span className="flex-1">{warnings.join(' ')}</span>
      <button className={retryStyle} type="button" disabled={status.retrying} onClick={() => void retryStorage()}>
        {status.retrying ? 'Retrying…' : 'Retry'}
      </button>
    </div>
  );
}

export function TranscriptLoading({ threadId, children }: { threadId: string; children: React.ReactNode }) {
  const failed = useSyncExternalStore(subscribeStorageHealth, () => threadLoadFailed(threadId), () => false);
  if (!failed) return children;
  return (
    <div className="chat-scroll-wrap items-center justify-center gap-3 px-4 text-center text-sm text-[var(--text-secondary)]" role="alert">
      <TriangleAlert aria-hidden size={20} />
      <span>Couldn’t load this conversation.</span>
      <button className={retryStyle} type="button" onClick={() => void ensureThreadTranscript(threadId).catch(() => {})}>
        Retry
      </button>
    </div>
  );
}
