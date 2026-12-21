import React, { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, CircleDashed, ListChecks, X } from 'lucide-react';
import { useOrionStore, type Message, type Thread } from '../store';
import type { LiveUsageLimits } from '../types';
import { formatTokenCount } from './activity';

export type CodexContextHandle = { open: () => void };

const CodexLimits = () => {
  const [limits, setLimits] = useState<LiveUsageLimits['codex'] | null>();
  useEffect(() => {
    let cancelled = false;
    if (!window.orion?.usageLiveLimits) {
      setLimits(null);
      return;
    }
    void window.orion.usageLiveLimits({ providers: ['codex'] }).then((result) => {
      if (!cancelled) setLimits(result.ok ? result.limits.codex ?? null : null);
    }).catch(() => { if (!cancelled) setLimits(null); });
    return () => { cancelled = true; };
  }, []);
  if (limits === undefined) return <span>Checking limits…</span>;
  if (!limits || !('value' in limits)) return <span>{limits?.detail ?? 'Limits unavailable'}</span>;
  const windows = [limits.value.primary, limits.value.secondary].filter((entry) => typeof entry?.used_percent === 'number');
  if (!windows.length) return <span>Limits unavailable</span>;
  return windows.map((entry, index) => {
    const minutes = entry?.window_minutes;
    const label = minutes === 10080 ? 'Weekly' : minutes && minutes % 60 === 0 ? `${minutes / 60}h` : minutes ? `${minutes}m` : 'Plan';
    return (
      <div className="flex justify-between gap-3" key={index}>
        <span>{label} limit</span><span>{Math.max(0, Math.round(100 - entry!.used_percent!))}% remaining</span>
      </div>
    );
  });
};

const ClaudeLimits = () => {
  const [limits, setLimits] = useState<LiveUsageLimits['claude'] | null>();
  useEffect(() => {
    let cancelled = false;
    if (!window.orion?.usageLiveLimits) {
      setLimits(null);
      return;
    }
    void window.orion.usageLiveLimits({ providers: ['claude'] }).then((result) => {
      if (!cancelled) setLimits(result.ok ? result.limits.claude ?? null : null);
    }).catch(() => { if (!cancelled) setLimits(null); });
    return () => { cancelled = true; };
  }, []);
  if (limits === undefined) return <span>Checking limits…</span>;
  if (!limits || limits.status !== 'ok') return <span>{limits?.detail ?? 'Limits unavailable'}</span>;
  const windows = (limits.windows ?? []).filter(
    (entry): entry is typeof entry & { usedPercent: number } => typeof entry?.usedPercent === 'number'
  );
  if (!windows.length) return <span>Limits unavailable</span>;
  return windows.map((entry) => (
    <div className="flex justify-between gap-3" key={entry.id}>
      <span>{entry.label}</span><span>{Math.max(0, Math.round(100 - entry.usedPercent))}% remaining</span>
    </div>
  ));
};

