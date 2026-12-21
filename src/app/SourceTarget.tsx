import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, GitBranch, GitPullRequest, Loader2, Plus, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';
import { SourceBranchesDialog } from './SourceBranchesDialog';
import type { SourceBranches } from '../types';
import type { Thread } from '../store';

type Pending = Thread['sourceTarget'];
type Props = {
  projectPath: string;
  repoId?: string;
  initialBranch?: string;
  automatic?: boolean;
  onSelect?: (target: Pending, createNow: boolean) => Promise<void>;
  onClose: () => void;
  onCreated?: (branch: string) => void;
};

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

// Keep a Source destination distinct from the local Git branch. Opening the
// picker is the first operation that reads remote refs or starts the CLI.
export function SourceTargetControl({ projectPath, pending, canStart, automatic, disabled, onSelect }: {
  projectPath: string;
  pending: Pending;
  canStart: boolean;
  disabled: boolean;
  automatic: boolean;
  onSelect: NonNullable<Props['onSelect']>;
}) {
  const [checkout, setCheckout] = useState<{ eligible: boolean; repoId: string }>();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let active = true;
    void window.orion?.durangoSourceCheckout?.({ projectPath }).then((result) => {
      if (active && result.ok) setCheckout(result);
    }).catch(() => {});
    return () => { active = false; };
  }, [projectPath]);
  if (!checkout && !pending) return null;
  const selecting = Boolean((canStart && checkout?.eligible) || pending);
  return (
    <div className="shell-branch-control">
      <button type="button" className="shell-branch-trigger" disabled={disabled}
        aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}
        title={selecting ? 'Choose a Source target for this thread’s workspace' : 'Open a Source change from this checkout'}>
        <GitPullRequest size={14} className="shrink-0" />
        <span className="truncate">{selecting ? (automatic || pending ? `Target · ${pending?.branch ?? 'Default'}` : 'Source workspace') : 'Create change'}</span>
        <ChevronDown size={13} className="shrink-0" />
      </button>
      {open && <SourceTargetDialog projectPath={projectPath} repoId={checkout?.repoId ?? pending?.repoId}
        initialBranch={pending?.branch} automatic={automatic} onSelect={selecting ? onSelect : undefined} onClose={() => setOpen(false)} />}
    </div>
  );
}

