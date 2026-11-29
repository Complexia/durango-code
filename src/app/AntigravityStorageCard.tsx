import React from 'react';
import { AlertTriangle, HardDrive, RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  ANTIGRAVITY_STORAGE_THRESHOLD_PRESETS,
  evaluateStorageThreshold,
  formatEditableStorageThreshold,
  nextAntigravityStorageStatusSeq,
  parseStorageThresholdInput,
  thresholdPresetValueForBytes,
} from '../antigravity-storage-helpers.js';
import { AntigravityBrandIcon } from '../providerIcons';
import { useOrionStore } from '../store';
import { SelectMenu } from './SelectMenu';
import type {
  AntigravityConversationsCleanInput,
  AntigravityConversationsCleanResult,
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
        if (result.reason === 'preview-expired' || result.reason === 'preview-stale') {
          setPreview(null);
        }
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
                ? `${plural(status.totalCount, 'conversation')} · ${status.totalSizeLabel}`
                : ''}
          </span>
          <button
            type="button"
            className="usage-icon-button h-6 w-6"
            onClick={() => {
              setPreview(null);
              setConfirming(false);
              void refresh();
            }}
            disabled={loading || deleting}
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
                  <strong className="font-semibold text-amber-100">{thresholdEval.totalLabel}</strong> — above your{' '}
                  <strong className="font-semibold text-amber-100">{thresholdEval.thresholdLabel}</strong> warning
                  threshold.
                </span>
              </div>
              <button
                type="button"
                className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-amber-300/40 bg-amber-400/15 px-2.5 text-[11.5px] font-medium text-amber-100 transition-colors hover:bg-amber-400/25 disabled:opacity-50"
                onClick={() => void handlePreview()}
                disabled={previewing || deleting || status.totalCount === 0}
              >
                <span>{previewing ? 'Previewing…' : 'Preview cleanup'}</span>
              </button>
            </div>
          )}

          {status?.ok && (
            <>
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
                    disabled={previewing || deleting}
                    compact
                    align="left"
                  />
                </div>

                <button
                  type="button"
                  className="usage-limits-refresh"
                  onClick={() => void handlePreview()}
                  disabled={previewing || deleting || status.totalCount === 0}
                >
                  <span>{previewing ? 'Previewing…' : 'Preview cleanup'}</span>
                </button>
              </div>

              {previewError && <p className="usage-empty-note text-[var(--danger)]">{previewError}</p>}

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
                          disabled={deleting}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-2.5 text-[12px] font-medium text-[var(--danger)] transition-colors hover:bg-[var(--danger)]/20 disabled:opacity-50"
                          onClick={() => setConfirming(true)}
                          disabled={deleting}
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
                          disabled={deleting}
                        >
                          Keep
                        </button>
                        <button
                          type="button"
                          className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--danger)] px-2.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                          onClick={() => void handleDeleteConfirmed()}
                          disabled={deleting}
                        >
                          <Trash2 size={12} />
                          <span>{deleting ? 'Deleting…' : 'Confirm delete'}</span>
                        </button>
                      </>
                    )}
                  </div>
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
