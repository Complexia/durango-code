import React from 'react';
import { Cpu, FolderOpen, HardDrive, MemoryStick, RefreshCw } from 'lucide-react';
import type { FleetMachine as Machine, FleetJob as Job } from '../types';
import type { FleetPreference, FleetSettings } from '../store';
import { formatStorageBytes } from '../antigravity-storage-helpers.js';
import { SelectMenu } from './SelectMenu';
import { confirmDialog } from './ConfirmDialog';
import { activeFleetJob, fleetPriorities } from './fleet-preferences';

type Report = Awaited<ReturnType<Window['orion']['fleetStatus']>>;

// Only watch this panel while it is both enabled and visible. Wait for
// each sample to finish so a slow peer cannot build up a queue of polls.
export function useFleetStatus(fleet: FleetSettings | null) {
  const [status, setStatus] = React.useState<Report | null>(null);
  const [pending, setPending] = React.useState(false);
  const [revision, refresh] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    if (!fleet) {
      setStatus(null);
      setPending(false);
      return;
    }
    let disposed = false;
    let running = false;
    let timer: number;
    const sample = async () => {
      window.clearTimeout(timer);
      if (disposed || running || document.hidden) return;
      running = true;
      setPending(true);
      try {
        const report = await window.orion.fleetStatus();
        if (!disposed) setStatus(report);
      } catch (cause) {
        if (!disposed) setStatus({ ok: false, error: cause instanceof Error ? cause.message : 'Could not load Fleet.' });
      } finally {
        if (!disposed) {
          running = false;
          setPending(false);
          timer = window.setTimeout(sample, 10000);
        }
      }
    };
    // Give the engine a moment to apply updated settings.
    timer = window.setTimeout(sample, 250);
    document.addEventListener('visibilitychange', sample);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', sample);
    };
  }, [fleet, revision]);
  return { status: fleet ? status : null, pending, refresh };
}

export function FleetPriority({ name, value, local, onChange }: {
  name: string;
  value: FleetPreference;
  local?: boolean;
  onChange: (preference: FleetPreference) => void;
}) {
  return (
    <SelectMenu
      label={`Scheduling preference for ${name}`}
      align={local ? 'right' : 'left'}
      className={local ? 'ml-auto' : undefined}
      options={fleetPriorities}
      value={value}
      onChange={(preference) => onChange(preference as FleetPreference)}
      compact
    />
  );
}

export function FleetCapacity({ machine }: { machine?: Machine }) {
  const capacity = machine?.capacity;
  if (!machine || !capacity) return machine?.reason ? <div className="setting-label-desc">{machine.reason}</div> : null;
  const { platform, arch, cores, idleCores, availableBytes, totalBytes, diskBytes, gpus, running, slots, freeSlots } = capacity;
  const system = platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform === 'linux' ? 'Linux' : platform;
  return (
    <>
      <div className="setting-label-desc">
        {system} {arch} · {freeSlots} of {slots} {slots === 1 ? 'slot' : 'slots'} free · {running} running
        {capacity.activeThreads != null && ` · ${capacity.activeThreads} active ${capacity.activeThreads === 1 ? 'thread' : 'threads'}`}
        {capacity.onBattery && ' · On battery'}
      </div>
      <div className="fleet-capacity">
        <span><Cpu size={13} /> {Number(idleCores.toFixed(1))}/{cores} cores idle</span>
        <span><MemoryStick size={13} /> {formatStorageBytes(availableBytes)} of {formatStorageBytes(totalBytes)} available</span>
        <span><HardDrive size={13} /> {formatStorageBytes(diskBytes)} free</span>
      </div>
      {(gpus.length > 0 || capacity.gpuBusy) && (
        <div className="setting-label-desc">{[...gpus, capacity.gpuBusy && 'GPU reserved'].filter(Boolean).join(' · ')}</div>
      )}
      {machine.reason && <div className="setting-label-desc">{machine.reason}</div>}
    </>
  );
}

type Storage = NonNullable<Report['storage']>;

export async function cleanFleetStorage(storage: Storage, clean: Window['orion']['fleetClean']) {
  if (!storage.completed || !storage.reclaimableBytes) return;
  const confirmed = await confirmDialog({
    title: 'Delete completed job files?',
    description: `This will permanently delete logs and outputs for all finished Fleet jobs on this machine (${formatStorageBytes(storage.reclaimableBytes)}).`,
    detail: 'Active jobs, agent workspaces and files on other machines will be kept.',
    tone: 'danger',
    confirmLabel: 'Delete files',
    focusCancel: true,
  });
  if (confirmed) return clean();
}

