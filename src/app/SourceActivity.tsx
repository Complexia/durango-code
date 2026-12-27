import React, { useEffect, useState } from 'react';
import { ArrowUpRight, Copy, GitCommitHorizontal, GitMerge, GitPullRequest } from 'lucide-react';
import { toast } from 'sonner';
import type { SourceActivityEntry, SourceActivityPage, SourceActivityView } from '../types';
import { formatShortTime } from './time';

export function IntegrationChecks({ entry }: { entry: SourceActivityEntry }) {
  if (!entry.integration || entry.status !== 'open') return null;
  const command = `durango-code branch check ${entry.id}`;
  const pending = entry.integration.requiredFastTargets.filter((name) => !entry.passed?.includes(name));
  if (!pending.length) return null;
  return (
    <div className="mt-2 text-xs text-[var(--text-secondary)]">
      <p className="break-words">Required fast checks · {pending.join(', ')}</p>
      <p>Review the proposed code before running it in a trusted checkout.</p>
      <div className="mt-1 flex items-center gap-2">
        <code className="select-text break-all">{command}</code>
        <button type="button" className="source-action shrink-0" aria-label={`Copy check command for ${entry.id}`}
          title="Copy check command" onClick={() => void navigator.clipboard.writeText(command)
            .then(() => toast.success('Check command copied')).catch(() => toast.error('Could not copy command'))}>
          <Copy size={13} />
        </button>
      </div>
    </div>
  );
}

function Entry({ item, highlighted }: { item: SourceActivityEntry; highlighted: boolean }) {
  const Icon = item.landedAt ? GitCommitHorizontal : item.integration ? GitMerge : GitPullRequest;
  const status = item.departing ? 'On the train' : item.landedAt ? item.id : item.status;
  return (
    <li className="py-2.5">
      <button type="button" className="flex items-center w-full gap-2 text-left hover:text-[var(--accent)]"
        onClick={() => void window.orion!.openExternalUrl(item.url)} title={`Open ${item.id} on Source`}>
        <Icon className="shrink-0" size={14} />
        <span className="flex-1 truncate font-medium text-[13px]">{item.title || item.id}</span>
        <span className="shrink-0 text-[11px] capitalize text-[var(--text-secondary)]">{status}</span>
        <ArrowUpRight size={13} />
      </button>
      <div className="ml-[22px] mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--text-secondary)]">
        {!item.landedAt && <code>{item.id}</code>}
        <code title={item.oid}>{item.oid.slice(0, 9)}</code>
        {item.landedAt && <time dateTime={item.landedAt} title={item.landedAt}>{formatShortTime(new Date(item.landedAt))}</time>}
        {item.integration && <span className="truncate">{item.integration.operation === 'merge' ? 'Merge' : 'Sync'} from <bdi>{item.integration.source}</bdi></span>}
        {!!item.passed?.length && <span title={item.passed.join(', ')}>{item.passed.length} fast passed</span>}
        {!!item.failed?.length && <span className="text-[var(--danger)]" title={item.failed.join(', ')}>{item.failed.length} fast failed</span>}
      </div>
      {item.rejection && <p className="ml-[22px] mt-1 break-words text-[var(--danger)]">{item.rejection}</p>}
      {!highlighted && item.integration && <div className="ml-[22px]"><IntegrationChecks entry={item} /></div>}
    </li>
  );
}

const empty = { changes: 'No changes yet', queue: 'Nothing queued', history: 'No landed commits yet' };

// The parent keys this list by repository, branch and view. A slow reply or
// pagination cursor from a previous branch can never populate a new list.
export function SourceActivity({ projectPath, repoId, branch, view, highlightedId }: {
  projectPath: string;
  repoId: string;
  branch: string;
  view: SourceActivityView;
  highlightedId?: string;
}) {
  const [page, setPage] = useState<SourceActivityPage>();
  const [cursor, setCursor] = useState<string | number>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    // Keep a reader's pagination cursor stable. Refresh only the live first page.
    if (cursor != null) return;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const off = window.orion?.onDurangoSourceWake?.(repoId, () => {
      if (pending) return;
      pending = setTimeout(() => {
        pending = undefined;
        retry(n => n + 1);
      }, 400);
    });
    return () => { clearTimeout(pending); off?.(); };
  }, [repoId, cursor]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void window.orion!.durangoSourceActivity({ projectPath, repoId, branch, view, cursor }).then((result) => {
      if (!active) return;
      if (!result.ok) throw new Error(result.error);
      setPage((last) => cursor && last ? { ...result, entries: [...last.entries, ...result.entries] } : result);
    }).catch((e) => { if (active) setError(e.message); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [projectPath, repoId, branch, view, cursor, attempt]);
  return (
    <div className="source-activity">
      {page?.phase && <p className="pt-3 text-[var(--text-secondary)]">Train · {page.phase}</p>}
      {!!page?.entries.length && <ul className="divide-y divide-[var(--border-subtle)]">
        {page.entries.map((item) => <Entry key={item.id} item={item} highlighted={item.id === highlightedId} />)}
      </ul>}
      {error ? <p role="alert" className="py-4 break-words text-[var(--danger)]">{error}{' '}
        <button className="source-action" type="button" onClick={() => retry((n) => n + 1)}>Retry</button>
      </p> : loading ? <p role="status" className="py-5 text-center">Loading {view}…</p>
        : page?.next ? <button className="source-action mt-2" type="button" onClick={() => setCursor(page.next!)}>Load more</button>
          : !page?.entries.length ? <p className="py-7 text-center text-[var(--text-secondary)] break-all">
            {empty[view]} on <bdi>{branch}</bdi>.
          </p> : null}
    </div>
  );
}