// Subscribe here, separate from App, to the last reported snapshot. A new
// step can start well before its own first token update.
export const CodexContext = React.forwardRef<CodexContextHandle, {
  provider?: 'codex' | 'claude';
  thread: Thread;
  model: string;
  busy: boolean;
  contextMode?: string;
  onCompact: () => void;
  onUsage: () => void;
}>(function CodexContext({ provider = 'codex', thread, model, busy, contextMode, onCompact, onUsage }, ref) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const providerName = provider === 'claude' ? 'Claude' : 'Codex';
  const modelPrefix = `${provider}:`;
  const session = thread.pendingForkProviders?.includes(provider) ? undefined : thread.agentSessionIds?.[provider];
  // Cache selector output by messages array reference so unrelated store
  // updates do an O(1) ref check AND active-thread text-only chunks skip
  // re-rendering CodexContext when stats/compactedAt haven't changed.
  const statsCacheRef = useRef<{
    messages: unknown;
    session: string | undefined;
    provider: string;
    value: Message['stats'] | undefined;
  } | null>(null);
  const stats = useOrionStore((state) => {
    if (!session) return undefined;
    const messages = state.transcripts[thread.id]?.messages;
    const cached = statsCacheRef.current;
    if (cached && cached.messages === messages && cached.session === session && cached.provider === provider) {
      return cached.value;
    }
    let value: Message['stats'] | undefined = undefined;
    if (messages?.length) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (provider === 'claude' && message.role === 'system' && /^Context cleared\b/.test(message.content)) break;
        if (!message.modelId?.startsWith(modelPrefix)) continue;
        if (provider === 'codex' && message.codexCheckpoint && message.codexCheckpoint.sessionId !== session) break;
        if (message.stats?.contextTokens !== undefined) {
          value = message.stats;
          break;
        }
        // A manual compaction can complete before the provider reports a fresh
        // usage snapshot. Don't keep displaying the pre-compaction meter.
        if (message.activities?.some((activity) => activity.kind === 'context' && activity.status === 'done')) break;
      }
    }
    statsCacheRef.current = { messages, session, provider, value };
    return value;
  });
  const compactedCacheRef = useRef<{
    messages: unknown;
    session: string | undefined;
    provider: string;
    value: string | undefined;
  } | null>(null);
  const compactedAt = useOrionStore((state) => {
    if (!open || !session) return undefined;
    const messages = state.transcripts[thread.id]?.messages;
    const cached = compactedCacheRef.current;
    if (cached && cached.messages === messages && cached.session === session && cached.provider === provider) {
      return cached.value;
    }
    let value: string | undefined = undefined;
    if (messages?.length) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (provider === 'claude' && message.role === 'system' && /^Context cleared\b/.test(message.content)) break;
        if (!message.modelId?.startsWith(modelPrefix)) continue;
        if (provider === 'codex' && message.codexCheckpoint && message.codexCheckpoint.sessionId !== session) break;
        const compact = message.activities?.findLast((a) => a.kind === 'context' && a.status === 'done');
        if (compact) {
          value = compact.ts;
          break;
        }
      }
    }
    compactedCacheRef.current = { messages, session, provider, value };
    return value;
  });
  useImperativeHandle(ref, () => ({ open: () => setOpen(true) }), []);
  useLayoutEffect(() => {
    if (!open) return;
    const anchor = button.current;
    const card = panel.current;
    if (!anchor || !card) return;
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      card.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - card.offsetWidth - 12))}px`;
      card.style.bottom = `${Math.max(12, window.innerHeight - rect.top + 8)}px`;
      card.style.maxHeight = `${Math.max(80, rect.top - 20)}px`;
    };
    const close = (event: PointerEvent) => {
      if (!card.contains(event.target as Node) && !anchor.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        anchor.focus();
      }
    };
    position();
    card.focus({ preventScroll: true });
    window.addEventListener('resize', position);
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('resize', position);
      document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);
  const percent = stats?.contextWindow && stats.contextTokens != null
    ? Math.min(100, Math.round(100 * stats.contextTokens / stats.contextWindow)) : null;
  const cache = stats?.inputTokens && stats.cachedReadTokens != null
    ? Math.round(100 * stats.cachedReadTokens / stats.inputTokens) : null;
  const label = percent === null ? `${providerName} status` : `${providerName} status · ${percent}% context used`;
  return (
    <>
      <button
        type="button"
        ref={button}
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        className="attachment-trigger"
        onClick={() => setOpen((previous) => !previous)}
      >
        {percent === null ? <CircleDashed size={17} /> : (
          <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden>
            <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeOpacity=".24" strokeWidth="2.5" />
            <circle cx="10" cy="10" r="8" fill="none" stroke={percent >= 90 ? 'var(--warning)' : 'currentColor'}
              strokeWidth="2.5" strokeDasharray={`${percent} 100`} pathLength="100" transform="rotate(-90 10 10)" />
          </svg>
        )}
      </button>
      {open && createPortal(
        <div ref={panel} tabIndex={-1} role="dialog" aria-label={`${providerName} status`}
          className="fixed z-[150] grid w-80 max-w-[calc(100vw-24px)] gap-2 overflow-auto rounded-[var(--radius-lg)] border border-[var(--border-strong)] bg-[var(--bg-raised)] p-4 text-[12px] text-[var(--text-secondary)] shadow-[var(--shadow-lg)] outline-none">
          <div className="flex items-center justify-between gap-4 text-[var(--text-primary)]">
            <strong>{model}</strong>
            <button type="button" aria-label="Close status" className="rounded p-1 hover:bg-[var(--bg-hover)]" onClick={() => { setOpen(false); button.current?.focus(); }}><X size={14} /></button>
          </div>
          <div className="flex justify-between gap-3">
            <span>Context</span>
            <span>{percent === null ? 'Awaiting token usage' : `${formatTokenCount(stats?.contextTokens)} of ${formatTokenCount(stats?.contextWindow)} · ${percent}%`}</span>
          </div>
          {cache !== null && <div className="flex justify-between"><span>Cached input</span><span>{cache}%</span></div>}
          {contextMode && (
            <div className="flex justify-between gap-3">
              <span>{provider === 'claude' ? 'Context window' : 'Long-session context'}</span>
              <span>{contextMode}</span>
            </div>
          )}
          {compactedAt && <div className="flex justify-between gap-3"><span>Last compaction</span><span>{new Date(compactedAt).toLocaleString()}</span></div>}
          {session && <code className="select-text break-all text-[11px]" title={`${providerName} session ID`}>{session}</code>}
          <div className="grid gap-1 border-t border-[var(--border-subtle)] pt-2">
            {provider === 'claude' ? <ClaudeLimits /> : <CodexLimits />}
          </div>
          <div className="flex justify-between gap-2 pt-1">
            <button type="button" className="rounded-md px-2 py-1.5 hover:bg-[var(--bg-hover)]" onClick={() => { setOpen(false); onUsage(); }}>View usage</button>
            <button type="button" disabled={busy || !session} title={busy ? 'Wait for this turn to finish' : !session ? 'Start a conversation first' : undefined}
              className="rounded-md bg-[var(--accent)] px-3 py-1.5 font-medium text-[var(--on-accent)] hover:brightness-110 disabled:opacity-50"
              onClick={() => { setOpen(false); onCompact(); }}>Compact now</button>
          </div>
        </div>, document.body
      )}
    </>
  );
});

export const CodexPlanBar = ({ threadId, busy, onExit, onImplement, onImplementFresh }: {
  threadId: string;
  busy: boolean;
  onExit: () => void;
  onImplement: () => void;
  onImplementFresh: () => void;
}) => {
  const ready = useOrionStore((state) => {
    const last = state.transcripts[threadId]?.messages.findLast((message) => message.kind === 'agent-run');
    return last?.status === 'done' && last.codexPlan && (last.codexPlanMarkdown?.trim() ? 'fresh' : 'here');
  });
  return (
    <div className="mx-auto mb-2 flex w-full max-w-[var(--chat-column-width,760px)] flex-wrap items-center gap-2 rounded-[var(--radius-md)] bg-[var(--accent-soft)] px-3 py-2 text-xs text-[var(--text-primary)]">
      <ListChecks size={16} />
      <span className="mr-auto">{ready ? 'Plan ready' : 'Plan mode'}</span>
      {ready === 'fresh' && <button type="button" disabled={busy} onClick={onImplementFresh}
        title="Start in the same workspace with only the approved plan and no conversation history"
        className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 hover:bg-[var(--bg-hover)] disabled:opacity-50">
        Implement in new thread
      </button>}
      {ready && <button type="button" disabled={busy} className="flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent)] px-2 py-1 text-[var(--on-accent)] disabled:opacity-50" onClick={onImplement}>
        <Check size={13} /> Implement here
      </button>}
      <button type="button" aria-label="Exit plan mode" title="Exit plan mode" className="rounded p-1 hover:bg-[var(--bg-hover)]" onClick={onExit}><X size={14} /></button>
    </div>
  );
};