function FleetStorage({ storage, refresh }: { storage: Storage; refresh: () => void }) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const cleanup = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await cleanFleetStorage(storage, window.orion.fleetClean);
      if (!result) return;
      if (!result.ok) setError(result.error || 'Could not clean up job files.');
      else setNotice(result.removed === 0 ? 'No files to delete.' : 'Finished job files deleted.');
      refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not clean up job files.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="setting-row fleet-flex-row">
      <div className="setting-label">
        <div className="setting-label-title">Local job storage</div>
        <div className="setting-label-desc">
          {formatStorageBytes(storage.bytes)} used · {formatStorageBytes(storage.reclaimableBytes)} can be cleared
          {storage.completed > 0 && ` from ${storage.completed} finished ${storage.completed === 1 ? 'job' : 'jobs'}`}
        </div>
        {notice && <div role="status" className="setting-label-desc">{notice}</div>}
        {error && <div role="alert" className="setting-label-desc setting-update-error">{error}</div>}
      </div>
      <button type="button" className="btn small secondary" onClick={() => void cleanup()}
        disabled={busy || !storage.completed || !storage.reclaimableBytes}>
        Clean up…
      </button>
    </div>
  );
}

// Remember only the byte cursors for earlier pages. A multi-megabyte log
// never needs to be held in memory or rendered all at once.
type LogPage = { offsets: number[]; text: string; next: number; end: boolean };
type LogAction = 'next' | 'previous' | 'refresh';

export async function fleetLogPage(
  id: string,
  read: Window['orion']['fleetLogs'],
  previous?: LogPage,
  action: LogAction = 'refresh'
): Promise<LogPage> {
  let offsets = previous?.offsets ?? [0];
  if (action === 'next' && previous) offsets = [...offsets, previous.next];
  if (action === 'previous' && offsets.length > 1) offsets = offsets.slice(0, -1);
  const offset = offsets[offsets.length - 1];
  const result = await read(id, offset);
  if (!result.ok) throw new Error(result.error || 'Could not read job logs.');
  const next = result.next ?? offset;
  if (action === 'next' && previous && next === offset) return { ...previous, end: true };
  return { offsets, text: result.text ?? '', next, end: next <= offset };
}

function FleetLog({ job, panelId }: { job: Job; panelId: string }) {
  const [page, setPage] = React.useState<LogPage>();
  const [busy, setBusy] = React.useState(true);
  const [error, setError] = React.useState('');
  const load = async (action: LogAction) => {
    setBusy(true);
    setError('');
    try {
      setPage(await fleetLogPage(job.id, window.orion.fleetLogs, page, action));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not read job logs.');
    } finally {
      setBusy(false);
    }
  };
  React.useEffect(() => { void load('refresh'); }, []);
  return (
    <div className="fleet-log" id={panelId} aria-busy={busy}>
      <div className="fleet-log-toolbar">
        <span role="status" className="setting-label-desc">
          {busy ? 'Reading logs…' : page?.text ? `Page ${page.offsets.length}${page.end ? ' · End of log' : ''}` :
            !error && (activeFleetJob(job.status) ? 'No log output yet.' : 'No log output.')}
        </span>
        <button type="button" className="btn small secondary" disabled={busy || !page || page.offsets.length < 2}
          onClick={() => void load('previous')}>Previous</button>
        <button type="button" className="btn small secondary" disabled={busy || !page || page.end}
          onClick={() => void load('next')}>Next</button>
        <button type="button" className="settings-item-action" disabled={busy} aria-label={`Refresh logs for ${job.label}`}
          title="Refresh this page" onClick={() => void load('refresh')}><RefreshCw size={13} /></button>
      </div>
      {error && <div role="alert" className="setting-label-desc setting-update-error">{error}</div>}
      {page?.text && <pre key={page.offsets.length} tabIndex={0} aria-label={`Logs for ${job.label}`}>{page.text}</pre>}
    </div>
  );
}

