import React from 'react';
import { FileDiff, LogIn, RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { defaultDurangoWorkspaceSettings, useOrionStore } from '../store';
import type { DurangoCliStatus, DurangoLegacyDebris, DurangoWorkspacePruneVerdict } from '../types';
import { confirmDialog } from './ConfirmDialog';
import { pendingTurns } from './pendingTurns';

const STALE_THRESHOLD_MS = 3 * 24 * 60 * 60 * 1000;

const formatBytes = (bytes: number | null) => {
  if (bytes === null || !Number.isFinite(bytes)) return null;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
};

const isStaleKept = (verdict: DurangoWorkspacePruneVerdict): boolean => {
  if (verdict.remove) return false;
  if ('stale' in verdict && verdict.stale) return true;
  if (!verdict.lastUsedAt) return false;
  const age = Date.now() - Date.parse(verdict.lastUsedAt);
  if (!Number.isFinite(age) || age < STALE_THRESHOLD_MS) return false;
  // On older bundled CLIs without `stale`, match only explicit unlanded-edit or
  // open-change reasons — never process-inspection failures (e.g. on Windows).
  return /^has \d+ edit|^change chg_|^has edits that/.test(verdict.reason);
};

const removableLabel: Record<string, string> = {
  merged: 'change merged',
  abandoned: 'change abandoned',
  'in-main': 'edits already in main',
  idle: 'idle with no edits',
  interrupted: 'interrupted setup',
  missing: 'directory missing',
};

// Settings → Workspaces: automatic Durango workspaces (docs/workspaces.md)
// and the durango-code CLI bundled with the app. The CLI status is main
// process state (the launcher directory, the CLI's own sign-in), so this
// panel fetches it when mounted rather than mirroring it in the store.
const WorkspacesSettings = React.memo(function WorkspacesSettings() {
  const settings = useOrionStore((state) => state.durangoWorkspaceSettings ?? defaultDurangoWorkspaceSettings);
  const setSettings = useOrionStore((state) => state.setDurangoWorkspaceSettings);
  const [cli, setCli] = React.useState<DurangoCliStatus | null>(null);
  const [signingIn, setSigningIn] = React.useState(false);
  const [signInError, setSignInError] = React.useState<string | null>(null);
  const [debris, setDebris] = React.useState<DurangoLegacyDebris[]>([]);
  const [cleaningDebrisPath, setCleaningDebrisPath] = React.useState<string | null>(null);
  const [scanning, setScanning] = React.useState(false);
  const [pruning, setPruning] = React.useState(false);
  const [scanError, setScanError] = React.useState<string | null>(null);
  const [scanResult, setScanResult] = React.useState<{
    removable: Array<DurangoWorkspacePruneVerdict & { remove: true }>;
    stale: Array<DurangoWorkspacePruneVerdict & { remove: false }>;
    totalKept: number;
    checkMainUnsupported: boolean;
  } | null>(null);
  const [diffByPath, setDiffByPath] = React.useState<
    Record<string, { loading: boolean; text?: string; error?: string; fingerprint?: string | null; truncated?: boolean }>
  >({});
  const [discardingPath, setDiscardingPath] = React.useState<string | null>(null);

  const runningWorkspacePaths = React.useCallback(() => {
    const threads = useOrionStore.getState().threads;
    return [
      ...new Set(
        threads.flatMap((thread) =>
          (thread.status === 'running' || pendingTurns.has(thread.id)) && thread.durangoWorkspace?.path
            ? [thread.durangoWorkspace.path]
            : []
        )
      ),
    ];
  }, []);

  const refreshDebris = React.useCallback(async () => {
    const result = await window.orion?.inspectDurangoWorkspaceDebris?.().catch(() => null);
    if (result?.ok && Array.isArray(result.items)) setDebris(result.items);
  }, []);

  const refresh = React.useCallback(async () => {
    const status = await window.orion?.durangoCliStatus?.().catch(() => null);
    setCli(status ?? null);
    await refreshDebris();
  }, [refreshDebris]);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  const scanWorkspaces = React.useCallback(async () => {
    if (!window.orion?.pruneDurangoWorkspaces) return;
    setScanning(true);
    setScanError(null);
    setDiffByPath({});
    try {
      const [plan] = await Promise.all([
        window.orion.pruneDurangoWorkspaces({
          dryRun: true,
          checkMain: true,
          keep: runningWorkspacePaths(),
        }),
        refreshDebris(),
      ]);
      if (!plan.ok) {
        setScanError(plan.error ?? 'Could not inspect workspaces.');
        return;
      }
      setScanResult({
        removable: plan.removed.filter((item): item is DurangoWorkspacePruneVerdict & { remove: true } => item.remove),
        stale: plan.kept.filter((item): item is DurangoWorkspacePruneVerdict & { remove: false } => !item.remove && isStaleKept(item)),
        totalKept: plan.kept.length,
        checkMainUnsupported: plan.checkMainUnsupported === true,
      });
    } catch (error) {
      setScanError(error instanceof Error ? error.message : String(error));
    } finally {
      setScanning(false);
    }
  }, [refreshDebris, runningWorkspacePaths]);

  const pruneSafe = async () => {
    if (!window.orion?.pruneDurangoWorkspaces || !scanResult?.removable.length) return;
    setPruning(true);
    try {
      const result = await window.orion.pruneDurangoWorkspaces({
        dryRun: false,
        checkMain: true,
        only: scanResult.removable.map((item) => item.path),
        keep: runningWorkspacePaths(),
      });
      if (!result.ok) {
        toast.error('Could not prune workspaces', { description: result.error });
      } else if (result.removed.length > 0) {
        toast.success(`Removed ${result.removed.length} workspace${result.removed.length === 1 ? '' : 's'}`);
      }
      await scanWorkspaces();
    } finally {
      setPruning(false);
    }
  };

  const toggleDiff = async (workspacePath: string) => {
    if (diffByPath[workspacePath] && !diffByPath[workspacePath].loading) {
      setDiffByPath((current) => {
        const next = { ...current };
        delete next[workspacePath];
        return next;
      });
      return;
    }
    if (!window.orion?.diffDurangoWorkspace) return;
    setDiffByPath((current) => ({ ...current, [workspacePath]: { loading: true } }));
    try {
      const res = await window.orion.diffDurangoWorkspace({ path: workspacePath });
      if (!res.ok) {
        const error = 'error' in res ? res.error : undefined;
        setDiffByPath((current) => ({ ...current, [workspacePath]: { loading: false, error: error || 'Could not load diff.' } }));
        return;
      }
      const parts = [res.status, res.stat, res.diff].filter((part) => part.trim().length > 0);
      setDiffByPath((current) => ({
        ...current,
        [workspacePath]: {
          loading: false,
          text: parts.join('\n\n') || '(no diff against base)',
          fingerprint: res.fingerprint,
          truncated: res.truncated,
        },
      }));
    } catch (error) {
      setDiffByPath((current) => ({
        ...current,
        [workspacePath]: { loading: false, error: error instanceof Error ? error.message : String(error) },
      }));
    }
  };

  const discardWorkspace = async (verdict: DurangoWorkspacePruneVerdict) => {
    if (!window.orion?.removeDurangoWorkspace) return;
    if (runningWorkspacePaths().includes(verdict.path)) {
      toast.warning(`Workspace ${verdict.name} is currently in use by a running thread.`);
      return;
    }
    const confirmed = await confirmDialog({
      title: `Discard workspace ${verdict.name}?`,
      description: `This permanently deletes ${verdict.path} and any unlanded edits inside it.`,
      confirmLabel: 'Discard workspace',
    });
    if (!confirmed) return;
    if (runningWorkspacePaths().includes(verdict.path)) {
      toast.warning(`Workspace ${verdict.name} became active while confirming; keeping it.`);
      return;
    }
    const reviewedFingerprint = diffByPath[verdict.path]?.fingerprint ?? undefined;
    setDiscardingPath(verdict.path);
    try {
      const result = await window.orion.removeDurangoWorkspace({
        name: verdict.name,
        repo: verdict.repo,
        path: verdict.path,
        force: true,
        expectedPath: verdict.path,
        expectedCreatedAt: verdict.createdAt ?? undefined,
        expectedFingerprint: reviewedFingerprint ?? undefined,
      });
      if (!result.ok) {
        toast.error(`Could not remove ${verdict.name}`, { description: result.error });
        if (result.changed) await scanWorkspaces();
      } else {
        toast.success(`Removed workspace ${verdict.name}`);
        await scanWorkspaces();
      }
    } finally {
      setDiscardingPath(null);
    }
  };

  const cleanDebris = async (item: DurangoLegacyDebris) => {
    if (!window.orion?.cleanDurangoWorkspaceDebris) return;
    const sizeLabel = formatBytes(item.bytes);
    const confirmed = await confirmDialog({
      title: `Remove ${item.kind === 'legacy-backup' ? 'legacy backup' : 'legacy .rifts folder'}?`,
      description: `Permanently delete ${item.path}${sizeLabel ? ` (${sizeLabel})` : ''}.`,
      confirmLabel: 'Remove',
    });
    if (!confirmed) return;
    setCleaningDebrisPath(item.path);
    try {
      const result = await window.orion.cleanDurangoWorkspaceDebris({ targetPath: item.path });
      if (!result.ok) {
        toast.error('Could not remove legacy folder', { description: result.error });
      } else {
        toast.success(`Removed ${item.path}`);
        await refreshDebris();
      }
    } finally {
      setCleaningDebrisPath(null);
    }
  };

  const signIn = async () => {
    if (!window.orion?.durangoCliSignIn) return;
    setSigningIn(true);
    setSignInError(null);
    try {
      const result = await window.orion.durangoCliSignIn();
      if (!result.signedIn) setSignInError(result.error ?? 'The CLI could not be signed in.');
      await refresh();
    } finally {
      setSigningIn(false);
    }
  };

  const cliUser = cli?.user?.name ?? cli?.user?.email ?? null;

  return (
    <>
      <div className="settings-group-label">Durango workspaces</div>
      <div className="settings-group">
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">Create a workspace before each new thread starts</div>
            <div className="setting-label-desc">
              In repositories with a durango.toml, agents create their own workspace (<code>durango-code ws new</code>
              , the bundled durango-workspaces skill) once they start changing code: an instant copy of the repository
              with its dependencies and its own port block, so parallel threads never edit the same checkout. Questions
              and quick look-ups get an answer right away. Turn this on to have Durango Code create one before every
              new thread&apos;s first message instead. Threads that already ran keep their directory.
            </div>
          </div>
          <label className="provider-toggle" title="Create a workspace before each new thread starts">
            <input
              type="checkbox"
              checked={settings.enabled}
              onChange={(e) => setSettings({ enabled: e.target.checked })}
            />
            <span />
          </label>
        </div>
      </div>

      <div className="settings-group-label">Durango Code CLI</div>
      <div className="settings-group">
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">Bundled CLI{cli?.version ? ` v${cli.version}` : ''}</div>
            <div className="setting-label-desc">
              {cli && !cli.available
                ? 'This build does not include the durango-code CLI.'
                : 'Agents and the terminal can run durango-code (also ds) without installing it: Durango Code adds it to their PATH. A CLI you installed yourself takes precedence.'}
              {cli?.binDir && (
                <>
                  {' '}
                  <code>{cli.binDir}</code>
                </>
              )}
            </div>
          </div>
        </div>
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">CLI sign-in</div>
            <div className="setting-label-desc">
              {cli?.signedIn
                ? cli.credentialSource === 'environment'
                  ? 'The CLI uses the DURANGO_CODE_TOKEN from your environment.'
                  : `The CLI is signed in${cliUser ? ` as ${cliUser}` : ''}. Sign it out with durango-code logout.`
                : 'Agents need a signed-in CLI to open and land changes. Sign it in with your Durango Code account — the same as running durango-code login.'}
              {signInError && <span className="block text-[var(--danger)]">{signInError}</span>}
            </div>
          </div>
          {cli && !cli.signedIn && (
            <div className="setting-row-actions">
              <button
                type="button"
                className="provider-auth-button"
                disabled={signingIn || !cli.available}
                onClick={() => void signIn()}
              >
                <LogIn size={13} />
                {signingIn ? 'Signing in…' : 'Sign in the CLI'}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="settings-group-label">Cleanup &amp; stale workspaces</div>
      <div className="settings-group">
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">Check for stale or already-shipped workspaces</div>
            <div className="setting-label-desc">
              Checks for merged, idle, or already-in-main workspaces (<code>ws prune --check-main</code>) and flags
              dirty workspaces untouched for 3+ days so you can inspect their diff or discard them.
              {scanError && <span className="block text-[var(--danger)]">{scanError}</span>}
              {scanResult?.checkMainUnsupported && (
                <span className="block text-[var(--warning)]">
                  Bundled CLI{cli?.version ? ` v${cli.version}` : ''} predates <code>--check-main</code>; edits
                  already shipped to <code>main</code> were not checked.
                </span>
              )}
              {scanResult && scanResult.removable.length === 0 && scanResult.stale.length === 0 && (
                <span className="block text-[var(--text-secondary)]">
                  No removable or stale workspaces found ({scanResult.totalKept} active kept).
                </span>
              )}
            </div>
          </div>
          <div className="setting-row-actions">
            {scanResult && scanResult.removable.length > 0 && (
              <button
                type="button"
                className="provider-auth-button"
                disabled={pruning || scanning}
                onClick={() => void pruneSafe()}
              >
                <Trash2 size={13} />
                {pruning ? 'Pruning…' : `Prune ${scanResult.removable.length} safe`}
              </button>
            )}
            <button
              type="button"
              className="provider-auth-button"
              disabled={scanning || pruning || cli?.available === false}
              onClick={() => void scanWorkspaces()}
            >
              <RefreshCw size={13} className={scanning ? 'animate-spin' : ''} />
              {scanning ? 'Scanning…' : 'Scan'}
            </button>
          </div>
        </div>
        {scanResult?.removable.map((item) => (
          <div key={`rm:${item.path}`} className="setting-row">
            <div className="setting-label">
              <div className="setting-label-title">
                {item.name} <span className="text-[var(--text-muted)]">({item.repoName})</span>
              </div>
              <div className="setting-label-desc">
                Safe to remove: {removableLabel[item.reason] ?? item.reason}
              </div>
            </div>
          </div>
        ))}
        {scanResult?.stale.map((item) => {
          const diff = diffByPath[item.path];
          return (
            <div key={`stale:${item.path}`} className="setting-row flex-col items-stretch gap-2">
              <div className="flex items-center justify-between gap-3">
                <div className="setting-label">
                  <div className="setting-label-title">
                    {item.name} <span className="text-[var(--text-muted)]">({item.repoName})</span>
                  </div>
                  <div className="setting-label-desc">
                    Stale: {item.reason}
                    {item.lastUsedAt ? ` · last touched ${new Date(item.lastUsedAt).toLocaleDateString()}` : ''}
                  </div>
                </div>
                <div className="setting-row-actions">
                  <button
                    type="button"
                    className="provider-auth-button"
                    disabled={diff?.loading || discardingPath === item.path}
                    onClick={() => void toggleDiff(item.path)}
                  >
                    <FileDiff size={13} />
                    {diff?.loading ? 'Loading…' : diff ? 'Hide diff' : 'Diff'}
                  </button>
                  <button
                    type="button"
                    className="provider-auth-button"
                    disabled={discardingPath === item.path}
                    onClick={() => void discardWorkspace(item)}
                  >
                    <Trash2 size={13} />
                    {discardingPath === item.path ? 'Discarding…' : 'Discard'}
                  </button>
                </div>
              </div>
              {diff && !diff.loading && (
                <pre className="max-h-56 overflow-auto rounded bg-[var(--bg-primary)] p-2 text-[11px] leading-snug text-[var(--text-secondary)]">
                  {diff.error ?? diff.text}
                </pre>
              )}
            </div>
          );
        })}
        {debris.map((item) => {
          const sizeLabel = formatBytes(item.bytes);
          return (
            <div key={`debris:${item.path}`} className="setting-row">
              <div className="setting-label">
                <div className="setting-label-title">
                  {item.kind === 'legacy-backup' ? 'Legacy backup' : 'Legacy .rifts directory'}
                  {sizeLabel ? ` (${sizeLabel})` : ''}
                </div>
                <div className="setting-label-desc">
                  <code>{item.path}</code>
                </div>
              </div>
              <div className="setting-row-actions">
                <button
                  type="button"
                  className="provider-auth-button"
                  disabled={cleaningDebrisPath === item.path}
                  onClick={() => void cleanDebris(item)}
                >
                  <Trash2 size={13} />
                  {cleaningDebrisPath === item.path ? 'Removing…' : 'Remove'}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
});

export default WorkspacesSettings;