export function SourceTargetDialog({ projectPath, repoId, initialBranch, automatic, onSelect, onClose, onCreated }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const choosingWorkspace = Boolean(onSelect);
  const [refs, setRefs] = useState<SourceBranches>();
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState('');
  const [selection, setSelection] = useState(initialBranch);
  const [creatingBranch, setCreatingBranch] = useState(false);
  const [name, setName] = useState('');
  const [showChangeForm, setChange] = useState(false);
  const change = !onSelect || showChangeForm;
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [publicDescription, setPublicDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    let active = true;
    setRefs(undefined);
    setCreatingBranch(false);
    setError('');
    void (async () => {
      const bridge = window.orion!;
      const checkout = repoId ? { ok: true as const, repoId } : await bridge.durangoSourceCheckout({ projectPath });
      if (!checkout.ok) throw new Error(checkout.error);
      const result = await bridge.durangoSourceBranches({ projectPath, repoId: checkout.repoId, forWorkspace: choosingWorkspace });
      if (!result.ok) throw new Error(result.error);
      if (!choosingWorkspace && initialBranch && result.targetBranch !== initialBranch) {
        throw new Error('The workspace target has changed. Check the workspace before opening a change.');
      }
      if (active) {
        if (result.defaultOnly) setChange(false);
        setRefs(result);
      }
    })().catch((e) => { if (active) setError(errorMessage(e)); });
    return () => { active = false; };
  }, [projectPath, repoId, reload, initialBranch, choosingWorkspace]);

  const locked = change ? refs?.targetBranch : undefined;
  const target = locked ?? selection ?? refs?.defaultBranch;
  const selected = refs?.branches.find((item) => item.name === target);
  const canSubmit = refs?.canTarget || (refs?.defaultOnly && !change && !creatingBranch && target === refs.defaultBranch);
  const matches = refs?.branches.filter((item) => refs.defaultOnly || item.name.toLowerCase().includes(query.trim().toLowerCase()));
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !refs || !selected || !canSubmit) return;
    setError('');
    setBusy(true);
    const checkout = { projectPath, repoId: refs.repoId };
    try {
      if (creatingBranch) {
        const result = await window.orion!.createDurangoSourceBranch({
          ...checkout, name: name.trim(), from: selected.name, expectedFromOid: selected.oid,
        });
        if (!result.ok) throw new Error(result.error);
        setRefs({ ...refs, branches: [result.branch, ...refs.branches] });
        setSelection(result.branch.name);
        setQuery('');
        setName('');
        setCreatingBranch(false);
        toast.success(`Created Source branch ${result.branch.name}`);
      } else if (change) {
        const result = await window.orion!.createDurangoSourceChange({
          ...checkout, targetBranch: selected.name, title, description, publicDescription,
        });
        if (!result.ok) throw new Error(result.error);
        toast.success(`Opened ${result.changeId} for ${result.branch}`, {
          action: result.url ? { label: 'Open', onClick: () => void window.orion?.openExternalUrl(result.url!) } : undefined,
        });
        onCreated?.(result.branch);
        onClose();
      } else {
        if (!onSelect) throw new Error('The thread changed. Reopen the workspace picker.');
        await onSelect({
          ...checkout, branch: selected.name, isDefault: selected.name === refs.defaultBranch,
        }, !automatic);
        onClose();
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return createPortal(
    <dialog ref={dialog} className="source-target-dialog" aria-label={change ? 'Create change' : 'Workspace target'}
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
      <form onSubmit={submit}>
        <header className="flex items-center gap-2">
          <GitPullRequest size={17} />
          <h2 className="flex-1 text-sm font-semibold">{change ? 'Create change' : 'Workspace target'}</h2>
          {refs && !refs.defaultOnly && <button type="button" aria-haspopup="dialog" disabled={busy} onClick={() => setBrowsing(true)}>
            <GitBranch size={14} /> Branches
          </button>}
          <button type="button" disabled={busy} aria-label="Refresh branches" title="Refresh branches" onClick={() => setReload((n) => n + 1)}><RefreshCw size={14} /></button>
          <button type="button" disabled={busy} aria-label="Close" onClick={onClose}><X size={16} /></button>
        </header>
        <p className="break-all text-xs text-[var(--text-secondary)]">{refs?.gitRoot ?? projectPath}</p>
        {!refs && !error && <p role="status">Loading Source branches…</p>}
        {refs && <>
          {refs.defaultOnly ? <p role="status">Only the default branch is available for this workspace.</p>
            : !refs.canTarget && <p role="status">{refs.writeNotice}</p>}
          {change && refs.changeId ? <p role="status">This checkout already holds {refs.changeId}. Open another workspace to target a different branch.</p> : <>
            {!locked && <>
              {!refs.defaultOnly && <input type="search" aria-label="Find a Source branch" autoFocus placeholder="Find a Source branch" value={query} onChange={(e) => setQuery(e.target.value)} />}
              <div className="overflow-y-auto max-h-40" role="group" aria-label="Source branches">
                {matches?.map((item) => (
                  <button className="branch-picker-item" key={item.name} title={item.name} type="button" disabled={busy}
                    aria-pressed={target === item.name} onClick={() => { setSelection(item.name); setError(''); }}>
                    <GitBranch size={13} className="shrink-0" />
                    <span className="flex-1 truncate">{item.name}</span>
                    {item.name === refs.defaultBranch && <span className="text-xs text-[var(--text-secondary)]">Default</span>}
                    <code>{item.oid.slice(0, 7)}</code>
                    {item.name === target ? <Check size={14} className="text-[var(--accent)]" /> : <span className="size-3.5" />}
                  </button>
                ))}
                {!matches?.length && <p className="branch-picker-empty">No matching branches.</p>}
              </div>
              {!refs.defaultOnly && !creatingBranch && <button type="button" className="branch-picker-item" disabled={busy || !selected || !refs.canTarget}
                onClick={() => { setCreatingBranch(true); setName(query.trim()); setError(''); }}>
                <Plus size={14} /> New Source branch
              </button>}
            </>}
            {selected ? !refs.defaultOnly && <p className="break-all">
              {creatingBranch ? 'Start from' : 'Land on'} <strong>{selected.name}</strong> · <code title={selected.oid}>{selected.oid.slice(0, 10)}</code>
              {!creatingBranch && target !== refs.defaultBranch && <span className="block text-[var(--text-secondary)]">Landing here does not deploy.</span>}
            </p> : <p role="alert">Branch “{target}” is unavailable. Refresh or choose another branch.</p>}
            {creatingBranch ? <label>New branch name<input autoFocus required value={name} disabled={busy} onChange={(e) => setName(e.target.value)} /></label>
              : change ? <>
                <label>Title<input required value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} /></label>
                <label>Description<textarea rows={3} required value={description} disabled={busy} onChange={(e) => setDescription(e.target.value)} /></label>
                <label>Public description (for published paths)<textarea rows={2} value={publicDescription} disabled={busy} onChange={(e) => setPublicDescription(e.target.value)} /></label>
                <p className="text-[var(--text-secondary)]">Runs fast checks and opens all changes in this checkout for review. You can land separately.</p>
              </> : <p className="text-[var(--text-secondary)]">{automatic ? 'Your first message starts' : 'Create'} an isolated workspace on this branch. The local Git checkout stays separate.</p>}
          </>}
        </>}
        {error && <p role="alert" className="break-words text-[var(--danger)]">{error}</p>}
        <footer className="flex items-center justify-end flex-wrap gap-2">
          {onSelect && refs && !refs.defaultOnly && !creatingBranch && <button type="button" className="mr-auto" disabled={busy} onClick={() => {
            setChange(!change); setError(''); setQuery('');
          }}>{change ? 'Back to workspace' : 'Create change from checkout'}</button>}
          {initialBranch && onSelect && !change && !creatingBranch && <button type="button" disabled={busy}
            onClick={() => void onSelect(undefined, false).then(onClose).catch((e) => setError(errorMessage(e)))}>Clear target</button>}
          {creatingBranch && <button type="button" disabled={busy} onClick={() => { setCreatingBranch(false); setError(''); }}>Cancel</button>}
          {refs && !(change && refs.changeId) && <button type="submit" disabled={busy || !selected || !canSubmit ||
            (creatingBranch ? !name.trim() : change && (!title.trim() || !description.trim()))}>
            {busy && <Loader2 size={13} className="animate-spin" />}
            {creatingBranch ? 'Create branch' : change ? busy ? 'Running checks…' : 'Create change' : automatic ? 'Use branch' : busy ? 'Creating…' : 'Create workspace'}
          </button>}
        </footer>
      </form>
      {browsing && refs && <SourceBranchesDialog projectPath={projectPath} repoId={refs.repoId}
        initialBranch={target} onClose={() => { setBrowsing(false); setReload((n) => n + 1); }} />}
    </dialog>, document.body
  );
}