function FleetJob({ job, refresh, formatCheckedTime }: {
  job: Job;
  refresh: () => void;
  formatCheckedTime: (iso: string) => string;
}) {
  const [showLog, setShowLog] = React.useState(false);
  const logId = React.useId();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const run = async (action: 'cancel' | 'open') => {
    const fallback = action === 'cancel' ? 'Could not cancel the job.' : 'Could not open outputs.';
    setError('');
    setBusy(true);
    try {
      const result = action === 'cancel'
        ? await window.orion.fleetCancel(job.id)
        : await window.orion.fleetOpenOutputs(job.id);
      if (!result.ok) setError(result.error || fallback);
      if (action === 'cancel') refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : fallback);
    } finally {
      setBusy(false);
    }
  };
  const active = activeFleetJob(job.status);
  const statusClass = job.status === 'succeeded' ? 'connected' :
    ['failed', 'timed_out', 'lost', 'unreachable'].includes(job.status) ? 'error' : active ? 'connecting' : '';
  return (
    <div className="setting-row fleet-flex-row">
      <div className="setting-label">
        <div className="setting-label-title" title={job.id}>
          {job.label}
          <span className={`remote-status-chip ${statusClass}`}>{job.status.replaceAll('_', ' ')}</span>
        </div>
        <div className="setting-label-desc">
          {job.incoming ? (job.machineName ? `Received from ${job.machineName} · ` : 'Received · ') :
            job.machineName && `${job.machineName} · `}
          {formatCheckedTime(new Date(job.createdAt).toISOString())}
          {job.threadId && <span title={job.threadId}> · Thread {job.threadId.slice(0, 8)}</span>}
          {job.treeOid && <span title={job.treeOid}> · Tree {job.treeOid.slice(0, 8)}</span>}
        </div>
        {job.reason && <div className="setting-label-desc">{job.reason}</div>}
        {job.error && job.error !== job.reason && <div className="setting-label-desc setting-update-error">{job.error}</div>}
        {error && <div role="alert" className="setting-label-desc setting-update-error">{error}</div>}
      </div>
      <div className="setting-row-actions">
        <button type="button" className="btn small secondary" onClick={() => setShowLog(!showLog)}
          aria-expanded={showLog} aria-controls={showLog ? logId : undefined}
          aria-label={`${showLog ? 'Hide' : 'Show'} logs for ${job.label}`}>
          {showLog ? 'Hide logs' : 'Logs'}
        </button>
        {!job.incoming && job.outputsDir && (
          <button type="button" className="btn small secondary" disabled={busy}
            onClick={() => void run('open')} title={job.outputsDir} aria-label={`Open outputs for ${job.label}`}>
            <FolderOpen size={13} /> Open outputs
          </button>
        )}
        {active && (
          <button type="button" className="btn small secondary" onClick={() => void run('cancel')} disabled={busy}
            aria-label={`Cancel ${job.label}`}>
            {busy ? 'Cancelling…' : 'Cancel'}
          </button>
        )}
      </div>
      {showLog && <FleetLog job={job} panelId={logId} />}
    </div>
  );
}

export function FleetJobs({ status, pending, refresh, formatCheckedTime }: ReturnType<typeof useFleetStatus> & {
  formatCheckedTime: (iso: string) => string;
}) {
  const [all, setAll] = React.useState(false);
  const jobs = [...(status?.jobs ?? [])].sort((a, b) =>
    Number(activeFleetJob(b.status)) - Number(activeFleetJob(a.status)) || b.createdAt - a.createdAt
  );
  const active = jobs.filter((job) => activeFleetJob(job.status)).length;
  const limit = all ? jobs.length : Math.max(4, active);
  return (
    <>
      <div className="settings-group-label fleet-heading">
        <span>Fleet jobs{active ? ` · ${active} active` : ''}</span>
        <button type="button" className="settings-item-action" disabled={pending}
          title="Refresh machines and jobs" aria-label="Refresh machines and jobs" onClick={refresh}>
          <RefreshCw size={13} className={pending ? 'spinning' : ''} />
        </button>
      </div>
      <div className="settings-group">
        {!jobs.length && (
          <div className="setting-row">
            <div className="setting-label-desc">
              {!status ? 'Checking Fleet…' : !status.ok ? status.error || 'Could not load Fleet.' : 'Jobs sent and received on this machine will appear here.'}
            </div>
          </div>
        )}
        {jobs.slice(0, limit).map((job) => (
          <FleetJob key={job.id} job={job} formatCheckedTime={formatCheckedTime} refresh={refresh} />
        ))}
        {jobs.length > Math.max(4, active) && (
          <div className="setting-row">
            <button type="button" className="btn small secondary" onClick={() => setAll(!all)}>
              {all ? 'Show fewer' : `Show all ${jobs.length} jobs`}
            </button>
          </div>
        )}
        {status?.storage && <FleetStorage storage={status.storage} refresh={refresh} />}
      </div>
    </>
  );
}
