import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeftRight, ArrowRight, ArrowUpRight, Check, ChevronDown, GitBranch, GitCompare,
  GitMerge, GitPullRequest, History, ListOrdered, Loader2, Plus, RefreshCw, X,
} from 'lucide-react';
import type {
  SourceActivityEntry, SourceActivityView, SourceBranch, SourceBranches, SourceComparison, SourceOperation,
} from '../types';
import { pickComparisonBranch } from './sourceComparison';
import { IntegrationChecks, SourceActivity } from './SourceActivity';

type Props = {
  projectPath: string;
  repoId?: string;
  initialBranch?: string;
  onClose: () => void;
};
type Draft = { from: SourceBranch; into?: SourceBranch; operation?: SourceOperation };
const views = [
  { id: 'changes', label: 'Changes', Icon: GitPullRequest },
  { id: 'queue', label: 'Queue', Icon: ListOrdered },
  { id: 'history', label: 'History', Icon: History },
] as const;
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

function HeadPicker({ label, refs, branch, onSelect }: {
  label: string;
  refs: SourceBranches;
  branch: string;
  onSelect: (name: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const matches = refs.branches.filter((item) => item.name.toLowerCase().includes(query.toLowerCase()));
  const close = () => { setOpen(false); trigger.current?.focus(); };
  return (
    <div className="relative min-w-0 flex-1"
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
      onKeyDown={(event) => {
        if (!open) return;
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const items = [...event.currentTarget.querySelectorAll<HTMLElement>('input, .branch-picker-item')];
          const index = items.indexOf(event.target as HTMLElement);
          event.preventDefault();
          items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
        }
      }}>
      <span className="text-[11px] text-[var(--text-secondary)]">{label}</span>
      <button ref={trigger} type="button" className="source-action source-head" title={branch}
        aria-label={`${label} · ${branch}`} aria-expanded={open}
        onClick={() => { setQuery(''); setOpen(!open); }}>
        <GitBranch size={13} className="shrink-0" />
        <bdi className="truncate flex-1 text-left">{branch}</bdi>
        {refs.defaultBranch === branch && <span className="text-[11px] text-[var(--text-secondary)]">Default</span>}
        <ChevronDown size={13} className="shrink-0" />
      </button>
      {open && <div className="source-head-menu" role="group" aria-label={label}>
        <input type="search" autoFocus placeholder="Filter branches" aria-label={`Filter ${label.toLowerCase()} branches`}
          value={query} onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && matches.length) { event.preventDefault(); onSelect(matches[0].name); close(); }
          }} />
        <div className="overflow-y-auto max-h-44 mt-1">
          {matches.map((item) => (
            <button key={item.name} type="button" className="branch-picker-item" aria-pressed={item.name === branch}
              title={item.name} onClick={() => { onSelect(item.name); close(); }}>
              <bdi className="truncate flex-1">{item.name}</bdi>
              {!!item.openChanges && <span className="text-[11px]">{item.openChanges} open</span>}
              <code>{item.oid.slice(0, 7)}</code>
              {item.name === branch && <Check size={13} />}
            </button>
          ))}
          {!matches.length && <p className="branch-picker-empty">No matching branches</p>}
        </div>
      </div>}
    </div>
  );
}

