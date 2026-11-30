import React from 'react';
import { AlertTriangle, Archive, HardDrive, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  ANTIGRAVITY_STORAGE_THRESHOLD_PRESETS,
  evaluateStorageThreshold,
  formatAntigravityCompactFailure,
  formatEditableStorageThreshold,
  formatStorageBytes,
  nextAntigravityStorageStatusSeq,
  parseStorageThresholdInput,
  supportsAntigravityCompact,
  thresholdPresetValueForBytes,
} from '../antigravity-storage-helpers.js';
import { AntigravityBrandIcon } from '../providerIcons';
import { useOrionStore } from '../store';
import { SelectMenu } from './SelectMenu';
import type {
  AntigravityCompactMatchedItem,
  AntigravityConversationsCleanInput,
  AntigravityConversationsCleanResult,
  AntigravityConversationsCompactResult,
  AntigravityConversationsListResult,
} from '../types';

type CleanupPreset = {
  id: string;
  label: string;
  params: Omit<AntigravityConversationsCleanInput, 'dryRun'>;
};

const CLEANUP_PRESETS: CleanupPreset[] = [
  { id: '30d-keep20', label: 'Older than 30d, keep recent 20', params: { olderThan: '30d', keepRecent: 20 } },
  { id: '14d-keep20', label: 'Older than 14d, keep recent 20', params: { olderThan: '14d', keepRecent: 20 } },
  { id: '7d-keep10', label: 'Older than 7d, keep recent 10', params: { olderThan: '7d', keepRecent: 10 } },
  { id: '50mb-keep20', label: 'Larger than 50 MB, keep recent 20', params: { minSize: '50MB', keepRecent: 20 } },
];

const THRESHOLD_MENU_OPTIONS = [
  ...ANTIGRAVITY_STORAGE_THRESHOLD_PRESETS.map((preset) => ({
    value: preset.value,
    label: preset.label,
  })),
  { value: 'custom', label: 'Custom…' },
];

const plural = (count: number, noun: string) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;

export const AntigravityStorageCard = React.memo(function AntigravityStorageCard({
  onCleaned,
  onStatusChange,
}: {
  onCleaned?: () => void;
  onStatusChange?: (status: AntigravityConversationsListResult | null, seq: number) => void;
}) {
  const antigravityEnabled = useOrionStore((state) => state.providerSettings?.antigravity?.enabled !== false);
  const antigravityOptions = useOrionStore((state) => state.providerSettings?.antigravity?.options);
  const setProviderOptions = useOrionStore((state) => state.setProviderOptions);

  const syncDeleteEnabled = antigravityOptions?.antigravitySyncDeleteOnThreadDelete === true;
  const thresholdBytes =
    typeof antigravityOptions?.antigravityStorageThresholdBytes === 'number' &&
    Number.isFinite(antigravityOptions.antigravityStorageThresholdBytes) &&
    antigravityOptions.antigravityStorageThresholdBytes > 0
      ? antigravityOptions.antigravityStorageThresholdBytes
      : null;

  const [status, setStatus] = React.useState<AntigravityConversationsListResult | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [presetId, setPresetId] = React.useState<string>(CLEANUP_PRESETS[0].id);
  const [preview, setPreview] = React.useState<Extract<AntigravityConversationsCleanResult, { ok: true }> | null>(null);
  const [previewError, setPreviewError] = React.useState<string | null>(null);
  const [previewing, setPreviewing] = React.useState(false);
  const [confirming, setConfirming] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);

  // Compaction & backup management state (`agy >= 1.5.20`)
  const [compactPreview, setCompactPreview] = React.useState<Extract<
    AntigravityConversationsCompactResult,
    { ok: true }
  > | null>(null);
  const [compactError, setCompactError] = React.useState<string | null>(null);
  const [compactPreviewing, setCompactPreviewing] = React.useState(false);
  const [compacting, setCompacting] = React.useState(false);

  const [backupPanel, setBackupPanel] = React.useState<'none' | 'restore' | 'delete'>('none');
  const [backupItems, setBackupItems] = React.useState<AntigravityCompactMatchedItem[]>([]);
  const [backupLoading, setBackupLoading] = React.useState(false);
  const [backupError, setBackupError] = React.useState<string | null>(null);
  const [deleteBackupsPreview, setDeleteBackupsPreview] = React.useState<Extract<
    AntigravityConversationsCompactResult,
    { ok: true }
  > | null>(null);
  const [confirmingDeleteBackups, setConfirmingDeleteBackups] = React.useState(false);
  const [deletingBackups, setDeletingBackups] = React.useState(false);
  const [undoPreview, setUndoPreview] = React.useState<Extract<
    AntigravityConversationsCompactResult,
    { ok: true }
  > | null>(null);
  const [undoTargetId, setUndoTargetId] = React.useState<string | null>(null);
  const [undoPreviewingId, setUndoPreviewingId] = React.useState<string | null>(null);
  const [restoring, setRestoring] = React.useState(false);

  const presetFromStore = thresholdPresetValueForBytes(thresholdBytes);
  const [customThresholdMode, setCustomThresholdMode] = React.useState(presetFromStore === 'custom');
  const [customThresholdDraft, setCustomThresholdDraft] = React.useState(
    presetFromStore === 'custom' && thresholdBytes ? formatEditableStorageThreshold(thresholdBytes) : ''
  );
  const [customThresholdError, setCustomThresholdError] = React.useState<string | null>(null);

  React.useEffect(() => {
    const nextPreset = thresholdPresetValueForBytes(thresholdBytes);
    if (nextPreset === 'custom') {
      setCustomThresholdMode(true);
      setCustomThresholdDraft((current) => {
        const parsedCurrent = parseStorageThresholdInput(current);
        if (parsedCurrent.ok && parsedCurrent.bytes === thresholdBytes && current.trim()) {
          return current;
        }
        return thresholdBytes ? formatEditableStorageThreshold(thresholdBytes) : '';
      });
    } else if (nextPreset !== 'off') {
      setCustomThresholdMode(false);
      setCustomThresholdError(null);
    }
  }, [thresholdBytes]);

  const selectedPreset = CLEANUP_PRESETS.find((p) => p.id === presetId) ?? CLEANUP_PRESETS[0];
  const thresholdSelectValue = customThresholdMode ? 'custom' : presetFromStore;
  const thresholdEval = antigravityEnabled
    ? evaluateStorageThreshold(status, thresholdBytes)
    : evaluateStorageThreshold(null, null);
  const compactSupported = Boolean(
    supportsAntigravityCompact(status) && window.orion?.compactAntigravityConversations
  );
  const backupCount = status?.ok ? (status.backupCount ?? 0) : 0;
  const backupBytes = status?.ok ? (status.backupBytes ?? 0) : 0;
  const backupSizeLabel = status?.ok ? (status.backupSizeLabel || formatStorageBytes(backupBytes)) : '0 B';
  const hasBackups = backupCount > 0 || backupBytes > 0;
  const combinedBytes = status?.ok ? (status.combinedBytes ?? status.totalBytes + backupBytes) : 0;
  const combinedSizeLabel = status?.ok
    ? hasBackups
      ? formatStorageBytes(combinedBytes)
      : status.totalSizeLabel
    : '0 B';
  const anyMutationBusy = deleting || compacting || restoring || deletingBackups;

  const conversationTitleById = React.useMemo(() => {
    const map = new Map<string, string>();
    if (status?.ok) {
      for (const item of status.conversations) {
        if (item.title && item.title !== '(untitled)') {
          map.set(item.id, item.title);
        }
      }
    }
    return map;
  }, [status]);

  const undoPreviewReqIdRef = React.useRef(0);
  const backupPanelReqIdRef = React.useRef(0);

  const clearTransientPanels = React.useCallback(() => {
    undoPreviewReqIdRef.current += 1;
    backupPanelReqIdRef.current += 1;
    setPreview(null);
    setPreviewError(null);
    setConfirming(false);
    setCompactPreview(null);
    setCompactError(null);
    setBackupPanel('none');
    setBackupItems([]);
    setBackupLoading(false);
    setBackupError(null);
    setDeleteBackupsPreview(null);
    setConfirmingDeleteBackups(false);
    setUndoPreview(null);
    setUndoTargetId(null);
    setUndoPreviewingId(null);
  }, []);

  const onStatusChangeRef = React.useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;
  const refreshSeqRef = React.useRef(0);

  const refresh = React.useCallback(async () => {
    const listFn = window.orion?.listAntigravityConversations;
    if (!listFn) {
      setLoading(false);
      return;
    }
    const seq = nextAntigravityStorageStatusSeq();
    refreshSeqRef.current = seq;
    setLoading(true);
    try {
      const result = await listFn({ limit: 5, sort: 'size' });
      if (seq !== refreshSeqRef.current) return;
      setStatus(result);
      onStatusChangeRef.current?.(result, seq);
    } catch (error) {
      if (seq !== refreshSeqRef.current) return;
      const failed: AntigravityConversationsListResult = {
        ok: false,
        supported: false,
        reason: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
      setStatus(failed);
      onStatusChangeRef.current?.(failed, seq);
    } finally {
      if (seq === refreshSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  React.useEffect(() => {
    void refresh();
    return () => {
      refreshSeqRef.current = nextAntigravityStorageStatusSeq();
      undoPreviewReqIdRef.current += 1;
      backupPanelReqIdRef.current += 1;
    };
  }, [refresh]);

  const handlePresetChange = (nextId: string) => {
    setPresetId(nextId);
    setPreview(null);
    setPreviewError(null);
    setConfirming(false);
  };

  const handleThresholdMenuChange = (nextValue: string) => {
    setCustomThresholdError(null);
    if (nextValue === 'custom') {
      setCustomThresholdMode(true);
      if (!customThresholdDraft && thresholdBytes) {
        setCustomThresholdDraft(formatEditableStorageThreshold(thresholdBytes));
      }
      return;
    }
    setCustomThresholdMode(false);
    const preset = ANTIGRAVITY_STORAGE_THRESHOLD_PRESETS.find((item) => item.value === nextValue);
    setProviderOptions('antigravity', {
      antigravityStorageThresholdBytes: preset ? preset.bytes : null,
    });
  };

  const handleApplyCustomThreshold = () => {
    const trimmed = customThresholdDraft.trim();
    const parsed = parseStorageThresholdInput(trimmed);
    if (!parsed.ok) {
      setCustomThresholdError(parsed.error);
      return;
    }
    setCustomThresholdError(null);
    setProviderOptions('antigravity', {
      antigravityStorageThresholdBytes: parsed.bytes,
    });
    if (parsed.bytes === null) {
      setCustomThresholdMode(false);
    } else {
      setCustomThresholdDraft(trimmed);
    }
  };

  const handlePreview = async () => {
    const cleanFn = window.orion?.cleanAntigravityConversations;
    if (!cleanFn) return;
    setPreviewing(true);
    setPreviewError(null);
    setConfirming(false);
    try {
      const result = await cleanFn({ dryRun: true, ...selectedPreset.params });
      if (result.ok) {
        setPreview(result);
      } else {
        setPreview(null);
        setPreviewError(result.error || 'Could not preview cleanup.');
      }
    } catch (error) {
      setPreview(null);
      setPreviewError(error instanceof Error ? error.message : String(error));
    } finally {
      setPreviewing(false);
    }
  };

  const handleDeleteConfirmed = async () => {
    const cleanFn = window.orion?.cleanAntigravityConversations;
    if (!cleanFn || !preview || preview.totalMatched === 0) return;
    if (!preview.previewToken) {
      setPreview(null);
      setConfirming(false);
      setPreviewError('Cleanup preview expired. Preview cleanup again before deleting.');
      return;
    }
    setDeleting(true);
    setPreviewError(null);
    try {
      const result = await cleanFn({ dryRun: false, previewToken: preview.previewToken });
      if (result.ok) {
        toast.success('Antigravity storage cleaned', {
          description: `Deleted ${plural(result.matchedMain, 'conversation')}${
            result.matchedSubagents > 0 ? ` and ${plural(result.matchedSubagents, 'subagent')}` : ''
          } (${result.totalSizeLabel}).`,
        });
        setPreview(null);
        setConfirming(false);
        await refresh();
        onCleaned?.();
      } else {
        setPreview(null);
        setPreviewError(result.error || 'Cleanup failed.');
        setConfirming(false);
      }
    } catch (error) {
      setPreviewError(error instanceof Error ? error.message : String(error));
      setConfirming(false);
    } finally {
      setDeleting(false);
    }
  };

  const handlePreviewCompact = async () => {
    const compactFn = window.orion?.compactAntigravityConversations;
    if (!compactFn) return;
    setCompactPreviewing(true);
    setCompactError(null);
    try {
      const result = await compactFn({ mode: 'compact', dryRun: true });
      if (result.ok) {
        setCompactPreview(result);
      } else {
        setCompactPreview(null);
        setCompactError(result.error || 'Could not preview compaction.');
      }
    } catch (error) {
      setCompactPreview(null);
      setCompactError(error instanceof Error ? error.message : String(error));
    } finally {
      setCompactPreviewing(false);
    }
  };

  const handleCompactConfirmed = async () => {
    const compactFn = window.orion?.compactAntigravityConversations;
    if (!compactFn || !compactPreview || compactPreview.totalMatched === 0) return;
    if (!compactPreview.previewToken) {
      setCompactPreview(null);
      setCompactError('Compaction preview expired. Preview compaction again before running.');
      return;
    }
    setCompacting(true);
    setCompactError(null);
    try {
      const result = await compactFn({
        mode: 'compact',
        dryRun: false,
        previewToken: compactPreview.previewToken,
      });
      if (result.ok) {
        const count = result.compactedCount ?? result.totalMatched;
        const sizeDetail =
          result.beforeSizeLabel && result.afterSizeLabel
            ? `: ${result.beforeSizeLabel} → ${result.afterSizeLabel}`
            : '';
        const savedDetail =
          typeof result.savedBytes === 'number' && result.savedBytes > 0
            ? ` (saved ${result.savedSizeLabel || formatStorageBytes(result.savedBytes)})`
            : '';
        toast.success('Antigravity conversations compacted', {
          description: `Compacted ${plural(count, 'conversation')}${sizeDetail}${savedDetail}. Originals kept in backups.`,
        });
        setCompactPreview(null);
        await refresh();
        onCleaned?.();
      } else {
        // The single-use preview token was consumed on submission; clear it so
        // the user always previews fresh state before retrying.
        setCompactPreview(null);
        const failure = formatAntigravityCompactFailure(result);
        setCompactError(failure.message);
        if (failure.partial) {
          await refresh();
          onCleaned?.();
        }
      }
    } catch (error) {
      setCompactPreview(null);
      setCompactError(error instanceof Error ? error.message : String(error));
    } finally {
      setCompacting(false);
    }
  };

  const handleOpenRestoreBackups = async () => {
    const compactFn = window.orion?.compactAntigravityConversations;
    if (!compactFn) return;
    const reqId = ++backupPanelReqIdRef.current;
    undoPreviewReqIdRef.current += 1;
    setBackupLoading(true);
    setBackupError(null);
    setDeleteBackupsPreview(null);
    setConfirmingDeleteBackups(false);
    setUndoPreview(null);
    setUndoTargetId(null);
    setUndoPreviewingId(null);
    try {
      const result = await compactFn({ mode: 'delete-backups', dryRun: true });
      if (reqId !== backupPanelReqIdRef.current) return;
      if (result.ok) {
        setBackupItems(result.items);
        setBackupPanel('restore');
      } else {
        setBackupItems([]);
        setBackupPanel('none');
        setBackupError(result.error || 'Could not load pre-compact backups.');
      }
    } catch (error) {
      if (reqId !== backupPanelReqIdRef.current) return;
      setBackupItems([]);
      setBackupPanel('none');
      setBackupError(error instanceof Error ? error.message : String(error));
    } finally {
      if (reqId === backupPanelReqIdRef.current) {
        setBackupLoading(false);
      }
    }
  };

  const handlePreviewUndo = async (conversationId: string) => {
    const compactFn = window.orion?.compactAntigravityConversations;
    if (!compactFn) return;
    const reqId = ++undoPreviewReqIdRef.current;
    // Clear any previously confirmed backup preview immediately so clicking
    // Confirm Restore before the new preview returns can never send a stale token.
    setUndoPreview(null);
    setUndoTargetId(null);
    setUndoPreviewingId(conversationId);
    setBackupError(null);
    try {
      const result = await compactFn({ mode: 'undo', dryRun: true, ids: [conversationId] });
      if (reqId !== undoPreviewReqIdRef.current) return;
      if (result.ok && result.totalMatched > 0 && result.previewToken) {
        setUndoTargetId(conversationId);
        setUndoPreview(result);
      } else if (result.ok) {
        setUndoTargetId(null);
        setUndoPreview(null);
        setBackupError('Backup is no longer available for this conversation.');
      } else {
        setUndoTargetId(null);
        setUndoPreview(null);
        setBackupError(result.error || 'Could not preview restore.');
      }
    } catch (error) {
      if (reqId !== undoPreviewReqIdRef.current) return;
      setUndoTargetId(null);
      setUndoPreview(null);
      setBackupError(error instanceof Error ? error.message : String(error));
    } finally {
      if (reqId === undoPreviewReqIdRef.current) {
        setUndoPreviewingId(null);
      }
    }
  };

  const handleConfirmUndo = async () => {
    const compactFn = window.orion?.compactAntigravityConversations;
    if (!compactFn || undoPreviewingId !== null) return;
    if (!undoPreview || !undoPreview.previewToken || !undoTargetId) {
      setUndoPreview(null);
      setUndoTargetId(null);
      setBackupError('Restore preview expired. Select the backup again before restoring.');
      return;
    }
    setRestoring(true);
    setBackupError(null);
    try {
      const result = await compactFn({
        mode: 'undo',
        dryRun: false,
        previewToken: undoPreview.previewToken,
      });
      if (result.ok) {
        toast.success('Conversation restored from backup', {
          description: `Restored ${plural(result.restoredCount ?? result.totalMatched, 'conversation')} (${undoPreview.totalSizeLabel}).`,
        });
        setUndoPreview(null);
        setUndoTargetId(null);
        setBackupPanel('none');
        setBackupItems([]);
        await refresh();
        onCleaned?.();
      } else {
        setUndoPreview(null);
        setUndoTargetId(null);
        setBackupError(result.error || 'Could not restore conversation from backup.');
      }
    } catch (error) {
      setUndoPreview(null);
      setUndoTargetId(null);
      setBackupError(error instanceof Error ? error.message : String(error));
    } finally {
      setRestoring(false);
    }
  };

  const handlePreviewDeleteBackups = async () => {
    const compactFn = window.orion?.compactAntigravityConversations;
    if (!compactFn) return;
    const reqId = ++backupPanelReqIdRef.current;
    undoPreviewReqIdRef.current += 1;
    setBackupLoading(true);
    setBackupError(null);
    setUndoPreview(null);
    setUndoTargetId(null);
    setUndoPreviewingId(null);
    setConfirmingDeleteBackups(false);
    try {
      const result = await compactFn({ mode: 'delete-backups', dryRun: true });
      if (reqId !== backupPanelReqIdRef.current) return;
      if (result.ok) {
        setDeleteBackupsPreview(result);
        setBackupPanel('delete');
      } else {
        setDeleteBackupsPreview(null);
        setBackupPanel('none');
        setBackupError(result.error || 'Could not preview backup deletion.');
      }
    } catch (error) {
      if (reqId !== backupPanelReqIdRef.current) return;
      setDeleteBackupsPreview(null);
      setBackupPanel('none');
      setBackupError(error instanceof Error ? error.message : String(error));
    } finally {
      if (reqId === backupPanelReqIdRef.current) {
        setBackupLoading(false);
      }
    }
  };

  const handleDeleteBackupsConfirmed = async () => {
    const compactFn = window.orion?.compactAntigravityConversations;
    if (!compactFn || !deleteBackupsPreview || deleteBackupsPreview.totalMatched === 0) return;
    if (!deleteBackupsPreview.previewToken) {
      setDeleteBackupsPreview(null);
      setConfirmingDeleteBackups(false);
      setBackupError('Backup deletion preview expired. Preview again before deleting.');
      return;
    }
    setDeletingBackups(true);
    setBackupError(null);
    try {
      const result = await compactFn({
        mode: 'delete-backups',
        dryRun: false,
        previewToken: deleteBackupsPreview.previewToken,
      });
      if (result.ok) {
        toast.success('Pre-compact backups deleted', {
          description: `Deleted ${plural(result.deletedCount ?? result.totalMatched, 'backup')}, freed ${result.freedSizeLabel || result.totalSizeLabel}.`,
        });
        setDeleteBackupsPreview(null);
        setConfirmingDeleteBackups(false);
        setBackupPanel('none');
        setBackupItems([]);
        await refresh();
        onCleaned?.();
      } else {
        setDeleteBackupsPreview(null);
        setConfirmingDeleteBackups(false);
        setBackupError(result.error || 'Could not delete backups.');
      }
    } catch (error) {
      setDeleteBackupsPreview(null);
      setConfirmingDeleteBackups(false);
      setBackupError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeletingBackups(false);
    }
  };

  if (!window.orion?.listAntigravityConversations) return null;
  if (!loading && status && !status.ok && status.reason === 'not-installed') return null;

  const mainPreviewItems = preview ? preview.items.filter((item) => item.role === 'main') : [];

  return (
    <section className="usage-section" aria-label="Antigravity storage">
      <div className="usage-card">
        <div className="usage-card-title">
          <AntigravityBrandIcon size={15} />
          <span>Antigravity storage</span>
          {thresholdEval.exceeded && (
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-400/35 bg-amber-400/15 px-2 py-px text-[10.5px] font-medium text-amber-300">
              <AlertTriangle size={10} />
              Above {thresholdEval.thresholdLabel}
            </span>
          )}
          <span className="usage-card-meta">
            {loading
              ? 'Checking…'
              : status?.ok
                ? hasBackups
                  ? `${plural(status.totalCount, 'conversation')} · ${combinedSizeLabel} total`
                  : `${plural(status.totalCount, 'conversation')} · ${status.totalSizeLabel}`
                : ''}
          </span>
          <button
            type="button"
            className="usage-icon-button h-6 w-6"
            onClick={() => {
              clearTransientPanels();
              void refresh();
            }}
            disabled={loading || anyMutationBusy}
            title="Refresh Antigravity storage"
            aria-label="Refresh Antigravity storage"
          >
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>

        <div className="usage-card-body">
          {!loading && status && !status.ok && (
            <p className="usage-empty-note">{status.error}</p>
          )}

          {status?.ok && thresholdEval.exceeded && (
            <div
              role="status"
              className="mb-3 flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-amber-400/35 bg-amber-400/10 px-3 py-2 text-[12px] text-amber-200"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-300" />
                <span className="leading-snug">
                  Antigravity local storage is{' '}
                  <strong className="font-semibold text-amber-100">{thresholdEval.totalLabel}</strong>
                  {thresholdEval.backupBytes > 0 && (
                    <>
                      {' '}
                      ({thresholdEval.savedLabel} conversations + {thresholdEval.backupLabel} backups)
                    </>
                  )}{' '}
                  — above your{' '}
                  <strong className="font-semibold text-amber-100">{thresholdEval.thresholdLabel}</strong> warning
                  threshold.
                </span>
              </div>
              {status.totalCount === 0 && hasBackups && compactSupported ? (
                <button
                  type="button"
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-amber-300/40 bg-amber-400/15 px-2.5 text-[11.5px] font-medium text-amber-100 transition-colors hover:bg-amber-400/25 disabled:opacity-50"
                  onClick={() => void handlePreviewDeleteBackups()}
                  disabled={backupLoading || anyMutationBusy}
                >
                  <span>{backupLoading ? 'Loading…' : 'Preview backup cleanup'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-amber-300/40 bg-amber-400/15 px-2.5 text-[11.5px] font-medium text-amber-100 transition-colors hover:bg-amber-400/25 disabled:opacity-50"
                  onClick={() => void handlePreview()}
                  disabled={previewing || anyMutationBusy || status.totalCount === 0}
                >
                  <span>{previewing ? 'Previewing…' : 'Preview cleanup'}</span>
                </button>
              )}
            </div>
          )}

          {status?.ok && (
            <>
              {hasBackups && (
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3 py-2 text-[11.5px] text-[var(--text-secondary)]">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <span>
                      Saved conversations:{' '}
                      <strong className="usage-num font-medium text-[var(--text-primary)]">
                        {status.totalSizeLabel}
                      </strong>
                    </span>
                    <span>
                      Pre-compact backups:{' '}
                      <strong className="usage-num font-medium text-[var(--text-primary)]">
                        {backupSizeLabel}
                      </strong>{' '}
                      <span className="text-[var(--text-muted)]">({plural(backupCount, 'backup')})</span>
                    </span>
                  </div>
                  <span className="usage-num font-medium text-[var(--text-primary)]">
                    Total {combinedSizeLabel}
                  </span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                  <HardDrive size={13} className="shrink-0 opacity-70" />
                  <SelectMenu
                    label="Antigravity cleanup rule"
                    value={presetId}
                    options={CLEANUP_PRESETS.map((preset) => ({
                      value: preset.id,
                      label: preset.label,
                    }))}
                    onChange={handlePresetChange}
                    disabled={previewing || anyMutationBusy}
                    compact
                    align="left"
                  />
                </div>

                <button
                  type="button"
                  className="usage-limits-refresh"
                  onClick={() => void handlePreview()}
                  disabled={previewing || anyMutationBusy || status.totalCount === 0}
                >
                  <span>{previewing ? 'Previewing…' : 'Preview cleanup'}</span>
                </button>
              </div>

              {previewError && (
                <p role="alert" className="usage-empty-note text-[var(--danger)]">
                  {previewError}
                </p>
              )}

              {preview && preview.totalMatched === 0 && (
                <p className="usage-empty-note">No conversations matched this cleanup rule.</p>
              )}

              {preview && preview.totalMatched > 0 && (
                <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-[12px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-[var(--text-primary)]">
                      Will delete {plural(preview.matchedMain, 'conversation')}
                      {preview.matchedSubagents > 0
                        ? ` and ${plural(preview.matchedSubagents, 'subagent')}`
                        : ''}{' '}
                      <span className="usage-num text-[var(--text-secondary)]">({preview.totalSizeLabel})</span>
                    </span>
                    <span className="text-[11px] text-[var(--text-muted)]">Dry-run preview · nothing deleted yet</span>
                  </div>

                  {mainPreviewItems.length > 0 && (
                    <ul className="mt-2 max-h-36 space-y-1 overflow-y-auto border-t border-[var(--border-subtle)] pt-2 text-[11.5px] text-[var(--text-secondary)]">
                      {mainPreviewItems.slice(0, 8).map((item) => (
                        <li key={item.id} className="flex items-center justify-between gap-3">
                          <span className="min-w-0 flex-1 truncate" title={item.title}>
                            {item.title}
                          </span>
                          <span className="shrink-0 text-[var(--text-muted)]">{item.modifiedAt}</span>
                          <span className="usage-num w-16 shrink-0 text-right">{item.sizeLabel}</span>
                        </li>
                      ))}
                      {mainPreviewItems.length > 8 && (
                        <li className="text-[11px] text-[var(--text-muted)]">
                          +{plural(mainPreviewItems.length - 8, 'more conversation')}
                        </li>
                      )}
                    </ul>
                  )}

                  <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                    {!confirming ? (
                      <>
                        <button
                          type="button"
                          className="usage-limits-refresh"
                          onClick={() => setPreview(null)}
                          disabled={anyMutationBusy}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-2.5 text-[12px] font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger)]/20 disabled:opacity-50"
                          onClick={() => setConfirming(true)}
                          disabled={anyMutationBusy}
                        >
                          <Trash2 size={12} />
                          <span>Delete {plural(preview.matchedMain, 'conversation')}…</span>
                        </button>
                      </>
                    ) : (
                      <>
                        <span className="mr-auto text-[11.5px] text-[var(--danger)]">
                          Permanently remove {plural(preview.totalMatched, 'saved session')} ({preview.totalSizeLabel})?
                        </span>
                        <button
                          type="button"
                          className="usage-limits-refresh"
                          onClick={() => setConfirming(false)}
                          disabled={anyMutationBusy}
                        >
                          Keep
                        </button>
                        <button
                          type="button"
                          className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--danger)] px-2.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                          onClick={() => void handleDeleteConfirmed()}
                          disabled={anyMutationBusy}
                        >
                          <Trash2 size={12} />
                          <span>{deleting ? 'Deleting…' : 'Confirm delete'}</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}

              {compactSupported && (
                <div className="mt-3 space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-[12px] font-medium text-[var(--text-primary)]">
                        Compact idle conversations
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        Shrink idle conversation databases on disk while keeping originals as restorable backups.
                      </div>
                    </div>
                    <button
                      type="button"
                      className="usage-limits-refresh"
                      onClick={() => void handlePreviewCompact()}
                      disabled={compactPreviewing || anyMutationBusy || status.totalCount === 0}
                    >
                      <span>{compactPreviewing ? 'Previewing…' : 'Preview compact'}</span>
                    </button>
                  </div>

                  {compactError && (
                    <p role="alert" className="usage-empty-note text-[var(--danger)]">
                      {compactError}
                    </p>
                  )}

                  {compactPreview && compactPreview.totalMatched === 0 && (
                    <p className="usage-empty-note">
                      No idle conversations need compaction.
                      {(compactPreview.skippedRecentCount ?? 0) > 0 && (
                        <>
                          {' '}
                          Skipping {plural(compactPreview.skippedRecentCount ?? 0, 'conversation')} modified in the
                          last {compactPreview.skippedRecentWindow || '10m'}.
                        </>
                      )}
                    </p>
                  )}

                  {compactPreview && compactPreview.totalMatched > 0 && (
                    <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-[12px]">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-[var(--text-primary)]">
                          Will compact {plural(compactPreview.totalMatched, 'idle conversation')}{' '}
                          <span className="usage-num text-[var(--text-secondary)]">
                            ({compactPreview.totalSizeLabel} on disk)
                          </span>
                        </span>
                        <span className="text-[11px] text-[var(--text-muted)]">
                          Dry-run preview · originals kept as backups
                        </span>
                      </div>

                      {(compactPreview.skippedRecentCount ?? 0) > 0 && (
                        <div className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                          Skipping {plural(compactPreview.skippedRecentCount ?? 0, 'recently modified conversation')} (last{' '}
                          {compactPreview.skippedRecentWindow || '10m'}).
                        </div>
                      )}

                      {compactPreview.items.length > 0 && (
                        <ul className="mt-2 max-h-36 space-y-1 overflow-y-auto border-t border-[var(--border-subtle)] pt-2 text-[11.5px] text-[var(--text-secondary)]">
                          {compactPreview.items.slice(0, 8).map((item) => (
                            <li key={item.id} className="flex items-center justify-between gap-3">
                              <span className="min-w-0 flex-1 truncate" title={item.title || item.id}>
                                {item.title || item.id}
                              </span>
                              {item.modifiedAt && (
                                <span className="shrink-0 text-[var(--text-muted)]">{item.modifiedAt}</span>
                              )}
                              <span className="usage-num w-16 shrink-0 text-right">{item.sizeLabel}</span>
                            </li>
                          ))}
                          {compactPreview.items.length > 8 && (
                            <li className="text-[11px] text-[var(--text-muted)]">
                              +{plural(compactPreview.items.length - 8, 'more conversation')}
                            </li>
                          )}
                        </ul>
                      )}

                      <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                        <button
                          type="button"
                          className="usage-limits-refresh"
                          onClick={() => setCompactPreview(null)}
                          disabled={anyMutationBusy}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                          onClick={() => void handleCompactConfirmed()}
                          disabled={anyMutationBusy}
                        >
                          <Archive size={12} />
                          <span>
                            {compacting
                              ? 'Compacting…'
                              : `Compact ${plural(compactPreview.totalMatched, 'conversation')}`}
                          </span>
                        </button>
                      </div>
                    </div>
                  )}

                  {hasBackups && (
                    <div className="space-y-2 pt-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2 text-[12px] font-medium text-[var(--text-primary)]">
                            <span>Pre-compact backups</span>
                            <span className="usage-num inline-flex items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-px text-[10.5px] font-medium text-[var(--text-secondary)]">
                              {plural(backupCount, 'backup')} · {backupSizeLabel}
                            </span>
                          </div>
                          <div className="text-[11px] text-[var(--text-muted)]">
                            Restore an original conversation from backup, or delete backups to reclaim disk space.
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            className="usage-limits-refresh"
                            onClick={() => void handleOpenRestoreBackups()}
                            disabled={backupLoading || anyMutationBusy}
                          >
                            <RotateCcw size={11} />
                            <span>{backupLoading && backupPanel !== 'delete' ? 'Loading…' : 'Restore…'}</span>
                          </button>
                          <button
                            type="button"
                            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-2.5 text-[11.5px] font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger)]/20 disabled:opacity-50"
                            onClick={() => void handlePreviewDeleteBackups()}
                            disabled={backupLoading || anyMutationBusy}
                          >
                            <Trash2 size={11} />
                            <span>Delete backups</span>
                          </button>
                        </div>
                      </div>

                      {backupError && (
                        <p role="alert" className="usage-empty-note text-[var(--danger)]">
                          {backupError}
                        </p>
                      )}

                      {backupPanel === 'restore' && (
                        <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-[12px]">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-[var(--text-primary)]">
                              Restore a conversation from backup
                            </span>
                            <button
                              type="button"
                              className="usage-limits-refresh"
                              onClick={() => {
                                undoPreviewReqIdRef.current += 1;
                                backupPanelReqIdRef.current += 1;
                                setBackupPanel('none');
                                setUndoPreview(null);
                                setUndoTargetId(null);
                                setUndoPreviewingId(null);
                              }}
                              disabled={anyMutationBusy}
                            >
                              Close
                            </button>
                          </div>

                          {backupItems.length === 0 ? (
                            <p className="mt-2 text-[11.5px] text-[var(--text-muted)]">
                              No pre-compact backups found.
                            </p>
                          ) : (
                            <ul className="mt-2 max-h-40 space-y-1.5 overflow-y-auto border-t border-[var(--border-subtle)] pt-2 text-[11.5px] text-[var(--text-secondary)]">
                              {backupItems.map((item) => {
                                const title = conversationTitleById.get(item.id);
                                const accessibleLabel = title || item.title || item.id;
                                const isSelected = undoTargetId === item.id;
                                return (
                                  <li
                                    key={item.id}
                                    className={`flex items-center justify-between gap-2 rounded px-1.5 py-1 ${
                                      isSelected ? 'bg-[var(--bg-elevated)]' : ''
                                    }`}
                                  >
                                    <div className="min-w-0 flex-1">
                                      <div
                                        className={`truncate ${title ? 'text-[var(--text-primary)]' : 'font-mono text-[11px]'}`}
                                        title={item.id}
                                      >
                                        {title || item.id}
                                      </div>
                                      {title && (
                                        <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                                          {item.id}
                                        </div>
                                      )}
                                    </div>
                                    <span className="usage-num shrink-0 text-[var(--text-muted)]">
                                      {item.sizeLabel}
                                    </span>
                                    <button
                                      type="button"
                                      className="usage-limits-refresh"
                                      aria-label={`Restore backup for ${accessibleLabel}`}
                                      onClick={() => void handlePreviewUndo(item.id)}
                                      disabled={undoPreviewingId === item.id || anyMutationBusy}
                                    >
                                      <span>{undoPreviewingId === item.id ? 'Checking…' : 'Restore'}</span>
                                    </button>
                                  </li>
                                );
                              })}
                            </ul>
                          )}

                          {undoPreview && undoTargetId && (
                            <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                              <span className="mr-auto text-[11.5px] text-amber-200">
                                Restore{' '}
                                <strong className="font-medium">
                                  {conversationTitleById.get(undoTargetId) || undoTargetId}
                                </strong>{' '}
                                ({undoPreview.totalSizeLabel})? Turns added since compacting will be lost.
                              </span>
                              <button
                                type="button"
                                className="usage-limits-refresh"
                                onClick={() => {
                                  undoPreviewReqIdRef.current += 1;
                                  setUndoPreview(null);
                                  setUndoTargetId(null);
                                  setUndoPreviewingId(null);
                                }}
                                disabled={anyMutationBusy}
                              >
                                Keep current
                              </button>
                              <button
                                type="button"
                                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-amber-400/50 bg-amber-500/20 px-2.5 text-[12px] font-medium text-amber-100 transition-colors hover:bg-amber-500/30 disabled:opacity-50"
                                onClick={() => void handleConfirmUndo()}
                                disabled={
                                  anyMutationBusy ||
                                  undoPreviewingId !== null ||
                                  !undoPreview?.previewToken ||
                                  !undoTargetId
                                }
                              >
                                <RotateCcw size={12} />
                                <span>{restoring ? 'Restoring…' : 'Confirm restore'}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {backupPanel === 'delete' && deleteBackupsPreview && (
                        <>
                          {deleteBackupsPreview.totalMatched === 0 ? (
                            <p className="usage-empty-note">No pre-compact backups found.</p>
                          ) : (
                            <div className="rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-[12px]">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-medium text-[var(--text-primary)]">
                                  Will delete {plural(deleteBackupsPreview.totalMatched, 'pre-compact backup')}{' '}
                                  <span className="usage-num text-[var(--text-secondary)]">
                                    ({deleteBackupsPreview.totalSizeLabel})
                                  </span>
                                </span>
                                <span className="text-[11px] text-[var(--text-muted)]">
                                  Dry-run preview · compacted conversations stay intact
                                </span>
                              </div>

                              {deleteBackupsPreview.items.length > 0 && (
                                <ul className="mt-2 max-h-36 space-y-1 overflow-y-auto border-t border-[var(--border-subtle)] pt-2 text-[11.5px] text-[var(--text-secondary)]">
                                  {deleteBackupsPreview.items.slice(0, 8).map((item) => {
                                    const title = conversationTitleById.get(item.id);
                                    return (
                                      <li key={item.id} className="flex items-center justify-between gap-3">
                                        <span
                                          className={`min-w-0 flex-1 truncate ${title ? '' : 'font-mono text-[11px]'}`}
                                          title={item.id}
                                        >
                                          {title || item.id}
                                        </span>
                                        <span className="usage-num w-16 shrink-0 text-right">{item.sizeLabel}</span>
                                      </li>
                                    );
                                  })}
                                  {deleteBackupsPreview.items.length > 8 && (
                                    <li className="text-[11px] text-[var(--text-muted)]">
                                      +{plural(deleteBackupsPreview.items.length - 8, 'more backup')}
                                    </li>
                                  )}
                                </ul>
                              )}

                              <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                                {!confirmingDeleteBackups ? (
                                  <>
                                    <button
                                      type="button"
                                      className="usage-limits-refresh"
                                      onClick={() => {
                                        backupPanelReqIdRef.current += 1;
                                        setDeleteBackupsPreview(null);
                                        setBackupPanel('none');
                                      }}
                                      disabled={anyMutationBusy}
                                    >
                                      Cancel
                                    </button>
                                    <button
                                      type="button"
                                      className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-2.5 text-[12px] font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger)]/20 disabled:opacity-50"
                                      onClick={() => setConfirmingDeleteBackups(true)}
                                      disabled={anyMutationBusy}
                                    >
                                      <Trash2 size={12} />
                                      <span>
                                        Delete {plural(deleteBackupsPreview.totalMatched, 'backup')}…
                                      </span>
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    <span className="mr-auto text-[11.5px] text-[var(--danger)]">
                                      Permanently delete {plural(deleteBackupsPreview.totalMatched, 'backup')} (
                                      {deleteBackupsPreview.totalSizeLabel})? Compaction cannot be undone afterward.
                                    </span>
                                    <button
                                      type="button"
                                      className="usage-limits-refresh"
                                      onClick={() => setConfirmingDeleteBackups(false)}
                                      disabled={anyMutationBusy}
                                    >
                                      Keep
                                    </button>
                                    <button
                                      type="button"
                                      className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--danger)] px-2.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                                      onClick={() => void handleDeleteBackupsConfirmed()}
                                      disabled={anyMutationBusy}
                                    >
                                      <Trash2 size={12} />
                                      <span>{deletingBackups ? 'Deleting…' : 'Confirm delete'}</span>
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="mt-3 space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-[12px] font-medium text-[var(--text-primary)]">
                      Disk-usage warning threshold
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      Show a reminder in Settings when Antigravity local storage exceeds this size.
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <SelectMenu
                      label="Antigravity disk-usage warning threshold"
                      value={thresholdSelectValue}
                      options={THRESHOLD_MENU_OPTIONS}
                      onChange={handleThresholdMenuChange}
                      compact
                    />
                  </div>
                </div>

                {customThresholdMode && (
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <input
                      type="text"
                      aria-label="Custom Antigravity storage threshold"
                      placeholder="e.g. 750 MB or 1.5 GB"
                      value={customThresholdDraft}
                      onChange={(event) => {
                        setCustomThresholdDraft(event.target.value);
                        if (customThresholdError) setCustomThresholdError(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          handleApplyCustomThreshold();
                        }
                      }}
                      className="h-7 w-44 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)]"
                    />
                    <button
                      type="button"
                      className="usage-limits-refresh"
                      onClick={handleApplyCustomThreshold}
                    >
                      Apply
                    </button>
                    {customThresholdError && (
                      <span className="w-full text-right text-[11px] text-[var(--danger)]" role="alert">
                        {customThresholdError}
                      </span>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between gap-3 pt-1">
                  <div className="min-w-0 flex-1">
                    <div className="text-[12px] font-medium text-[var(--text-primary)]">
                      Sync thread deletion to Antigravity
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      Opt in to also delete the matching local Antigravity conversation when deleting a thread.
                      Sessions shared with other active threads are always preserved.
                    </div>
                  </div>
                  <label
                    className="provider-toggle shrink-0"
                    title="Also delete the local Antigravity conversation when deleting a thread"
                  >
                    <input
                      type="checkbox"
                      aria-label="Sync thread deletion to Antigravity"
                      checked={syncDeleteEnabled}
                      onChange={(event) =>
                        setProviderOptions('antigravity', {
                          antigravitySyncDeleteOnThreadDelete: event.target.checked,
                        })
                      }
                    />
                    <span />
                  </label>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
});