function Comparison({ projectPath, repoId, source, target, writable, onDraft }: {
  projectPath: string;
  repoId: string;
  source: string;
  target: string;
  writable: boolean;
  onDraft: (draft: Draft) => void;
}) {
  const [result, setResult] = useState<SourceComparison>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void window.orion!.compareDurangoSourceBranches({ projectPath, repoId, source, target }).then((response) => {
      if (!active) return;
      if (!response.ok) throw new Error(response.error);
      setResult(response.comparison);
    }).catch((e) => { if (active) setError(message(e)); });
    return () => { active = false; };
  }, [projectPath, repoId, source, target]);
  if (error) return <p className="break-words text-[var(--danger)]" role="alert">{error}</p>;
  if (!result) return <p role="status">Comparing branches…</p>;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-[var(--text-secondary)] tabular-nums">
        <code title={result.source.oid}>{result.source.oid.slice(0, 9)}</code>
        <ArrowRight size={12} />
        <code title={result.target.oid}>{result.target.oid.slice(0, 9)}</code>
        <span className="ml-auto font-medium text-[var(--text-primary)]">{result.ahead} ahead</span>
        <span>·</span>
        <span>{result.behind} behind</span>
      </div>
      {!result.mergeBaseOid ? <p role="status">These branches have no common ancestor.</p>
        : !result.ahead ? <p role="status">The target already contains all source commits.</p>
          : writable && <div className="flex flex-wrap items-center gap-2">
            <span className="mr-auto text-[var(--text-secondary)]">Open a change for review</span>
            <button type="button" className="source-action"
              onClick={() => onDraft({ from: result.source, into: result.target, operation: 'sync' })}>
              <RefreshCw size={13} /> Propose sync
            </button>
            <button type="button" className="source-action"
              onClick={() => onDraft({ from: result.source, into: result.target, operation: 'merge' })}>
              <GitMerge size={13} /> Propose merge
            </button>
          </div>}
    </div>
  );
}

function BranchForm({ draft, refs, busy, onCancel, onSubmit }: {
  draft: Draft;
  refs: SourceBranches;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (fields: { name: string; title: string; description: string; publicDescription: string }) => void;
}) {
  const { from, into, operation } = draft;
  const label = operation === 'merge' ? 'Merge' : 'Sync';
  const [name, setName] = useState('');
  const [title, setTitle] = useState(into ? `${label} ${from.name} into ${into.name}`.slice(0, 300) : '');
  const [description, setDescription] = useState(into ? `Bring changes from ${from.name} into ${into.name}.` : '');
  const [publicDescription, setPublicDescription] = useState('');
  const duplicate = refs.branches.some((branch) => branch.name === name);
  return (
    <form onSubmit={(event) => { event.preventDefault(); if (!busy) onSubmit({ name, title, description, publicDescription }); }}>
      <div className="source-comparison">
        <p className="break-all">{into ? label : 'Start from'} <strong><bdi>{from.name}</bdi></strong>
          {into && <> into <strong><bdi>{into.name}</bdi></strong></>}</p>
        <code className="select-text text-[11px] break-all text-[var(--text-secondary)]">
          {from.oid}{into && <><br />→ {into.oid}</>}
        </code>
      </div>
      {into ? <>
        <label>Title<input disabled={busy} autoFocus required maxLength={300} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <label>Description<textarea disabled={busy} required rows={3} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
        <label>Public description (for published paths)<textarea disabled={busy} rows={2} value={publicDescription} onChange={(e) => setPublicDescription(e.target.value)} /></label>
        <p className="text-[var(--text-secondary)]">Opens a change for review. Required checks and landing are separate.
          {into.name !== refs.defaultBranch && ' Landing on this branch does not deploy.'}</p>
      </> : <>
        <label>New branch name<input disabled={busy} autoFocus required spellCheck={false} placeholder="feature/navigation"
          value={name} onChange={(e) => setName(e.target.value)} /></label>
        {duplicate && <p role="alert">This branch already exists.</p>}
      </>}
      <footer className="flex justify-end gap-1">
        <button type="button" disabled={busy} onClick={onCancel}>Back</button>
        <button type="submit" disabled={busy || (into ? !title.trim() || !description.trim() : !name || duplicate)}>
          {busy && <Loader2 size={13} className="animate-spin" />}
          {into ? `Open ${operation} change` : 'Create branch'}
        </button>
      </footer>
    </form>
  );
}

// Key by project/workspace at the call site. Refresh keeps the original
// repository and explicit selection, even if a ref was removed or renamed.
export function SourceBranchesDialog({ projectPath, repoId, initialBranch, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const expected = useRef(repoId);
  const [refs, setRefs] = useState<SourceBranches>();
  const [generation, refresh] = useState(0);
  const [view, setView] = useState<SourceActivityView>('changes');
  const [selected, select] = useState(initialBranch);
  const [against, compare] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [opened, setOpened] = useState<{ entry: SourceActivityEntry; from: SourceBranch; into: SourceBranch }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    let active = true;
    setRefs(undefined);
    setError('');
    void (async () => {
      const bridge = window.orion!;
      const checkout = expected.current ? { ok: true as const, repoId: expected.current }
        : await bridge.durangoSourceCheckout({ projectPath });
      if (!checkout.ok) throw new Error(checkout.error);
      if (!active) return;
      expected.current = checkout.repoId;
      const result = await bridge.durangoSourceBranches({ projectPath, repoId: checkout.repoId });
      if (!result.ok) throw new Error(result.error);
      if (active) setRefs(result);
    })().catch((e) => { if (active) setError(message(e)); });
    return () => { active = false; };
  }, [projectPath, generation]);

  const branch = selected ?? refs?.targetBranch ?? refs?.defaultBranch;
  const target = against ?? refs?.branches.find((item) => item.name !== branch)?.name;
  const head = refs?.branches.find((item) => item.name === branch);
  const changeSelection = (source: string, destination?: string) => {
    select(source);
    compare(destination);
    setOpened(undefined);
    setError('');
  };
  const reset = () => { setDraft(undefined); setError(''); };
  const close = () => {
    if (busy) return;
    if (draft) reset();
    else onClose();
  };
  const submit = async (fields: { name: string; title: string; description: string; publicDescription: string }) => {
    if (!refs || !draft || busy) return;
    const { from, into, operation } = draft;
    const checkout = { projectPath, repoId: refs.repoId };
    setBusy(true);
    setError('');
    try {
      if (into && operation) {
        const result = await window.orion!.integrateDurangoSourceBranches({
          ...checkout, source: from.name, target: into.name, operation, expectedSourceOid: from.oid,
          expectedTargetOid: into.oid, title: fields.title, description: fields.description,
          publicDescription: fields.publicDescription,
        });
        if (!result.ok) throw new Error(result.error);
        // Show activity on the destination without reversing the comparison.
        changeSelection(into.name);
        setOpened({ entry: result.entry, from, into });
      } else {
        const result = await window.orion!.createDurangoSourceBranch({
          ...checkout, name: fields.name, from: from.name, expectedFromOid: from.oid,
        });
        if (!result.ok) throw new Error(result.error);
        changeSelection(result.branch.name, from.name);
      }
      reset();
      setView('changes');
      refresh((n) => n + 1);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return createPortal(
    <dialog ref={dialog} className="source-target-dialog source-branches-dialog" aria-label="Source branches"
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); close(); }}>
      <header className="flex items-center gap-1.5">
        <GitBranch size={16} />
        <h2 className="flex-1 text-sm font-semibold">{draft?.into ? 'Review proposal' : draft ? 'Create branch' : 'Source branches'}</h2>
        {opened && <button type="button" onClick={() => {
          changeSelection(opened.from.name, opened.into.name);
          if (!refs) refresh((n) => n + 1);
        }}>
          <GitCompare size={14} /> Compare again
        </button>}
        {!draft && !opened && <>
          {refs?.canTarget && head && <button type="button" onClick={() => { setOpened(undefined); setDraft({ from: head }); }}>
            <Plus size={14} /> New branch
          </button>}
          <button type="button" title="Refresh branches and activity" aria-label="Refresh branches and activity"
            onClick={() => { setOpened(undefined); refresh((n) => n + 1); }}><RefreshCw size={14} /></button>
        </>}
        <button type="button" disabled={busy} aria-label="Close" onClick={onClose}><X size={16} /></button>
      </header>
      <p className="truncate text-[var(--text-secondary)]" title={projectPath}>{projectPath}</p>
      {opened && <div className="source-comparison" role="status">
        <div className="flex items-center flex-wrap gap-2">
          <GitMerge size={15} />
          <strong>{opened.entry.integration?.operation === 'sync' ? 'Sync' : 'Merge'} proposed</strong>
          <button type="button" className="ml-auto underline underline-offset-2" onClick={() => void window.orion!.openExternalUrl(opened.entry.url)}>
            {opened.entry.id} <ArrowUpRight className="inline" size={12} />
          </button>
        </div>
        <div className="flex items-center flex-wrap gap-2 break-all">
          <bdi>{opened.from.name}</bdi><code className="text-[var(--text-secondary)]" title={opened.from.oid}>{opened.from.oid.slice(0, 9)}</code>
          <ArrowRight size={13} aria-label="into" />
          <bdi>{opened.into.name}</bdi><code className="text-[var(--text-secondary)]" title={opened.into.oid}>{opened.into.oid.slice(0, 9)}</code>
        </div>
        <IntegrationChecks entry={opened.entry} />
      </div>}
      {error && <div role="alert" className="break-words text-[var(--danger)]">{error}
        {draft && !busy && <button type="button" className="source-action ml-2" onClick={() => {
          reset(); refresh((n) => n + 1);
        }}>Refresh branches</button>}
      </div>}
      {!refs && !error && <p role="status">Loading Source branches…</p>}
      {refs && (draft ? <BranchForm refs={refs} draft={draft} busy={busy} onCancel={reset} onSubmit={submit} />
        : !refs.branches.length ? <p role="status">This repository has no branches yet.</p>
          : branch && <>
            {!opened && <div className="source-comparison">
              <div className="flex items-end gap-2">
                <HeadPicker label="Source branch" refs={refs} branch={branch}
                  onSelect={(name) => changeSelection(...pickComparisonBranch(refs.branches, branch, target, 'source', name))} />
                {target && <>
                  <button type="button" title="Swap branches" aria-label="Swap branches" className="source-action"
                    disabled={!head || !refs.branches.some((item) => item.name === target)}
                    onClick={() => changeSelection(target, branch)}><ArrowLeftRight size={14} /></button>
                  <HeadPicker label="Target branch" refs={refs} branch={target}
                    onSelect={(name) => changeSelection(...pickComparisonBranch(refs.branches, branch, target, 'target', name))} />
                </>}
              </div>
              {!head || (target && !refs.branches.some((item) => item.name === target))
                ? <p role="alert">A selected branch is unavailable. Choose another branch.</p>
                : target ? <Comparison key={JSON.stringify([branch, target])} projectPath={projectPath} repoId={refs.repoId}
                    source={branch} target={target} writable={refs.canIntegrate} onDraft={(value) => { setOpened(undefined); setDraft(value); }} />
                  : <p className="text-[var(--text-secondary)]"><GitCompare size={14} className="inline" /> Create another branch to compare commits.</p>}
              {refs.writeNotice && <p className="text-[var(--text-secondary)]">{refs.writeNotice}</p>}
            </div>}
            {head && <>
              <div className="flex flex-wrap items-center gap-1 border-b border-[var(--border-default)] pb-2" role="group" aria-label="Branch activity">
                {views.map(({ id, label, Icon }) => (
                  <button key={id} className="source-action" type="button" aria-pressed={id === view}
                    onClick={() => setView(id)}><Icon size={13} /> {label}</button>
                ))}
                <span className="flex-1 min-w-16 truncate text-right text-[var(--text-secondary)]" title={branch}>
                  on <bdi>{branch}</bdi>
                </span>
              </div>
              <SourceActivity key={JSON.stringify([branch, view, generation])} projectPath={projectPath} repoId={refs.repoId}
                branch={branch} view={view} highlightedId={opened?.entry.id} />
            </>}
          </>)}
    </dialog>, document.body
  );
}
