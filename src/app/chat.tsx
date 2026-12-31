import React, { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, Check, ChevronDown, ChevronRight, ChevronUp, CircleCheck, Copy, List, Pencil, Search, Sparkles, Terminal, X, Zap } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { findThread, isNoProjectId, STEERED_RUN_CAPTION, threadRecordOf, type AgentActivity, type BtwExchange, type Message, type Thread, useOrionStore } from '../store';
import type { AgentModel } from '../agentCatalog';
import { agentProviders } from '../agentCatalog';
import { TranscriptLoading } from './StorageRecovery';
import { HtmlVisual } from './HtmlVisual';
import type { McpAppSendMessageResult } from './McpAppVisual';
import { LazyMcpAppVisual } from './LazyMcpAppVisual';
import { PaneErrorBoundary } from './PaneErrorBoundary';

const LazySessionImportCard = React.lazy(() =>
  import('./SessionImport').then((mod) => ({ default: mod.SessionImportCard }))
);
import { ThemeCard } from './themes/ThemeCard';
import { ChangedFiles } from './ChangedFiles';
import { ActivitySearchContext, AgentActivityCard, buildAgentRunSegments, FloatingTasksCard, formatRunDuration, formatTokenCount, OpenFileInCodeContext, ThinkingRow, useRunTicker, type AgentRunSegment } from './activity';
import { AttachmentThumb } from './attachments';
import { BtwControls, type ContinueBtw } from './BtwControls';
import { FollowUpControls } from './FollowUpControls';
import { REMOTE_ONLY_PATH_PREFIX, REMOTE_COPY_LIMIT_MIB, remoteAttachmentTooLarge } from './remoteThreads';
import { isRestartInterruptedMessage } from '../restart-recovery.js';
import { useRemoteReadFailures } from './remoteThreadErrors';
import { RemoteUploadStatus } from './remoteUploads';
import {
  MarkdownBaseDirContext,
  MarkdownContent,
  MarkdownRemoteContext,
  MarkdownReplyContext,
  StreamingMarkdownContent,
  ThreadReferenceText,
} from './markdown';
import { perfStart, measureDesktop } from './desktopPerformance';
import { highlightMatches } from './threadSearch';
import { usePendingTurn } from './pendingTurns';
import {
  pendingRemoteSteerMessage,
  pendingRemoteSteers,
  reconcileRemoteSteers,
  usePendingRemoteSteers,
} from './pendingRemoteSteers';
import { isSteer, workStartedAt } from './threadLists';
import { formatShortcut, hasOpenModalOrPopover, isImeComposingEvent, isPrimaryMod } from './keyboardShortcuts';
import {
  computeExpandedWindowStartId,
  extractTurnOutline,
  findTranscriptMatches,
} from './transcriptSearch';
import {
  captureScrollAnchor,
  isProgrammaticScrollMatch,
  resolveRestoredScrollTop,
  resolveTranscriptWindowStart,
  type ChatScrollAnchor,
  type ChatScrollPosition,
} from './chatScroll';

export const CopyMessageButton: React.FC<{ text: string; className?: string }> = ({ text, className }) => {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(resetTimer.current), []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.clearTimeout(resetTimer.current);
      resetTimer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access denied; nothing to surface.
    }
  };

  return (
    <button
      type="button"
      className={`message-copy-btn${copied ? ' copied' : ''}${className ? ` ${className}` : ''}`}
      onClick={handleCopy}
      aria-label={copied ? 'Copied' : 'Copy message'}
      title={copied ? 'Copied' : 'Copy'}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </button>
  );
};

const AGENT_SWITCHER_VISIBLE_LIMIT = 5;

// Isolated 1 Hz duration leaf for a single subagent switcher row, so ticking
// elapsed time never re-renders the whole subagent list.
const AgentSwitcherDuration = React.memo(function AgentSwitcherDuration({
  startedAt,
  completedAt,
  running,
}: {
  startedAt?: string;
  completedAt?: string;
  running: boolean;
}) {
  useRunTicker(running);
  return <>{formatRunDuration(startedAt, completedAt)}</>;
});

// Claude Code-style agents switcher. When the current thread's family (the
// main run plus every subagent it spawned — provider-native or Orion-spawned)
// has members, a strip above the composer lists them with live status, so the
// user can flip between transcripts without losing their place. It renders
// identically on the main thread and on every subagent thread; only the
// highlighted row changes, which is what makes switching back and forth
// seamless.
export const AgentFamilySwitcher: React.FC<{
  currentThread: Thread;
  threads: Thread[];
  onSelect: (threadId: string) => void;
  onOpenInSplit?: (threadId: string) => void;
  /** True when the composer lives in a split pane. Panes are short on room,
      so the strip starts collapsed and the open list overlays the transcript
      (positioned by the pane CSS) rather than taking composer space. */
  split?: boolean;
}> = React.memo(function AgentFamilySwitcher({ currentThread, threads, onSelect, onOpenInSplit, split = false }) {
  const [expandedRootId, setExpandedRootId] = useState<string | null>(null);
  // Whole strip open/closed. Closing it also resets the "show N more" truncation.
  // null = untouched by the user: open in the full view, closed in a split pane.
  const [sectionOpenState, setSectionOpenState] = useState<boolean | null>(null);
  const sectionOpen = sectionOpenState ?? !split;

  // In a split pane the open list overlays the transcript, growing upward from
  // the strip. Cap it at the pane top so its own scrollbar can always reach
  // the last row; remeasure when the pane or the composer changes height.
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [overlayMaxHeight, setOverlayMaxHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!split || !sectionOpen) return undefined;
    const wrap = wrapRef.current;
    const pane = wrap?.closest('.panel-content');
    if (!wrap || !pane) return undefined;
    const measure = () => {
      setOverlayMaxHeight(
        Math.max(0, wrap.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12)
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    observer.observe(wrap.parentElement ?? wrap);
    return () => observer.disconnect();
  }, [split, sectionOpen]);

  // Walk up to the family root — subagents can themselves spawn subagents.
  const root = useMemo(() => {
    let node = currentThread;
    const seen = new Set<string>([node.id]);
    while (node.parentThreadId) {
      const parent = threads.find((t) => t.id === node.parentThreadId);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      node = parent;
    }
    return node;
  }, [currentThread, threads]);

  const subagents = useMemo(() => {
    const childrenByParent = new Map<string, Thread[]>();
    for (const thread of threads) {
      if (!thread.parentThreadId) continue;
      const siblings = childrenByParent.get(thread.parentThreadId);
      if (siblings) siblings.push(thread);
      else childrenByParent.set(thread.parentThreadId, [thread]);
    }
    for (const children of childrenByParent.values()) {
      children.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    }

    const seen = new Set<string>([root.id]);
    const collect = (
      parentId: string,
      depth: number,
      out: Array<{ thread: Thread; depth: number }>
    ) => {
      for (const child of childrenByParent.get(parentId) ?? []) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        out.push({ thread: child, depth });
        collect(child.id, depth + 1, out);
      }
    };
    const out: Array<{ thread: Thread; depth: number }> = [];
    collect(root.id, 0, out);
    return out;
  }, [threads, root.id]);

  const isExpanded = expandedRootId === root.id;
  const visibleSubagents = useMemo(() => {
    if (isExpanded || subagents.length <= AGENT_SWITCHER_VISIBLE_LIMIT) return subagents;

    const firstSubagents = subagents.slice(0, AGENT_SWITCHER_VISIBLE_LIMIT);
    const currentSubagent = subagents.find(({ thread }) => thread.id === currentThread.id);
    if (!currentSubagent || firstSubagents.includes(currentSubagent)) return firstSubagents;

    // Keep the selected row visible even when a restored/deep-linked thread
    // starts in the collapsed view.
    return [...firstSubagents.slice(0, AGENT_SWITCHER_VISIBLE_LIMIT - 1), currentSubagent];
  }, [currentThread.id, isExpanded, subagents]);
  const canToggleExpanded = subagents.length > AGENT_SWITCHER_VISIBLE_LIMIT;

  if (subagents.length === 0) return null;

  const renderRow = (thread: Thread, isMain: boolean, depth: number) => {
    const lastRun = thread.summary.lastAgentRun;
    const tokens = lastRun?.totalTokens;
    const active = thread.id === currentThread.id;
    const modelName = thread.modelId.split(':')[1] ?? 'agent';
    const name = isMain
      ? 'main'
      : thread.subagent?.kind ??
        thread.inheritedSubagent?.kind ??
        // Started on another machine (machine_run_agent): say where. (Not
        // for a subagent there of a thread there: the whole family is.)
        (thread.remote && root.remote?.machineId !== thread.remote.machineId
          ? `${thread.remote.machineName} · ${modelName}`
          : modelName);
    const detail = thread.title;
    return (
      <button
        key={thread.id}
        type="button"
        className={`agent-switcher-row${active ? ' active' : ''}${isMain ? ' main' : ''}`}
        style={depth > 1 ? { paddingLeft: 10 + depth * 14 } : undefined}
        onClick={(event) => {
          if ((event.metaKey || event.ctrlKey) && onOpenInSplit) {
            onOpenInSplit(thread.id);
          } else {
            onSelect(thread.id);
          }
        }}
        title={onOpenInSplit ? `${detail} (⌘/Ctrl-click to open in split)` : detail}
      >
        <span className={`agent-switcher-dot status-${thread.status}`} aria-hidden="true" />
        <span className="agent-switcher-name">{name}</span>
        {!isMain && <span className="agent-switcher-title">{detail}</span>}
        <span className="agent-switcher-meta">
          {lastRun && (
            <AgentSwitcherDuration
              startedAt={lastRun.startedAt}
              completedAt={lastRun.completedAt}
              running={thread.status === 'running' && !lastRun.completedAt}
            />
          )}
          {typeof tokens === 'number' && tokens > 0 && (
            <> · ↓ {formatTokenCount(tokens)} tokens</>
          )}
        </span>
      </button>
    );
  };

  return (
    <div className="agent-switcher-wrap" ref={wrapRef}>
      <button
        type="button"
        className="agent-switcher-label"
        onClick={() => {
          // Reopening starts truncated again, like the untouched default.
          if (sectionOpen) setExpandedRootId(null);
          setSectionOpenState(!sectionOpen);
        }}
        aria-expanded={sectionOpen}
        title={sectionOpen ? 'Collapse subagents' : 'Expand subagents'}
      >
        <ChevronDown
          size={12}
          className={sectionOpen ? 'open' : ''}
          aria-hidden="true"
        />
        Subagents
        {split && ` (${subagents.length})`}
      </button>
      {sectionOpen && (
        <div
          className={`agent-switcher${isExpanded ? ' expanded' : ''}`}
          style={split && overlayMaxHeight != null ? { maxHeight: overlayMaxHeight } : undefined}
        >
          {renderRow(root, true, 0)}
          {visibleSubagents.map(({ thread, depth }) => renderRow(thread, false, depth + 1))}
          {canToggleExpanded && (
            <button
              type="button"
              className="agent-switcher-toggle"
              onClick={() => setExpandedRootId(isExpanded ? null : root.id)}
              aria-expanded={isExpanded}
            >
              <ChevronRight size={12} className={isExpanded ? 'open' : ''} />
              {isExpanded
                ? 'Show less'
                : `Show ${subagents.length - visibleSubagents.length} more`}
            </button>
          )}
        </div>
      )}
    </div>
  );
});

// Failure text that means the provider CLI is logged out rather than that the
// turn itself went wrong. Matched against the terminal error text (plus the
// tail of the streamed output, where stderr lands) so the transcript can offer
// an Authenticate button instead of a dead-end error. Patterns cover every
// provider's logged-out phrasing: claude ("Invalid API key · Please run
// /login", "OAuth session expired"), codex ("Not logged in. Run codex login",
// 401s), cursor-agent ("Not authenticated"), grok ("login required"), opencode.
export const PROVIDER_AUTH_ERROR_PATTERNS: RegExp[] = [
  /invalid api key/i,
  /run \/login/i,
  /failed to authenticate/i,
  /authentication (failed|error|required)/i,
  /not (logged in|authenticated|signed in)/i,
  /(login|log ?in|sign ?in) (is )?required/i,
  /(oauth|auth(entication)?) (session|token)[^\n]{0,60}(expired|invalid|revoked)/i,
  /token (has )?expired/i,
  /\bunauthenticated\b/i,
  /\b401\b[^\n]{0,40}unauthorized/i,
  /unauthorized[^\n]{0,40}\b401\b/i,
  /run\s+`?(codex|cursor-agent|grok|opencode|claude|kimi|muse|fx)\s+(auth\s+)?login/i,
  /sign in to antigravity/i,
  /please (log ?in|sign ?in)/i,
];

export const isProviderAuthErrorText = (text: string | null | undefined): boolean =>
  Boolean(text) && PROVIDER_AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(text as string));

/** Inline "this CLI is logged out" prompt shown in place of a dead-end turn error. */
export const ProviderAuthPrompt: React.FC<{
  providerId: string;
  onAuthenticate: (providerId: string) => void;
  busy?: boolean;
}> = ({ providerId, onAuthenticate, busy }) => {
  const label =
    agentProviders.find((provider) => provider.id === providerId)?.label ?? providerId;
  return (
    <div className="agent-error agent-auth-error">
      <span>
        {providerId === 'claude'
          ? 'Claude Code CLI is logged out (signing into the Claude desktop app is separate). Authenticate, then send your message again.'
          : `${label} is logged out. Authenticate, then send your message again.`}
      </span>
      <button
        type="button"
        className="provider-auth-button compact"
        onClick={() => onAuthenticate(providerId)}
        disabled={busy}
      >
        {busy ? 'Authenticating…' : 'Authenticate'}
      </button>
    </div>
  );
};

const parseSafeActionHttpsUrl = (value: string | null | undefined): string | null => {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
};

/** Inline recovery action shown when a turn stopped due to a transient error. */
export const RetryableErrorPrompt: React.FC<{
  error: string;
  resumeWith?: 'continue' | 'retry';
  onContinue: () => void;
  busy?: boolean;
}> = ({ error, resumeWith = 'continue', onContinue, busy }) => (
  <div className="agent-error agent-auth-error">
    <span>{error}</span>
    <button
      type="button"
      className="provider-auth-button compact"
      onClick={onContinue}
      disabled={busy}
    >
      {busy ? 'Continuing…' : resumeWith === 'retry' ? 'Retry' : 'Continue'}
    </button>
  </div>
);

const workSinceIso = (messages: Message[], message: Message, index: number) => {
  const since = workStartedAt(messages, message, index);
  return Number.isFinite(since) ? new Date(since).toISOString() : undefined;
};

// "Working for 5s" while the run is live: its own ticking component, so the
// memoized message around it doesn't re-render every second.
const RunElapsed: React.FC<{ startedAt?: string; completedAt?: string; running: boolean }> = ({
  startedAt,
  completedAt,
  running,
}) => {
  useRunTicker(running);
  const duration = formatRunDuration(startedAt, completedAt);
  return <>{duration || '0s'}</>;
};

const STEER_READ_TITLE = /^Read your (?:message|(\d+) messages)$/;

/** The driver's note that the model read steered messages (claudeSteerActivity in main/claude-driver.js). */
const isSteerReadActivity = (activity: AgentActivity) =>
  activity.type === 'result' && Boolean(activity.key?.startsWith('steer-')) && STEER_READ_TITLE.test(activity.title);

/** How many steered messages a run part reports read ("Read your 2 messages"). */
const steerReadCount = (message: Message) => {
  let count = 0;
  for (const activity of message.activities ?? []) {
    if (isSteerReadActivity(activity)) count += Number(STEER_READ_TITLE.exec(activity.title)?.[1] ?? 1);
  }
  return count;
};

/**
 * Whether the run's driver reports when the model read a steered message.
 * Claude does (at its next tool call, or as its next turn); Codex and fx fold
 * a steer in at their next step without saying so.
 */
const reportsSteerReads = (message: Message | undefined) => Boolean(message?.modelId?.startsWith('claude:'));

/** Whether a run part lists any steps (what folding hides). */
const runPartHasSteps = (message: Message) =>
  (message.activities ?? []).some(
    (activity) => !activity.visual && !activity.mcpApp && !activity.theme && !activity.questionAnswers?.length && !isSteerReadActivity(activity)
  );

type RunPartFold = 'open' | 'tail' | 'visuals';

const visibleRunSegments = (segments: AgentRunSegment[], fold: RunPartFold, completed: boolean) => {
  if (fold === 'open') return segments;

  // A diff or hook may arrive after the reply. For a completed run, fold up
  // to the step *before* the last nonblank text, hiding later steps too.
  // Keep the whole answer together across visuals and /btw asides.
  const answerEnd = fold === 'tail' && completed
    ? segments.findLastIndex((segment) => segment.kind === 'text' && segment.text.trim().length > 0)
    : -1;
  const boundary = segments.findLastIndex((segment, index) =>
    segment.kind === 'activities' && (answerEnd < 0 || index < answerEnd)
  );
  return segments.filter((segment, index) => {
    if (segment.kind === 'activities') return false;
    if (segment.kind === 'text' || segment.kind === 'btw') return fold === 'tail' && index > boundary;
    return true; // Standalone cards stay pinned in every part.
  });
};

const AnsweredQuestions = React.memo(function AnsweredQuestions({ pairs, activityId, pending = false }: {
  pairs: NonNullable<AgentActivity['questionAnswers']>;
  activityId?: string;
  pending?: boolean;
}) {
  const match = React.useContext(ActivitySearchContext);
  const found = !!activityId && match === activityId;
  const [expanded, setExpanded] = useState(true);
  const open = expanded || found;
  return (
    <div className="answered-questions" data-found-activity={found || undefined}>
      <button type="button" aria-expanded={open} onClick={() => setExpanded(!open)}>
        {!pending && <CircleCheck size={15} aria-hidden="true" />}
        {pending ? 'Reply to' : 'Answered'} {pairs.length} {pairs.length === 1 ? 'question' : 'questions'}
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <dl>
          {pairs.map(({ question, answer }, index) => (
            <div key={index}>
              <dt>{question}</dt>
              <dd>{answer}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
});

const AgentRunHeader: React.FC<{
  running: boolean;
  startedAt?: string;
  completedAt?: string;
  foldable: boolean;
  open: boolean;
  onToggle: () => void;
}> = ({ running, startedAt, completedAt, foldable, open, onToggle }) => (
  <div className="agent-run-header">
    {foldable ? (
      <button
        type="button"
        className="agent-run-header-toggle"
        onClick={onToggle}
        aria-expanded={open}
        title={open ? 'Hide the steps' : 'Show the steps'}
      >
        Worked for <RunElapsed startedAt={startedAt} completedAt={completedAt} running={false} />
        <ChevronRight size={14} className={`agent-run-header-chevron${open ? ' open' : ''}`} />
      </button>
    ) : (
      <span>
        {running ? 'Working for ' : 'Worked for '}
        <RunElapsed startedAt={startedAt} completedAt={completedAt} running={running} />
      </span>
    )}
  </div>
);

/**
 * One stretch of an agent turn's output: its text, steps, visuals and /btw
 * asides in the order they happened.
 */
type AgentRunPartProps = {
  message: Message;
  fold: RunPartFold;
  runRunning?: boolean;
  /** Copy the part's text: only once the whole run is over. */
  copyable: boolean;
  btwExchanges: BtwExchange[];
  renderBtwAside?: (exchange: BtwExchange) => React.ReactNode;
  onAuthenticateProvider?: (providerId: string) => void;
  authenticatingProviderId?: string | null;
  onContinueRetryableError?: (messageId: string, mode: 'continue' | 'retry') => void;
  retryBusy?: boolean;
  onSelectAnotherModel?: () => void;
  onSendMcpAppMessage?: (text: string) => Promise<McpAppSendMessageResult>;
  /**
   * The run's header, on its first part. Plain values rather than an element,
   * so a part re-renders only when what it shows changed (the run streams
   * into its last part many times a second).
   */
  header?: boolean;
  headerRunning?: boolean;
  headerStartedAt?: string;
  headerCompletedAt?: string;
  foldable?: boolean;
  stepsOpen?: boolean;
  onToggleSteps?: () => void;
  /** The run's outcome line under the header (stopped, failed, waiting on background work). */
  statusLine?: string;
};

const AgentRunPart = React.memo(function AgentRunPart({
  message,
  fold,
  runRunning,
  copyable,
  btwExchanges,
  renderBtwAside,
  onAuthenticateProvider,
  authenticatingProviderId,
  onContinueRetryableError,
  retryBusy,
  onSelectAnotherModel,
  onSendMcpAppMessage,
  header,
  headerRunning = false,
  headerStartedAt,
  headerCompletedAt,
  foldable = false,
  stepsOpen = false,
  onToggleSteps,
  statusLine,
}: AgentRunPartProps) {
  const isRunning = message.status === 'running';
  const reply = useMemo(() => ({ id: message.id, running: isRunning }), [message.id, isRunning]);
  const hasContent = message.content.trim().length > 0;
  // A long run carries hundreds of activities; sorting them into segments is
  // only redone when the run's activities or /btw asides actually changed.
  // While streaming text appends after all activities, update only the
  // trailing text segment in O(1) instead of re-sorting every step on each chunk.
  const previousSegmentsStateRef = useRef<{
    messageId: string;
    activities: typeof message.activities;
    btwExchanges: typeof btwExchanges | undefined;
    content: string;
    prefix: string;
    maxMarkerOffset: number;
    segments: AgentRunSegment[];
  }>({
    messageId: '',
    activities: undefined,
    btwExchanges: undefined,
    content: '',
    prefix: '',
    maxMarkerOffset: 0,
    segments: [],
  });
  const segments = useMemo(() => {
    const prev = previousSegmentsStateRef.current;
    const activities = message.activities ?? [];
    if (
      prev.messageId === message.id &&
      prev.activities === message.activities &&
      prev.btwExchanges === btwExchanges &&
      prev.segments.length > 0 &&
      message.content.length >= prev.content.length &&
      prev.content.length >= prev.maxMarkerOffset &&
      (prev.prefix.length === 0 || message.content.startsWith(prev.prefix))
    ) {
      const last = prev.segments[prev.segments.length - 1];
      if (last?.kind === 'text') {
        const next = prev.segments.slice();
        next[next.length - 1] = {
          kind: 'text',
          text: message.content.slice(last.startOffset),
          startOffset: last.startOffset,
        };
        previousSegmentsStateRef.current = { ...prev, content: message.content, segments: next };
        return next;
      }
      if (message.content === prev.content) {
        return prev.segments;
      }
      if (message.content.length > prev.maxMarkerOffset) {
        const next: AgentRunSegment[] = [
          ...prev.segments,
          { kind: 'text', text: message.content.slice(prev.maxMarkerOffset), startOffset: prev.maxMarkerOffset },
        ];
        previousSegmentsStateRef.current = {
          ...prev,
          content: message.content,
          prefix: message.content.slice(0, prev.maxMarkerOffset),
          segments: next,
        };
        return next;
      }
    }

    const filteredActivities = activities.some(isSteerReadActivity)
      ? activities.filter((activity) => !isSteerReadActivity(activity))
      : activities;
    const next = buildAgentRunSegments(
      message.content,
      filteredActivities,
      btwExchanges,
      prev.segments
    );
    let maxMarkerOffset = 0;
    for (const activity of filteredActivities) {
      const offset = activity.contentOffset ?? 0;
      if (offset > maxMarkerOffset) maxMarkerOffset = offset;
    }
    if (btwExchanges?.length) {
      for (const exchange of btwExchanges) {
        if (exchange.contentOffset === undefined) {
          maxMarkerOffset = Number.POSITIVE_INFINITY;
          break;
        }
        if (exchange.contentOffset > maxMarkerOffset) maxMarkerOffset = exchange.contentOffset;
      }
    }
    const lastSegment = next[next.length - 1];
    const prefixEnd =
      lastSegment?.kind === 'text'
        ? lastSegment.startOffset
        : Number.isFinite(maxMarkerOffset)
          ? Math.min(maxMarkerOffset, message.content.length)
          : message.content.length;
    previousSegmentsStateRef.current = {
      messageId: message.id,
      activities: message.activities,
      btwExchanges,
      content: message.content,
      prefix: message.content.slice(0, prefixEnd),
      maxMarkerOffset,
      segments: next,
    };
    return next;
  }, [message.id, message.content, message.activities, btwExchanges]);
  // A run that changes one theme several times shows its full card (with Save)
  // once, on the last change; earlier ones shrink to a line.
  const latestThemeCards = useMemo(() => {
    const latest = new Map<string, string>();
    for (const segment of segments) {
      if (segment.kind === 'theme') latest.set(segment.activity.theme.id, segment.activity.id);
    }
    return new Set(latest.values());
  }, [segments]);
  const visibleSegments = visibleRunSegments(segments, fold, message.status === 'done');
  const lastSegment = segments.at(-1);
  // Between steps (or before the first), say the agent is thinking.
  const thinking =
    isRunning &&
    (!lastSegment ||
      lastSegment.kind === 'answers' ||
      lastSegment.kind === 'visual' ||
      lastSegment.kind === 'mcp-app' ||
      lastSegment.kind === 'theme' ||
      (lastSegment.kind === 'activities' &&
        !lastSegment.activities.some((activity) => activity.status === 'running' || activity.status === 'waiting')));

  // A folded run's earlier part with no visuals shows nothing but its header.
  const empty = visibleSegments.length === 0 && !thinking && !message.error;
  return (
    <div
      data-message-id={message.id}
      className={`message agent agent-run ${message.status ?? ''}${empty ? ' agent-run-part-empty' : ''}`}
    >
      {header && (
        <AgentRunHeader
          running={headerRunning}
          startedAt={headerStartedAt}
          completedAt={headerCompletedAt}
          foldable={foldable}
          open={stepsOpen}
          onToggle={onToggleSteps ?? noop}
        />
      )}
      {header && statusLine && (
        <div className="agent-status-line">
          <span>{statusLine}</span>
        </div>
      )}
      {visibleSegments.map((segment, index) =>
        segment.kind === 'activities' ? (
          <AgentActivityCard
            key={segment.activities[0].id}
            activities={segment.activities}
            runStatus={message.status}
            runRunning={runRunning}
            live={isRunning && index === visibleSegments.length - 1}
            thinking={thinking && index === visibleSegments.length - 1}
          />
        ) : segment.kind === 'answers' ? (
          <React.Fragment key={segment.id}>
            <AnsweredQuestions pairs={segment.pairs} activityId={segment.id} />
            {thinking && index === visibleSegments.length - 1 && <ThinkingRow />}
          </React.Fragment>
        ) : segment.kind === 'visual' ? (
          // One stable element: remounting the frame would reload the page.
          <React.Fragment key={segment.activity.id}>
            <HtmlVisual visual={segment.activity.visual} />
            {thinking && index === visibleSegments.length - 1 && <ThinkingRow />}
          </React.Fragment>
        ) : segment.kind === 'mcp-app' ? (
          <React.Fragment key={segment.activity.id}>
            <PaneErrorBoundary name="MCP App" resetKey={segment.activity.id} compact>
              <LazyMcpAppVisual
                mcpApp={segment.activity.mcpApp}
                rawInput={segment.activity.input}
                rawOutput={segment.activity.output}
                status={segment.activity.status}
                onSendMessage={onSendMcpAppMessage}
              />
            </PaneErrorBoundary>
            {thinking && index === visibleSegments.length - 1 && <ThinkingRow />}
          </React.Fragment>
        ) : segment.kind === 'theme' ? (
          <React.Fragment key={segment.activity.id}>
            <ThemeCard
              summary={segment.activity.theme}
              note={segment.activity.detail}
              compact={!latestThemeCards.has(segment.activity.id)}
            />
            {thinking && index === visibleSegments.length - 1 && <ThinkingRow />}
          </React.Fragment>
        ) : segment.kind === 'btw' ? (
          <React.Fragment key={`btw-${segment.exchange.id}`}>{renderBtwAside?.(segment.exchange)}</React.Fragment>
        ) : segment.text.trim() ? (
          <MarkdownReplyContext.Provider key={`text-${segment.startOffset}`} value={reply}>
            <StreamingMarkdownContent content={segment.text} refLinks />
          </MarkdownReplyContext.Provider>
        ) : null
      )}
      {thinking && !lastSegment && <ThinkingRow label={message.preparationStage} />}
      {!message.error && message.retryable && onContinueRetryableError && isRestartInterruptedMessage(message) && (
        <div className="agent-status-line agent-interrupted-resume" data-testid="interrupted-resume-prompt">
          <span>{message.statusText || 'Interrupted by app restart.'}</span>
          <button
            type="button"
            className="provider-auth-button compact"
            onClick={() => onContinueRetryableError(message.id, message.resumeWith ?? 'continue')}
            disabled={retryBusy}
          >
            {retryBusy ? 'Resuming…' : 'Resume'}
          </button>
        </div>
      )}
      {message.error &&
        (() => {
          if (message.authProviderId && onAuthenticateProvider) {
            return (
              <ProviderAuthPrompt
                providerId={message.authProviderId}
                onAuthenticate={onAuthenticateProvider}
                busy={authenticatingProviderId === message.authProviderId}
              />
            );
          }
          const safeActionUrl = parseSafeActionHttpsUrl(message.actionUrl);
          const showRetry = Boolean(message.retryable && onContinueRetryableError);
          const showModelSwitch = Boolean(message.suggestModelSwitch && onSelectAnotherModel);
          if (showRetry && !showModelSwitch && !safeActionUrl) {
            return (
              <RetryableErrorPrompt
                error={message.error}
                resumeWith={message.resumeWith}
                busy={retryBusy}
                onContinue={() => onContinueRetryableError!(message.id, message.resumeWith ?? 'continue')}
              />
            );
          }
          if (showRetry || showModelSwitch || safeActionUrl) {
            return (
              <div className="agent-error agent-auth-error">
                <span>{message.error}</span>
                {showRetry && (
                  <button
                    type="button"
                    className="provider-auth-button compact"
                    onClick={() => onContinueRetryableError!(message.id, message.resumeWith ?? 'continue')}
                    disabled={retryBusy}
                  >
                    {retryBusy ? 'Continuing…' : message.resumeWith === 'retry' ? 'Retry' : 'Continue'}
                  </button>
                )}
                {showModelSwitch && (
                  <button
                    type="button"
                    className="provider-auth-button compact"
                    onClick={onSelectAnotherModel}
                  >
                    Select another model
                  </button>
                )}
                {safeActionUrl && (
                  <button
                    type="button"
                    className="provider-auth-button compact"
                    title={safeActionUrl}
                    onClick={() => void window.orion?.openExternalUrl?.(safeActionUrl)}
                  >
                    {message.actionLabel?.trim() || 'Learn more'}
                  </button>
                )}
              </div>
            );
          }
          return <div className="agent-error">{message.error}</div>;
        })()}
      {copyable && fold !== 'visuals' && hasContent && !isRunning && <CopyMessageButton text={message.content} />}
    </div>
  );
});

const noop = () => {};

/**
 * Under a message steered into a live run: sent, then seen once the agent
 * read it, for drivers that report it (reportsSteerReads); a plain "sent"
 * for the others. Gone once the run is over.
 */
const SteeredMessageReceipt: React.FC<{ state: 'sending' | 'pending' | 'seen' | 'sent'; machineName?: string }> = ({
  state,
  machineName,
}) => (
  <div key={state} className={`steer-receipt ${state}`} role="status">
    {state === 'sending' ? (
      <>
        <span className="steer-receipt-dot" aria-hidden="true" />
        Sending to {machineName ?? 'the agent'}…
      </>
    ) : state === 'seen' ? (
      <>
        <Check size={12} /> Seen
      </>
    ) : state === 'pending' ? (
      <>
        <span className="steer-receipt-dot" aria-hidden="true" />
        Sent · the agent reads it after its current step
      </>
    ) : (
      <>
        <Check size={12} /> Sent · the agent takes it in at its next step
      </>
    )}
  </div>
);

const NO_BTW_EXCHANGES: BtwExchange[] = [];

export type ChatMessageProps = {
  message: Message;
  /** An agent run's work start (ISO): the user's message it answers, see workStartedAt. */
  workSince?: string;
  /** Whether work owned by this turn is still live, including background agents. */
  runRunning?: boolean;
  btwExchanges?: BtwExchange[];
  renderBtwAside?: (exchange: BtwExchange) => React.ReactNode;
  onAuthenticateProvider?: (providerId: string) => void;
  authenticatingProviderId?: string | null;
  onContinueRetryableError?: (messageId: string, mode: 'continue' | 'retry') => void;
  retryBusy?: boolean;
  onSelectAnotherModel?: () => void;
  onSendMcpAppMessage?: (text: string) => Promise<McpAppSendMessageResult>;
  onDiscardClaudeBackgroundTasks?: (messageId: string, runId: string) => void;
  /** Set on the user's own messages while the thread is idle: edit it and continue from there. */
  onEdit?: (messageId: string) => void;
};

export const ChatMessage = React.memo(function ChatMessage({
  message,
  workSince,
  runRunning,
  btwExchanges,
  renderBtwAside,
  onAuthenticateProvider,
  authenticatingProviderId,
  onContinueRetryableError,
  retryBusy,
  onSelectAnotherModel,
  onSendMcpAppMessage,
  onDiscardClaudeBackgroundTasks,
  onEdit,
}: ChatMessageProps) {
  const attachments = message.attachments ?? [];
  const backgroundIntervention = message.claudeBackgroundIntervention;

  if (message.questionAnswers?.length) {
    return (
      <div data-message-id={message.id} className="question-reply">
        <AnsweredQuestions pairs={message.questionAnswers} />
      </div>
    );
  }

  if (message.kind === 'claude-background-intervention' && backgroundIntervention) {
    // Background shells the finished turn left running (dev servers, watchers),
    // as in T3 Code: one quiet line with a Stop action, gone once they end on
    // their own. Shells the agent waits on never get here: they keep the turn
    // Working (wait_for_background_tasks).
    const { status, tasks, error } = backgroundIntervention;
    if (status === 'settled') return null;
    const only = tasks.length === 1 ? tasks[0] : null;
    return (
      <div className="message system claude-background-shells" title={tasks.join('\n')}>
        <Terminal size={13} />
        <span className="claude-background-shells-label">
          {status === 'stopped' ? 'Stopped ' : 'Running '}
          {only ? <code>{only}</code> : `${tasks.length} background commands`}
        </span>
        {status === 'error' && error && <span className="claude-background-shells-error">{error}</span>}
        {status !== 'stopped' && onDiscardClaudeBackgroundTasks && (
          <button
            type="button"
            className="claude-background-shells-stop"
            disabled={status === 'stopping'}
            onClick={() => onDiscardClaudeBackgroundTasks(message.id, backgroundIntervention.runId)}
          >
            {status === 'stopping' ? 'Stopping…' : 'Stop'}
          </button>
        )}
      </div>
    );
  }

  if (message.role === 'agent' && message.kind === 'agent-run') {
    // A lone run (the transcript gathers runs into AgentRunGroup itself).
    return (
      <AgentRunGroup
        parts={[message]}
        btwAsides={[btwExchanges]}
        workSince={workSince}
        liveRunId={runRunning ? message.id : undefined}
        renderBtwAside={renderBtwAside}
        onAuthenticateProvider={onAuthenticateProvider}
        authenticatingProviderId={authenticatingProviderId}
        onContinueRetryableError={onContinueRetryableError}
        retryBusy={retryBusy}
        onSelectAnotherModel={onSelectAnotherModel}
        onSendMcpAppMessage={onSendMcpAppMessage}
      />
    );
  }

  return (
    <div
      data-message-id={message.id}
      className={`message ${message.role}${
        message.role === 'user' && message.steer
          ? // Another machine's copy of a steer shown from here: already on screen.
            pendingRemoteSteers.isAdoptedEcho(message.id)
            ? ' steered steer-adopted'
            : ' steered'
          : ''
      }`}
    >
      {message.role === 'agent' ? (
        <MarkdownReplyContext.Provider value={{ id: message.id, running: false }}>
          <StreamingMarkdownContent content={message.content} refLinks />
        </MarkdownReplyContext.Provider>
      ) : (
        <>
          {message.content && (
            <div className="whitespace-pre-wrap break-words">
              <ThreadReferenceText text={message.content} />
            </div>
          )}
          {attachments.length > 0 && (
            <div className="message-attachments">
              {attachments.map((attachment) => (
                <div key={attachment.id} className="message-attachment" title={attachment.path}>
                  {attachment.path?.startsWith(REMOTE_ONLY_PATH_PREFIX) ? (
                    <span className="attachment-file-thumb">
                      {remoteAttachmentTooLarge(attachment.size)
                        ? `On host · over ${REMOTE_COPY_LIMIT_MIB} MiB`
                        : 'On host'}
                    </span>
                  ) : <AttachmentThumb attachment={attachment} />}
                  {/* Still on its way to the machine the thread runs on. */}
                  {message.role === 'user' && attachment.path && (
                    <RemoteUploadStatus path={attachment.path} variant="message" />
                  )}
                  <span>{attachment.name}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {(message.role === 'user' || message.role === 'agent') && message.content.trim() && (
        <CopyMessageButton text={message.content} />
      )}
      {message.role === 'user' && onEdit && (
        <button
          type="button"
          className="message-copy-btn message-edit-btn"
          onClick={() => onEdit(message.id)}
          aria-label="Edit message"
          title="Edit and continue from here"
        >
          <Pencil size={13} />
        </button>
      )}
    </div>
  );
});

export type AgentRunGroupProps = {
  /**
   * The run: its agent-run messages, with any messages steered into it in
   * between (steering splits the stored run at each steered message, see
   * recordSteeredMessage in App.tsx). Usually one agent-run.
   */
  parts: Message[];
  findMessageId?: string;
  findActivityId?: string;
  /** Each part's /btw asides (same order as `parts`). */
  btwAsides: (BtwExchange[] | undefined)[];
  /** The run's work start (ISO): the user's message it answers, see workStartedAt. */
  workSince?: string;
  /** Set on the thread's live run (background work keeps it live after its turn). */
  liveRunId?: string;
  /** How many of the steered messages in `parts` the agent reported read (the first ones: it reads them in order). */
  steersRead?: number;
  /** Whether the run's driver reports reads at all (reportsSteerReads). */
  reportsReads?: boolean;
  renderBtwAside?: (exchange: BtwExchange) => React.ReactNode;
  onAuthenticateProvider?: (providerId: string) => void;
  authenticatingProviderId?: string | null;
  onContinueRetryableError?: (messageId: string, mode: 'continue' | 'retry') => void;
  retryBusy?: boolean;
  onSelectAnotherModel?: () => void;
  onSendMcpAppMessage?: (text: string) => Promise<McpAppSendMessageResult>;
};

const sameItems = <T,>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

/**
 * One agent run, as in T3 Code: no cards. A plain "Working for 5s" line heads
 * the live run with its steps listed flat underneath; once it ends the line
 * reads "Worked for 8s ›" and the steps fold away behind it, leaving the final
 * answer. Stops, failures and background waits keep their status line. The
 * time counts from the user's message (`workSince`), so a turn the agent was
 * re-invoked for after a background wait includes the wait.
 *
 * Steering never interrupts the run, and neither does its transcript: a
 * message steered in sits between the run's parts with a sent/seen receipt,
 * under one header that keeps counting, and nothing folds until the whole run
 * is over.
 */
export const AgentRunGroup = React.memo(
  function AgentRunGroup({
    parts,
    btwAsides,
    findMessageId,
    findActivityId,
    workSince,
    liveRunId,
    steersRead = 0,
    reportsReads = false,
    renderBtwAside,
    onAuthenticateProvider,
    authenticatingProviderId,
    onContinueRetryableError,
    retryBusy,
    onSelectAnotherModel,
    onSendMcpAppMessage,
  }: AgentRunGroupProps) {
    const [manualSteps, setStepsOpen] = useState(false);
    const stepsOpen = manualSteps || !!findMessageId;
    const toggleSteps = useCallback(() => setStepsOpen((open) => !open), []);
    const runParts = parts.filter((part) => part.kind === 'agent-run');
    const firstRun = runParts[0];
    const lastRun = runParts.at(-1);
    const running = lastRun?.status === 'running';
    const foldable = !running && runParts.some(runPartHasSteps);
    const folded = foldable && !stepsOpen;
    // The split parts carry the steer caption; the run's own outcome
    // (stopped, failed, waiting on background tasks) is its last part's.
    // Suppress the top status banner when the bottom interrupted-run Resume
    // banner already shows the same restart notice alongside its Resume action.
    const statusText = lastRun?.statusText;
    const showsInterruptedResumeBanner = Boolean(
      lastRun &&
        !lastRun.error &&
        lastRun.retryable &&
        onContinueRetryableError &&
        isRestartInterruptedMessage(lastRun)
    );
    const statusLine =
      statusText &&
      !running &&
      !showsInterruptedResumeBanner &&
      statusText !== 'Finished.' &&
      statusText !== STEERED_RUN_CAPTION
        ? statusText
        : undefined;
    const header = !!firstRun && (running || !!firstRun.startedAt);
    let steerNumber = 0;

    return (
      <>
        {parts.map((part, index) => {
          if (part.kind === 'agent-run') {
            const first = part === firstRun;
            return (
              <ActivitySearchContext.Provider key={part.id} value={findMessageId === part.id ? findActivityId : undefined}>
                <AgentRunPart
                  message={part}
                  fold={folded ? (part === lastRun ? 'tail' : 'visuals') : 'open'}
                  runRunning={part.status === 'running' || part.id === liveRunId}
                  copyable={!running}
                  btwExchanges={btwAsides[index] ?? NO_BTW_EXCHANGES}
                  renderBtwAside={renderBtwAside}
                  onAuthenticateProvider={onAuthenticateProvider}
                  authenticatingProviderId={part.authProviderId ? authenticatingProviderId : undefined}
                  onContinueRetryableError={part.retryable ? onContinueRetryableError : undefined}
                  retryBusy={part.retryable ? retryBusy : undefined}
                  onSelectAnotherModel={part.suggestModelSwitch ? onSelectAnotherModel : undefined}
                  onSendMcpAppMessage={onSendMcpAppMessage}
                  {...(first && header
                    ? {
                        header: true,
                        headerRunning: running,
                        headerStartedAt: workSince ?? part.startedAt,
                        headerCompletedAt: lastRun?.completedAt,
                        foldable,
                        stepsOpen,
                        onToggleSteps: toggleSteps,
                        statusLine,
                      }
                    : {})}
                />
              </ActivitySearchContext.Provider>
            );
          }
          steerNumber += 1;
          const receipt = !reportsReads ? 'sent' : steerNumber <= steersRead ? 'seen' : 'pending';
          return (
            <React.Fragment key={part.id}>
              <ChatMessage message={part} />
              {running && !part.questionAnswers?.length && <SteeredMessageReceipt state={receipt} />}
              {renderBtwAside && btwAsides[index]?.map(renderBtwAside)}
            </React.Fragment>
          );
        })}
        {!running && <ChangedFiles parts={runParts} />}
      </>
    );
  },
  // The transcript rebuilds its runs on every streamed chunk; a run
  // re-renders only when one of its own messages (or a prop) changed.
  (previous, next) =>
    (Object.keys(next) as (keyof AgentRunGroupProps)[]).every((key) =>
      key === 'parts' || key === 'btwAsides'
        ? sameItems<unknown>(previous[key], next[key])
        : Object.is(previous[key], next[key])
    ) && Object.keys(previous).length === Object.keys(next).length
);

export const AgentsWelcome: React.FC<{
  projectName?: string | null;
  selectedProjectId?: string | null;
  canChangeProject?: boolean;
  /** When provided (and changing is allowed), the project name opens the project picker. */
  onOpenProjectPicker?: () => void;
  /** Enables the Claude Code / Codex import card above the heading. */
  agentModels?: AgentModel[];
  /** Optional card shown below the welcome heading (e.g. Durango Credits on-ramp when no local CLI is authenticated). */
  welcomeBanner?: React.ReactNode;
}> = ({
  projectName,
  selectedProjectId,
  canChangeProject,
  onOpenProjectPicker,
  agentModels,
  welcomeBanner,
}) => {
  // Always interactive when changing is allowed: "No project" is an option
  // even before any project has been added.
  const interactive = !!canChangeProject && !!onOpenProjectPicker;
  const noProject = isNoProjectId(selectedProjectId);

  return (
    <div className="agents-welcome">
      {agentModels && (
        <React.Suspense fallback={null}>
          <LazySessionImportCard agentModels={agentModels} />
        </React.Suspense>
      )}
      <div className="agents-welcome-icon">
        <Sparkles size={26} />
      </div>
      <h2>
        {noProject ? 'What should we work on' : 'What should we build in'}{' '}
        {interactive ? (
          <span className="agents-welcome-project">
            <button
              type="button"
              className="agents-welcome-project-trigger"
              onClick={onOpenProjectPicker}
              aria-haspopup="dialog"
              title="Change project"
            >
              <strong>{noProject ? 'without a project' : (projectName ?? 'this project')}</strong>
              <ChevronDown size={18} className="agents-welcome-project-chevron" />
            </button>
          </span>
        ) : (
          <strong>{noProject ? 'without a project' : (projectName ?? 'this project')}</strong>
        )}
        ?
      </h2>
      {welcomeBanner}
    </div>
  );
};

export type { ChatScrollAnchor, ChatScrollPosition };

/**
 * Long threads only mount their latest messages: rendering every agent run's
 * markdown is what made opening (and re-rendering) a thread with hundreds of
 * turns slow. Older messages are added a page at a time as the reader nears
 * the top, keeping what they were looking at in place.
 */
const TRANSCRIPT_WINDOW_INITIAL = 20;
const TRANSCRIPT_WINDOW_STEP = 20;
/** How close (px, at least a viewport) to the top of the rendered window an earlier page is added. */
const TRANSCRIPT_LOAD_MARGIN = 800;

const NO_MESSAGES: Message[] = [];

/**
 * Scroll state for one transcript. The split view mounts a transcript per pane,
 * so each pane gets its own set instead of sharing one shell-wide group.
 */
export type PaneChatRefs = {
  chatScrollRef: React.RefObject<HTMLDivElement | null>;
  chatEndRef: React.RefObject<HTMLDivElement | null>;
  chatPinnedRef: React.MutableRefObject<boolean>;
  chatScrollTopRef: React.MutableRefObject<number>;
};

/** Why a remote thread's machine can't send its copy now. */
export type RemoteMachineUnreachable = 'offline' | 'unpaired' | 'disabled' | 'signed_out';

const remoteUnreachableNote = (reason: RemoteMachineUnreachable, machineName: string) =>
  reason === 'signed_out'
    ? `${machineName} is signed out of Durango Code. Sign in there to load this thread.`
    : reason === 'disabled'
    ? `Remote control is off. Turn it on in Settings → Remote Control to load this thread from ${machineName}.`
    : reason === 'unpaired'
      ? `${machineName} isn't paired with this machine any more. Pair it again in Settings → Remote Control to load this thread.`
      : `Waiting for ${machineName} to come online. This thread loads when it reconnects.`;

export type ChatTranscriptProps = {
  threadId: string;
  /** Whether this pane is the focused pane (for pane-scoped shortcuts like ⌘F). */
  focused?: boolean;
  projectName?: string | null;
  /** Welcome-screen project picker (only used while the thread is empty). */
  canChangeProject?: boolean;
  onOpenProjectPicker?: () => void;
  /** Models available for imported Claude Code / Codex threads (welcome screen). */
  agentModels?: AgentModel[];
  /** Optional card shown on an empty thread's welcome screen. */
  welcomeBanner?: React.ReactNode;
  mediaBaseDirs: string[];
  isSending: boolean;
  /** Why a thread on another machine can't load from it now; absent while it can. */
  remoteMachineUnreachable?: RemoteMachineUnreachable;
  steerSupported: boolean;
  steerReady: boolean;
  authenticatingProviderId: string | null;
  /** Scroll bookkeeping for the pane this transcript is mounted in. */
  chatScrollRef: PaneChatRefs['chatScrollRef'];
  chatEndRef: PaneChatRefs['chatEndRef'];
  chatPinnedRef: PaneChatRefs['chatPinnedRef'];
  chatScrollTopRef: PaneChatRefs['chatScrollTopRef'];
  /** Where each thread was left, so switching agents comes back to that spot. */
  chatScrollPositionsRef: React.MutableRefObject<Map<string, ChatScrollPosition>>;
  tasksCardPosition: { x: number; y: number } | null;
  tasksCardCollapsed: boolean;
  tasksCardDismissedFor: string | null;
  onMoveTasksCard: (threadId: string, position: { x: number; y: number }) => void;
  onToggleTasksCard: (threadId: string) => void;
  onDismissTasksCard: (threadId: string, messageId: string) => void;
  onContinueBtw: ContinueBtw;
  onDismissBtwExchange: (threadId: string, exchangeId: string) => void;
  onAuthenticateProvider: (providerId: string) => void;
  onContinueRetryableError?: (threadId: string, messageId: string, mode: 'continue' | 'retry') => void;
  onSelectAnotherModel?: (threadId: string) => void;
  onDiscardClaudeBackgroundTasks: (threadId: string, messageId: string, runId: string) => void;
  onSteerQueuedMessage: (threadId: string, queuedId: string) => void;
  /** Restore a queued message back into the composer for editing and remove it from the queue. */
  onEditQueuedMessage?: (threadId: string, queuedId: string) => void;
  /** Edit an earlier user message: the transcript is cut there and the text goes back to the composer. */
  onEditMessage?: (threadId: string, messageId: string) => void;
  /** Send a user-confirmed follow-up message proposed by an inline MCP App (`ui/message`). */
  onSendMcpAppMessage?: (threadId: string, text: string) => Promise<McpAppSendMessageResult>;
  /** Open a file path referenced in a tool call or diff in the Code tab. */
  onOpenFileInCode?: (filePath: string, remote?: Thread['remote']) => void;
};

const EMPTY_REMOTE_STEER_VIEW: ReturnType<typeof reconcileRemoteSteers> = {
  visible: [],
  echoes: new Map(),
};

/**
 * Owns the high-frequency selected-thread subscription. Streaming chunks now
 * re-render this boundary only; memoized historical messages retain their
 * object identity and are skipped by React.
 */
export type TranscriptItem =
  | { kind: 'message'; message: Message }
  | {
      kind: 'run';
      /** The run's first message, in the whole transcript: stable while earlier pages load. */
      key: string;
      firstPartIndex: number;
      /** Its messages inside the window. */
      parts: Message[];
      /** How many of the steered messages in `parts` the agent reported read. */
      steersRead: number;
      reportsReads: boolean;
    };

/**
 * The window's messages (from `start`), with each agent run gathered into one
 * item: its agent-run messages and the messages steered into it, which split
 * the stored run (recordSteeredMessage in App.tsx). A run can start with
 * steered messages when they were sent before it showed any output (its empty
 * bubble moves below each one). Runs are found in the whole transcript, so a
 * run the window cuts keeps its key (and its mounted parts) when an earlier
 * page loads.
 */
export const groupTranscriptRuns = (messages: Message[], start: number): TranscriptItem[] => {
  const startTime = perfStart();
  const items: TranscriptItem[] = [];
  const steeredAt = (index: number) => messages[index]?.role === 'user' && isSteer(messages, index);
  const steersLeadIntoRun = (index: number) => {
    let next = index;
    while (steeredAt(next)) next += 1;
    return next > index && messages[next]?.kind === 'agent-run';
  };
  // Only the run crossing the window boundary needs its earlier receipts.
  let index = Math.min(messages.length, Math.max(0, start));
  while (index > 0 && index < messages.length) {
    const previous = messages[index - 1];
    if (steeredAt(index - 1) ||
      (previous.kind === 'agent-run' && (steeredAt(index) ||
        (messages[index].kind === 'agent-run' && previous.statusText === STEERED_RUN_CAPTION)))) {
      index -= 1;
    } else break;
  }
  while (index < messages.length) {
    const first = index;
    const message = messages[index];
    if (message.kind !== 'agent-run' && !steersLeadIntoRun(index)) {
      if (index >= start) items.push({ kind: 'message', message });
      index += 1;
      continue;
    }
    index += 1;
    while (index < messages.length) {
      const next = messages[index];
      const previous = messages[index - 1];
      const continues =
        steeredAt(index) ||
        (next.kind === 'agent-run' &&
          (steeredAt(index - 1) || (previous.kind === 'agent-run' && previous.statusText === STEERED_RUN_CAPTION)));
      if (!continues) break;
      index += 1;
    }
    if (index <= start) continue;
    const parts = messages.slice(Math.max(first, start), index);
    let steersRead = 0;
    let reportsReads = false;
    if (index - first > 1) {
      // Reads count against the run's steered messages in order, wherever
      // the driver's note landed (it can reach the transcript before the
      // steer splits it); the ones above the window come first.
      let reads = 0;
      let hiddenSteers = 0;
      for (let at = first; at < index; at += 1) {
        const part = messages[at];
        if (part.kind === 'agent-run') {
          reads += steerReadCount(part);
          if (reportsSteerReads(part)) reportsReads = true;
        } else if (at < start) {
          hiddenSteers += 1;
        }
      }
      steersRead = Math.max(0, reads - hiddenSteers);
    }
    items.push({ kind: 'run', key: messages[first].id, firstPartIndex: Math.max(first, start), parts, steersRead, reportsReads });
  }
  measureDesktop('group-runs', startTime);
  return items;
};

export const ChatTranscript = React.memo(function ChatTranscript({
  threadId,
  focused = true,
  projectName,
  canChangeProject,
  onOpenProjectPicker,
  agentModels,
  welcomeBanner,
  mediaBaseDirs,
  isSending,
  remoteMachineUnreachable,
  steerSupported,
  steerReady,
  authenticatingProviderId,
  chatScrollRef,
  chatEndRef,
  chatPinnedRef,
  chatScrollTopRef,
  chatScrollPositionsRef,
  tasksCardPosition,
  tasksCardCollapsed,
  tasksCardDismissedFor,
  onMoveTasksCard,
  onToggleTasksCard,
  onDismissTasksCard,
  onContinueBtw,
  onDismissBtwExchange,
  onAuthenticateProvider,
  onContinueRetryableError,
  onSelectAnotherModel,
  onDiscardClaudeBackgroundTasks,
  onSteerQueuedMessage,
  onEditQueuedMessage,
  onEditMessage,
  onSendMcpAppMessage,
  onOpenFileInCode,
}: ChatTranscriptProps) {
  // This thread's shell and transcript only: other threads' output, and
  // streaming into another pane, never re-render this one.
  const { shell, transcript, removeQueuedThreadMessage } = useOrionStore(
    useShallow((state) => ({
      shell: findThread(state.threads, threadId),
      transcript: state.transcripts[threadId],
      removeQueuedThreadMessage: state.removeQueuedThreadMessage,
    }))
  );
  const thread = useMemo(
    () => (shell && transcript ? threadRecordOf(shell, transcript) : undefined),
    [shell, transcript]
  );
  const remoteLinkedFileTarget = useMemo(
    () =>
      shell?.remote
        ? {
            machineId: shell.remote.machineId,
            machineName: shell.remote.machineName,
            ...(shell.remote.threadId ? { threadId: shell.remote.threadId } : {}),
            ...(shell.remote.projectId ? { projectId: shell.remote.projectId } : {}),
          }
        : null,
    [shell?.remote?.machineId, shell?.remote?.machineName, shell?.remote?.threadId, shell?.remote?.projectId]
  );
  const openFileInCodeForThread = useMemo(
    () => (onOpenFileInCode ? (filePath: string) => onOpenFileInCode(filePath, shell?.remote) : null),
    [onOpenFileInCode, shell?.remote]
  );
  const anchorTimerRef = useRef<number | null>(null);
  // A turn sent from the composer shows its prompt and a working run at once,
  // while its start is still preparing (they become the real messages).
  const pendingTurn = usePendingTurn(threadId);
  const storedMessages = thread?.messages ?? NO_MESSAGES;
  const hasThread = Boolean(thread);
  // The thread's transcript. Everything below reads messages from here only.
  const messages = useMemo(
    () =>
      pendingTurn && hasThread
        ? [...storedMessages, pendingTurn.userMessage, pendingTurn.runMessage]
        : storedMessages,
    [pendingTurn, hasThread, storedMessages]
  );
  // Steers on their way to the machine this thread runs on: shown from here
  // until that machine's copy of each is in the transcript, which takes its
  // place in this same render (never both, never neither).
  const remoteSteers = usePendingRemoteSteers(threadId);
  const remoteSteerView = useMemo(() => {
    if (remoteSteers.length === 0) return EMPTY_REMOTE_STEER_VIEW;
    const view = reconcileRemoteSteers(remoteSteers, storedMessages);
    // Before the transcript draws them: the echoes don't rise in again.
    pendingRemoteSteers.adopt(view.echoes.values());
    return view;
  }, [remoteSteers, storedMessages]);
  useEffect(() => {
    if (remoteSteerView.echoes.size === 0) return;
    pendingRemoteSteers.settle(threadId, remoteSteerView.echoes);
  }, [remoteSteerView, threadId]);
  useEffect(() => {
    // A controller may receive the mirror after the original request timed
    // out. Only an exact receipt can retire a delivery-unconfirmed message.
    for (const item of shell?.queuedMessages ?? []) {
      if (item.deliveryUnconfirmed && storedMessages.some((message) => message.steerClientId === item.id)) {
        removeQueuedThreadMessage(threadId, item.id);
      }
    }
  }, [shell?.queuedMessages, storedMessages, threadId, removeQueuedThreadMessage]);
  // A thread on another machine whose copy hasn't been read here yet (a
  // subagent there opened for the first time, say): it fills in once that
  // machine answers (useRemoteThreadSync). Until then it shows a skeleton,
  // not "Starting agent..." for a run long under way, nor the empty-thread
  // welcome. (A turn started from here already shows its message.)
  const readFailure = useRemoteReadFailures((failures) => failures.get(threadId));
  const remoteFailure = readFailure && readFailure.machineId === shell?.remote?.machineId &&
    readFailure.hostThreadId === shell.remote.threadId ? readFailure : undefined;
  const awaitingRemoteCopy =
    Boolean(shell?.remote?.threadId) &&
    messages.length === 0 &&
    (Boolean(remoteFailure) || isSending || (shell?.summary.messageCount ?? 0) > 0);
  const latestAgentRun = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message.role === 'agent' && message.kind === 'agent-run') return message;
    }
    return null;
  }, [messages]);
  const floatingPlan = useMemo(() => {
    if (!latestAgentRun) return null;
    const activity = latestAgentRun.activities?.find((entry) => entry.type === 'plan');
    if (!activity || (activity.plan?.length ?? 0) === 0) return null;
    return {
      messageId: latestAgentRun.id,
      activity,
      runStatus: latestAgentRun.status,
    };
  }, [latestAgentRun]);

  const btwExchanges = thread?.btwExchanges;
  // Each anchor's list keeps its identity while its exchanges are unchanged,
  // so a streamed chunk elsewhere doesn't re-render runs that carry an aside.
  const previousBtwByAnchorRef = useRef(new Map<string, BtwExchange[]>());
  const { btwAsidesByAnchor, leadingBtwAsides, trailingBtwAsides } = useMemo(() => {
    const byAnchor = new Map<string, BtwExchange[]>();
    const leading: BtwExchange[] = [];
    const trailing: BtwExchange[] = [];
    if (!btwExchanges?.length) {
      previousBtwByAnchorRef.current = byAnchor;
      return {
        btwAsidesByAnchor: byAnchor,
        leadingBtwAsides: leading,
        trailingBtwAsides: trailing,
      };
    }

    const messageIds = new Set(messages.map((message) => message.id));
    for (const exchange of btwExchanges) {
      let anchorId =
        exchange.afterMessageId && messageIds.has(exchange.afterMessageId)
          ? exchange.afterMessageId
          : undefined;
      const exchangeTime = new Date(exchange.createdAt).getTime();
      if (!anchorId && Number.isFinite(exchangeTime)) {
        for (let index = messages.length - 1; index >= 0; index--) {
          const messageTime = new Date(messages[index].ts).getTime();
          if (Number.isFinite(messageTime) && messageTime <= exchangeTime) {
            anchorId = messages[index].id;
            break;
          }
        }
      }
      if (anchorId) {
        const anchored = byAnchor.get(anchorId);
        if (anchored) anchored.push(exchange);
        else byAnchor.set(anchorId, [exchange]);
      } else if (Number.isFinite(exchangeTime) && messages.length > 0) {
        leading.push(exchange);
      } else {
        trailing.push(exchange);
      }
    }
    const previous = previousBtwByAnchorRef.current;
    for (const [anchorId, list] of byAnchor) {
      const before = previous.get(anchorId);
      if (before && before.length === list.length && before.every((exchange, index) => exchange === list[index])) {
        byAnchor.set(anchorId, before);
      }
    }
    previousBtwByAnchorRef.current = byAnchor;

    return {
      btwAsidesByAnchor: byAnchor,
      leadingBtwAsides: leading,
      trailingBtwAsides: trailing,
    };
  }, [btwExchanges, messages]);

  // The transcript window: only messages from windowStartId on are mounted
  // (null = the latest TRANSCRIPT_WINDOW_INITIAL, sliding as messages arrive).
  // It is remembered per thread with the scroll offset, so a restored offset
  // lands on the same content.
  const [windowState, setWindowState] = useState<{ threadId: string; startId: string | null }>(() => ({
    threadId,
    startId: chatScrollPositionsRef.current.get(threadId)?.windowStartId ?? null,
  }));
  const requestedWindowStartId =
    windowState.threadId === threadId
      ? windowState.startId
      : (chatScrollPositionsRef.current.get(threadId)?.windowStartId ?? null);
  const savedAnchorMessageId = chatScrollPositionsRef.current.get(threadId)?.anchor?.messageId ?? null;
  // A start whose message is gone (removed, or a transcript reloaded without
  // it) falls back to the latest window, while still keeping a saved anchor in range.
  const { windowStart, windowStartId } = useMemo(
    () =>
      resolveTranscriptWindowStart(
        messages,
        requestedWindowStartId,
        savedAnchorMessageId,
        TRANSCRIPT_WINDOW_INITIAL
      ),
    [messages, requestedWindowStartId, savedAnchorMessageId]
  );
  const transcriptItems = useMemo(
    () => groupTranscriptRuns(messages, windowStart),
    [messages, windowStart]
  );
  // Marks the top of the window; the element after it is the scroll anchor
  // when an earlier page is added above.
  const windowTopRef = useRef<HTMLDivElement | null>(null);
  const prependAnchorRef = useRef<{ node: Element; top: number } | null>(null);
  const windowRef = useRef({ threadId, messages, windowStart, windowStartId, requestedWindowStartId });
  windowRef.current = { threadId, messages, windowStart, windowStartId, requestedWindowStartId };

  const setWindowStartId = useCallback(
    (startId: string | null) => {
      const current = windowRef.current;
      if (current.windowStartId === startId && current.requestedWindowStartId === startId) return;
      const saved = chatScrollPositionsRef.current.get(current.threadId);
      if (saved) chatScrollPositionsRef.current.set(current.threadId, { ...saved, windowStartId: startId });
      setWindowState({ threadId: current.threadId, startId });
    },
    [chatScrollPositionsRef]
  );

  // The id an earlier page would start at, recording what is on screen now so
  // the layout effect below can keep it in place once the page is added.
  const earlierPageStart = useCallback(() => {
    const { messages: all, windowStart: start } = windowRef.current;
    const anchor = windowTopRef.current?.nextElementSibling;
    prependAnchorRef.current = anchor ? { node: anchor, top: anchor.getBoundingClientRect().top } : null;
    return all[Math.max(0, start - TRANSCRIPT_WINDOW_STEP)].id;
  }, []);

  const showEarlierMessages = () => {
    if (windowRef.current.windowStart > 0) setWindowStartId(earlierPageStart());
  };

  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const [hasUnreadWhileScrolledUp, setHasUnreadWhileScrolledUp] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findActiveIndex, setFindActiveIndex] = useState(0);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const outlineRef = useRef<HTMLDivElement | null>(null);
  const pendingJumpMessageIdRef = useRef<string | null>(null);
  const chatContentRef = useRef<HTMLDivElement | null>(null);
  const programmaticScrollTopRef = useRef<number | null>(null);
  const restoreActiveRef = useRef(false);
  const cancelRestoreRef = useRef<(() => void) | null>(null);
  const jumpingToBottomRef = useRef(false);

  const scrollInstant = useCallback((element: HTMLDivElement, top: number) => {
    const before = element.scrollTop;
    element.scrollTo({ top, behavior: 'instant' });
    const after = element.scrollTop;
    if (Math.abs(after - before) > 0.5) {
      programmaticScrollTopRef.current = after;
    }
  }, []);

  const deferredFindQuery = useDeferredValue(findQuery);
  const transcriptSearch = useMemo(
    () => (findOpen && deferredFindQuery.trim() ? findTranscriptMatches(messages, deferredFindQuery) : { matches: [], totalOccurrences: 0 }),
    [findOpen, deferredFindQuery, messages]
  );
  // extractTurnOutline inspects user messages and records each message's index
  // in `messages`; keep the previous array reference across agent streaming
  // chunks while both user message refs and their array indices are unchanged.
  const turnOutlineCacheRef = useRef<{
    userMessages: Message[];
    userIndices: number[];
    entries: ReturnType<typeof extractTurnOutline>;
  }>({
    userMessages: [],
    userIndices: [],
    entries: [],
  });
  const turnOutline = useMemo(() => {
    const prev = turnOutlineCacheRef.current;
    let userCount = 0;
    let same = true;
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (msg.role !== 'user') continue;
      if (same && (prev.userMessages[userCount] !== msg || prev.userIndices[userCount] !== i)) same = false;
      userCount += 1;
    }
    if (same && userCount === prev.userMessages.length) {
      return prev.entries;
    }
    const userMessages: Message[] = [];
    const userIndices: number[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      if (messages[i].role === 'user') {
        userMessages.push(messages[i]);
        userIndices.push(i);
      }
    }
    const entries = extractTurnOutline(messages);
    turnOutlineCacheRef.current = { userMessages, userIndices, entries };
    return entries;
  }, [messages]);

  // Reset find/outline/unread indicators when switching threads.
  useEffect(() => {
    setFindOpen(false);
    setFindQuery('');
    setFindActiveIndex(0);
    setOutlineOpen(false);
    setHasUnreadWhileScrolledUp(false);
    pendingJumpMessageIdRef.current = null;
  }, [threadId]);

  // Flag new incoming activity while the user is reading further up the transcript.
  const latestMessageSignature = useMemo(() => {
    const last = messages.at(-1);
    return `${messages.length}:${last?.id ?? ''}:${last?.content.length ?? 0}:${last?.activities?.length ?? 0}`;
  }, [messages]);
  const prevMessageSignatureRef = useRef<{ threadId: string; sig: string }>({
    threadId,
    sig: latestMessageSignature,
  });
  useEffect(() => {
    const prev = prevMessageSignatureRef.current;
    prevMessageSignatureRef.current = { threadId, sig: latestMessageSignature };
    if (prev.threadId !== threadId) return;
    if (prev.sig !== latestMessageSignature && !chatPinnedRef.current) {
      setHasUnreadWhileScrolledUp(true);
    }
  }, [chatPinnedRef, latestMessageSignature, threadId]);

  const scrollToMessageById = useCallback(
    (messageId: string, messageIndex: number) => {
      if (anchorTimerRef.current !== null) {
        window.clearTimeout(anchorTimerRef.current);
        anchorTimerRef.current = null;
      }
      cancelRestoreRef.current?.();
      jumpingToBottomRef.current = false;
      const { messages: all, windowStart: start } = windowRef.current;
      const expandedStartId = computeExpandedWindowStartId(all, start, messageIndex);
      if (expandedStartId) {
        pendingJumpMessageIdRef.current = messageId;
        setWindowStartId(expandedStartId);
        return;
      }
      const container = chatScrollRef.current;
      const target = container?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
      if (target) {
        chatPinnedRef.current = false;
        setIsScrolledUp(true);
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    },
    [chatPinnedRef, chatScrollRef, setWindowStartId]
  );

  // Finish scrolling after windowStartId expands to include an older matched message.
  useLayoutEffect(() => {
    const pendingId = pendingJumpMessageIdRef.current;
    if (!pendingId) return;
    const container = chatScrollRef.current;
    const target = container?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(pendingId)}"]`);
    if (!target) return;
    pendingJumpMessageIdRef.current = null;
    chatPinnedRef.current = false;
    setIsScrolledUp(true);
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [chatPinnedRef, chatScrollRef, windowStart, messages]);

  // Highlight matched messages in DOM without invalidating React.memo on messages.
  const activeFindMatch = transcriptSearch.matches[findActiveIndex] ?? null;
  useEffect(() => {
    const container = chatScrollRef.current;
    if (!container) return;
    if (!findOpen || !transcriptSearch.matches.length) return;
    const matchedIds = new Set(transcriptSearch.matches.map((match) => match.messageId));
    const marked: HTMLElement[] = [];
    for (const node of container.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const id = node.dataset.messageId;
      if (!id || !matchedIds.has(id)) continue;
      node.setAttribute('data-transcript-match', activeFindMatch?.messageId === id ? 'active' : 'hit');
      marked.push(node);
    }
    return () => marked.forEach((node) => node.removeAttribute('data-transcript-match'));
  }, [activeFindMatch?.messageId, chatScrollRef, findOpen, transcriptSearch.matches, windowStart]);

  useEffect(() => {
    setFindActiveIndex(0);
    if (findOpen && transcriptSearch.matches.length > 0) {
      const first = transcriptSearch.matches[0];
      scrollToMessageById(first.messageId, first.messageIndex);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- jump only when deferred query updates matches
  }, [deferredFindQuery, findOpen]);

  useEffect(() => {
    if (!findOpen || !activeFindMatch?.activityId) return;
    chatScrollRef.current?.querySelector('[data-found-activity]')?.scrollIntoView({ block: 'center' });
  }, [activeFindMatch?.activityId, activeFindMatch?.messageId, chatScrollRef, findOpen, windowStart]);

  const stepFindMatch = useCallback(
    (delta: 1 | -1) => {
      const list = transcriptSearch.matches;
      if (list.length === 0) return;
      const nextIndex = (findActiveIndex + delta + list.length) % list.length;
      setFindActiveIndex(nextIndex);
      const nextMatch = list[nextIndex];
      if (nextMatch) scrollToMessageById(nextMatch.messageId, nextMatch.messageIndex);
    },
    [findActiveIndex, scrollToMessageById, transcriptSearch.matches]
  );

  // ⌘F / Ctrl+F opens in-transcript find on the focused pane.
  useEffect(() => {
    if (!focused) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposingEvent(event)) return;
      if (isPrimaryMod(event) && !event.shiftKey && event.key.toLowerCase() === 'f') {
        if (hasOpenModalOrPopover()) return;
        event.preventDefault();
        event.stopPropagation();
        setFindOpen(true);
        setOutlineOpen(false);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [focused]);

  // Dismiss turn-jump outline on outside click or Escape.
  useEffect(() => {
    if (!outlineOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (!outlineRef.current?.contains(event.target as Node)) setOutlineOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOutlineOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [outlineOpen]);

  const jumpToBottom = useCallback(() => {
    if (anchorTimerRef.current !== null) {
      window.clearTimeout(anchorTimerRef.current);
      anchorTimerRef.current = null;
    }
    cancelRestoreRef.current?.();
    chatPinnedRef.current = true;
    setIsScrolledUp(false);
    setHasUnreadWhileScrolledUp(false);
    const element = chatScrollRef.current;
    const shrinkingWindow = windowRef.current.windowStartId !== null;
    if (element) {
      if (shrinkingWindow) {
        jumpingToBottomRef.current = false;
        scrollInstant(element, element.scrollHeight);
      } else {
        jumpingToBottomRef.current = true;
        element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' });
      }
    } else {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
    const saved = chatScrollPositionsRef.current.get(threadId);
    chatScrollPositionsRef.current.set(threadId, {
      top: element?.scrollHeight ?? saved?.top ?? 0,
      pinned: true,
      windowStartId: null,
      anchor: null,
    });
    setWindowStartId(null);
  }, [chatEndRef, chatPinnedRef, chatScrollPositionsRef, chatScrollRef, scrollInstant, setWindowStartId, threadId]);

  const handleChatScroll = useCallback(() => {
    const element = chatScrollRef.current;
    if (!element) return;

    // Programmatic scrollTo (restore, prepend anchor, instant auto-scroll)
    // dispatches an async scroll event; ignore it so clamped or unsettled
    // intermediate positions never overwrite the saved target.
    if (isProgrammaticScrollMatch(element.scrollTop, programmaticScrollTopRef.current)) {
      programmaticScrollTopRef.current = null;
      return;
    }
    programmaticScrollTopRef.current = null;

    const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (jumpingToBottomRef.current) {
      if (distanceFromBottom < 80) {
        jumpingToBottomRef.current = false;
      } else {
        chatScrollTopRef.current = element.scrollTop;
        return;
      }
    }

    // Any genuine non-programmatic scroll ends a mount-restore settle pass.
    cancelRestoreRef.current?.();

    const wasPinned = chatPinnedRef.current;
    chatPinnedRef.current = distanceFromBottom < 80;
    const nextScrolledUp = !chatPinnedRef.current && element.scrollHeight > element.clientHeight + 120;
    setIsScrolledUp((current) => (current === nextScrolledUp ? current : nextScrolledUp));
    if (chatPinnedRef.current) {
      setHasUnreadWhileScrolledUp(false);
    }
    chatScrollTopRef.current = element.scrollTop;

    const { messages: all, windowStart: start, windowStartId: startId } = windowRef.current;
    let nextStartId = startId;
    if (chatPinnedRef.current) {
      // Back at the latest message: let the window slide (and shrink) again.
      if (!wasPinned) nextStartId = null;
    } else if (startId === null && all[start]) {
      // Reading back: hold the window still while new messages arrive below.
      nextStartId = all[start].id;
    }
    // Page in earlier messages only when the user has scrolled up to read:
    // pinned at the bottom (short messages can leave the top in view), the
    // window follows new messages instead, and paging in there would fight
    // the reset below that shrinks it back.
    if (
      !chatPinnedRef.current &&
      start > 0 &&
      element.scrollTop < Math.max(TRANSCRIPT_LOAD_MARGIN, element.clientHeight)
    ) {
      nextStartId = earlierPageStart();
    }

    // Debounce anchor layout reads off hot 60-120 Hz onScroll events; retain
    // the previous anchor until the debounced capture succeeds so hiding the
    // pane mid-debounce does not leave an anchorless position.
    if (anchorTimerRef.current !== null) {
      window.clearTimeout(anchorTimerRef.current);
      anchorTimerRef.current = null;
    }
    const prevSaved = chatScrollPositionsRef.current.get(threadId);
    chatScrollPositionsRef.current.set(threadId, {
      top: element.scrollTop,
      pinned: chatPinnedRef.current,
      windowStartId: nextStartId,
      anchor: chatPinnedRef.current ? null : (prevSaved?.anchor ?? null),
    });
    if (!chatPinnedRef.current) {
      const captureThreadId = threadId;
      anchorTimerRef.current = window.setTimeout(() => {
        anchorTimerRef.current = null;
        const el = chatScrollRef.current;
        if (!el || el.clientHeight <= 0 || chatPinnedRef.current) return;
        const anchorStart = perfStart();
        const anchor = captureScrollAnchor(el);
        measureDesktop('scroll-anchor', anchorStart);
        const current = chatScrollPositionsRef.current.get(captureThreadId);
        if (!current || current.pinned) return;
        chatScrollPositionsRef.current.set(captureThreadId, {
          ...current,
          top: el.scrollTop,
          windowStartId: windowRef.current.windowStartId ?? current.windowStartId,
          anchor,
        });
      }, 150);
    }
    setWindowStartId(nextStartId);
  }, [
    chatPinnedRef,
    chatScrollPositionsRef,
    chatScrollRef,
    chatScrollTopRef,
    earlierPageStart,
    setWindowStartId,
    threadId,
  ]);

  // Each thread's last position (and topmost visible message anchor) is
  // remembered on scroll and re-applied whenever the rendered thread changes —
  // including on remount after switching threads or visiting the Code tab.
  // Threads never visited default to pinned at the latest message. A transcript
  // still loading (evicted, or remote copy in flight) restores once ready.
  const transcriptReady = Boolean(transcript) && !awaitingRemoteCopy;
  useLayoutEffect(() => {
    if (!transcriptReady) return undefined;
    const saved = chatScrollPositionsRef.current.get(threadId);
    const target: ChatScrollPosition = saved
      ? {
          top: saved.top,
          pinned: saved.pinned,
          windowStartId: saved.windowStartId ?? null,
          anchor: saved.anchor ?? null,
        }
      : {
          top: 0,
          pinned: true,
          windowStartId: null,
          anchor: null,
        };

    chatPinnedRef.current = target.pinned;
    chatScrollTopRef.current = target.top;
    prependAnchorRef.current = null;
    jumpingToBottomRef.current = false;
    setWindowState((current) =>
      current.threadId === threadId ? current : { threadId, startId: target.windowStartId ?? null }
    );

    let active = true;
    restoreActiveRef.current = true;
    let frame: number | null = null;
    let settleTimer: number | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const stopRestore = () => {
      if (!active) return;
      active = false;
      restoreActiveRef.current = false;
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
      resizeObserver?.disconnect();
      resizeObserver = null;
    };
    cancelRestoreRef.current = stopRestore;

    const applyPosition = () => {
      if (!active) return;
      const element = chatScrollRef.current;
      if (!element) return;
      const nextTop = resolveRestoredScrollTop(element, target);
      scrollInstant(element, nextTop);
      chatPinnedRef.current = target.pinned;
      chatScrollTopRef.current = element.scrollTop;
      const nextScrolledUp =
        !target.pinned && element.scrollHeight > element.clientHeight + 120;
      setIsScrolledUp(nextScrolledUp);
    };

    applyPosition();
    // Markdown, code blocks, Mermaid diagrams, lazy visuals, and images can
    // settle after mount and shift the transcript out from under the restored
    // offset; re-apply while layout settles, stopping immediately on user input.
    frame = requestAnimationFrame(() => {
      frame = null;
      applyPosition();
    });
    const contentEl = chatContentRef.current;
    if (contentEl && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        applyPosition();
      });
      resizeObserver.observe(contentEl);
    }
    settleTimer = window.setTimeout(stopRestore, 400);

    const scrollEl = chatScrollRef.current;
    const onUserScrollIntent = () => {
      programmaticScrollTopRef.current = null;
      jumpingToBottomRef.current = false;
      stopRestore();
    };
    if (scrollEl) {
      scrollEl.addEventListener('wheel', onUserScrollIntent, { passive: true });
      scrollEl.addEventListener('pointerdown', onUserScrollIntent, { passive: true });
      scrollEl.addEventListener('touchstart', onUserScrollIntent, { passive: true });
    }

    return () => {
      if (anchorTimerRef.current !== null) {
        window.clearTimeout(anchorTimerRef.current);
        anchorTimerRef.current = null;
      }
      const wasRestoring = restoreActiveRef.current;
      stopRestore();
      if (cancelRestoreRef.current === stopRestore) {
        cancelRestoreRef.current = null;
      }
      if (scrollEl) {
        scrollEl.removeEventListener('wheel', onUserScrollIntent);
        scrollEl.removeEventListener('pointerdown', onUserScrollIntent);
        scrollEl.removeEventListener('touchstart', onUserScrollIntent);
      }
      // Snapshot the settled position on unmount (e.g. if content height shifted
      // without a scroll event), without clobbering the saved target if we
      // unmounted mid-restore or while hidden.
      if (!wasRestoring && scrollEl && scrollEl.clientHeight > 0 && !jumpingToBottomRef.current) {
        const pinned = chatPinnedRef.current;
        const { messages: all, windowStart: start, windowStartId: startId } = windowRef.current;
        const existing = chatScrollPositionsRef.current.get(threadId);
        chatScrollPositionsRef.current.set(threadId, {
          top: scrollEl.scrollTop,
          pinned,
          windowStartId: pinned
            ? null
            : (startId ?? existing?.windowStartId ?? all[start]?.id ?? null),
          anchor: pinned ? null : captureScrollAnchor(scrollEl),
        });
      }
    };
  }, [chatPinnedRef, chatScrollPositionsRef, chatScrollRef, chatScrollTopRef, scrollInstant, threadId, transcriptReady]);

  // An earlier page was added above: move the scroll offset by however far
  // that pushed the content being read, so it stays put. (A pinned transcript
  // just stays at the bottom, including when a window shrinks back to latest.)
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    prependAnchorRef.current = null;
    const element = chatScrollRef.current;
    if (!element) return;
    if (anchor) {
      if (chatPinnedRef.current) {
        scrollInstant(element, element.scrollHeight);
      } else if (anchor.node.isConnected) {
        const delta = anchor.node.getBoundingClientRect().top - anchor.top;
        if (Math.abs(delta) >= 1) scrollInstant(element, element.scrollTop + delta);
      }
      chatScrollTopRef.current = element.scrollTop;
      const saved = chatScrollPositionsRef.current.get(threadId);
      if (saved) {
        chatScrollPositionsRef.current.set(threadId, {
          ...saved,
          top: element.scrollTop,
          anchor: chatPinnedRef.current ? null : captureScrollAnchor(element),
        });
      }
      return;
    }
    if (chatPinnedRef.current) {
      scrollInstant(element, element.scrollHeight);
      chatScrollTopRef.current = element.scrollTop;
    }
  }, [chatPinnedRef, chatScrollPositionsRef, chatScrollRef, chatScrollTopRef, scrollInstant, threadId, windowStart]);

  const autoScrollRafRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (autoScrollRafRef.current !== null) {
        cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
    },
    []
  );

  useEffect(() => {
    if (!chatPinnedRef.current) return;
    if (autoScrollRafRef.current === null) {
      autoScrollRafRef.current = requestAnimationFrame(() => {
        autoScrollRafRef.current = null;
        if (!chatPinnedRef.current) return;
        const scrollEl = chatScrollRef.current;
        if (scrollEl) {
          // Use explicit behavior:'instant' so CSS scroll-behavior:smooth on
          // .chat-scroll does not animate streaming chunks and falsely unpin.
          scrollInstant(scrollEl, scrollEl.scrollHeight);
          chatScrollTopRef.current = scrollEl.scrollTop;
        }
      });
    }
    // Pinned again by a send after reading back: let a window grown by
    // scrolling up slide (and shrink) with the conversation again.
    const { messages: all, windowStart: start, windowStartId: startId } = windowRef.current;
    if (startId !== null && all.length - start > TRANSCRIPT_WINDOW_INITIAL + TRANSCRIPT_WINDOW_STEP) {
      setWindowStartId(null);
    }
  }, [
    chatPinnedRef,
    chatScrollRef,
    chatScrollTopRef,
    isSending,
    messages,
    thread?.queuedMessages,
    remoteSteers,
    btwExchanges,
    scrollInstant,
    setWindowStartId,
  ]);

  const handleEditMessage = useCallback(
    (messageId: string) => onEditMessage?.(threadId, messageId),
    [onEditMessage, threadId]
  );
  const handleSendMcpAppMessage = useCallback(
    async (text: string): Promise<McpAppSendMessageResult> => {
      if (!onSendMcpAppMessage) return { ok: false, error: 'Sending messages is unavailable here.' };
      return await onSendMcpAppMessage(threadId, text);
    },
    [onSendMcpAppMessage, threadId]
  );
  // Only while nothing runs: editing drops every later message and the
  // provider sessions, which a live run still writes to. A thread that runs
  // on another machine keeps its sessions there.
  const canEditMessages =
    Boolean(onEditMessage) &&
    !isSending &&
    !pendingTurn &&
    thread?.status !== 'running' &&
    !thread?.remote &&
    !thread?.subagent;
  const handleDiscardClaudeBackgroundTasks = useCallback(
    (messageId: string, runId: string) =>
      onDiscardClaudeBackgroundTasks(threadId, messageId, runId),
    [onDiscardClaudeBackgroundTasks, threadId]
  );
  const handleContinueRetryableError = useCallback(
    (messageId: string, mode: 'continue' | 'retry') =>
      onContinueRetryableError?.(threadId, messageId, mode),
    [onContinueRetryableError, threadId]
  );
  const handleSelectAnotherModel = useCallback(
    () => onSelectAnotherModel?.(threadId),
    [onSelectAnotherModel, threadId]
  );
  const handleMoveTasksCard = useCallback(
    (position: { x: number; y: number }) => onMoveTasksCard(threadId, position),
    [onMoveTasksCard, threadId]
  );
  const handleToggleTasksCard = useCallback(
    () => onToggleTasksCard(threadId),
    [onToggleTasksCard, threadId]
  );
  const handleDismissTasksCard = useCallback(() => {
    if (floatingPlan) onDismissTasksCard(threadId, floatingPlan.messageId);
  }, [floatingPlan, onDismissTasksCard, threadId]);
  const renderBtwAside = useCallback(
    (exchange: BtwExchange) => (
      <div key={exchange.id} className={`btw-aside ${exchange.status}`}>
        <div className="btw-aside-bar">
          <span className="btw-aside-badge">
            <Sparkles size={11} />
            BTW
          </span>
          <span className="btw-aside-note">
            Side conversation · read-only
          </span>
          <button
            type="button"
            className="btw-aside-dismiss"
            onClick={() => onDismissBtwExchange(threadId, exchange.id)}
            title={
              exchange.status === 'running'
                ? 'Cancel and dismiss this aside'
                : 'Dismiss this aside'
            }
          >
            <X size={12} />
          </button>
        </div>
        {exchange.history?.map((turn, index) => (
          <div key={index} className="btw-previous">
            <div className="btw-aside-question">{turn.question}</div>
            {turn.answer && (
              <div className="btw-aside-answer">
                <StreamingMarkdownContent content={turn.answer} refLinks />
              </div>
            )}
            {turn.error && <div className="agent-error">{turn.error}</div>}
          </div>
        ))}
        <div className="btw-aside-question">{exchange.question}</div>
        {exchange.status === 'running' && !exchange.answer && (
          <div className="agent-status-line running">
            <span className="working-dots" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
            <span>Answering on the side…</span>
          </div>
        )}
        {exchange.answer && (
          <div className="btw-aside-answer">
            <StreamingMarkdownContent content={exchange.answer} refLinks />
          </div>
        )}
        {exchange.status === 'error' &&
          (exchange.authProviderId ? (
            <ProviderAuthPrompt
              providerId={exchange.authProviderId}
              onAuthenticate={onAuthenticateProvider}
              busy={authenticatingProviderId === exchange.authProviderId}
            />
          ) : (
            <div className="agent-error">{exchange.error ?? 'The aside failed.'}</div>
          ))}
        {exchange.fork && (
          <BtwControls
            threadId={threadId}
            exchangeId={exchange.id}
            onContinue={onContinueBtw}
            running={exchange.status === 'running'}
            canBranch={exchange.status === 'done'}
          />
        )}
      </div>
    ),
    [
      authenticatingProviderId,
      onAuthenticateProvider,
      onContinueBtw,
      onDismissBtwExchange,
      threadId,
    ]
  );

  const failureBanner = remoteFailure && (
    <div className="mx-3 my-2 flex shrink-0 items-center gap-3 rounded-lg border border-[var(--border-strong)] px-3 py-2 text-xs text-[var(--text-muted)]" role="status">
      <span className="min-w-0 flex-1 break-words">
        {messages.length ? 'Showing the last saved copy. ' : 'Could not load this thread. '}
        {remoteFailure.message}
      </span>
      <button type="button" className="shrink-0 font-medium underline underline-offset-2" onClick={remoteFailure.retry}>
        Retry
      </button>
    </div>
  );

  if (!thread) {
    if (failureBanner) return <div className="chat-scroll-wrap">{failureBanner}</div>;
    // The transcript loads when the pane opens (store.ts); usually a moment.
    return shell ? (
      <TranscriptLoading threadId={shell.id}>
        <div
          className="chat-scroll-wrap chat-transcript-loading"
          role="status"
          aria-busy="true"
          aria-label="Loading conversation"
        >
          <div className="chat-scroll">
            <div className="chat-container">
              <div className="chat-remote-loading" aria-hidden="true">
                <span className="chat-remote-loading-bubble" />
                <span className="chat-remote-loading-line" />
                <span className="chat-remote-loading-line" />
                <span className="chat-remote-loading-line short" />
              </div>
            </div>
          </div>
        </div>
      </TranscriptLoading>
    ) : null;
  }

  return (
    <div className="chat-scroll-wrap">
      {failureBanner}
      {findOpen && (
        <div
          className="transcript-find-bar"
          role="search"
          aria-label="Find in thread"
        >
          {activeFindMatch && (
            <div className="transcript-find-snippet" title={activeFindMatch.snippet}>
              {highlightMatches(activeFindMatch.snippet, [findQuery.trim().toLowerCase()])}
            </div>
          )}
          <Search size={13} className="shrink-0 text-[var(--text-muted)]" />
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            onChange={(event) => setFindQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposingEvent(event)) return;
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setFindOpen(false);
                return;
              }
              if (event.key === 'Enter') {
                event.preventDefault();
                stepFindMatch(event.shiftKey ? -1 : 1);
              }
            }}
            placeholder={`Find in thread… (${formatShortcut('F')})`}
            aria-label="Find in thread"
            className="min-w-0 flex-1 bg-transparent text-[12px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
          />
          {findQuery.trim() && (
            <span className="shrink-0 tabular-nums text-[11px] text-[var(--text-muted)]">
              {transcriptSearch.matches.length > 0
                ? `${findActiveIndex + 1}/${transcriptSearch.matches.length}`
                : '0/0'}
            </span>
          )}
          <button
            type="button"
            className="transcript-find-btn"
            disabled={transcriptSearch.matches.length === 0}
            onClick={() => stepFindMatch(-1)}
            title="Previous match (Shift+Enter)"
            aria-label="Previous match"
          >
            <ChevronUp size={14} />
          </button>
          <button
            type="button"
            className="transcript-find-btn"
            disabled={transcriptSearch.matches.length === 0}
            onClick={() => stepFindMatch(1)}
            title="Next match (Enter)"
            aria-label="Next match"
          >
            <ChevronDown size={14} />
          </button>
          <button
            type="button"
            className="transcript-find-btn"
            onClick={() => setFindOpen(false)}
            title="Close find (Esc)"
            aria-label="Close find"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {turnOutline.length >= 2 && (
        <div
          ref={outlineRef}
          className={`transcript-outline-anchor${findOpen ? ' below-find' : ''}`}
        >
          <button
            type="button"
            className={`transcript-outline-trigger${outlineOpen ? ' open' : ''}`}
            onClick={() => setOutlineOpen((value) => !value)}
            aria-haspopup="menu"
            aria-expanded={outlineOpen}
            title={`Jump to turn (${turnOutline.length} prompts)`}
            aria-label="Turn outline"
          >
            <List size={13} />
            <span className="tabular-nums">{turnOutline.length}</span>
          </button>
          {outlineOpen && (
            <div className="transcript-outline-popover" role="menu" aria-label="Turns in this thread">
              <div className="transcript-outline-header">
                Turns ({turnOutline.length})
              </div>
              <div className="transcript-outline-list">
                {turnOutline.map((entry) => (
                  <button
                    key={entry.messageId}
                    type="button"
                    role="menuitem"
                    className="transcript-outline-item"
                    onClick={() => {
                      setOutlineOpen(false);
                      scrollToMessageById(entry.messageId, entry.messageIndex);
                    }}
                    title={entry.preview}
                  >
                    <span className="transcript-outline-num">{entry.turnNumber}</span>
                    <span className="min-w-0 flex-1 truncate">{entry.preview}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      <div
        className="chat-scroll"
        ref={chatScrollRef}
        onScroll={handleChatScroll}
        data-lightbox-scope=""
      >
        <OpenFileInCodeContext.Provider value={openFileInCodeForThread}>
        <MarkdownRemoteContext.Provider value={remoteLinkedFileTarget}>
        <MarkdownBaseDirContext.Provider value={mediaBaseDirs}>
          <div ref={chatContentRef} className="chat-container">
            {awaitingRemoteCopy && !remoteFailure && (
              <div
                className={`chat-remote-loading${remoteMachineUnreachable ? ' unreachable' : ''}`}
                role="status"
                aria-busy={!remoteMachineUnreachable}
                aria-label={
                  remoteMachineUnreachable
                    ? undefined
                    : `Loading this thread from ${shell?.remote?.machineName ?? 'the other machine'}`
                }
              >
                <span className="chat-remote-loading-bubble" />
                <span className="chat-remote-loading-line" />
                <span className="chat-remote-loading-line" />
                <span className="chat-remote-loading-line short" />
                {/* Nothing to load until that changes: say what it waits for. */}
                {remoteMachineUnreachable && (
                  <p className="chat-remote-loading-note">
                    {remoteUnreachableNote(remoteMachineUnreachable, shell?.remote?.machineName ?? 'the other machine')}
                  </p>
                )}
              </div>
            )}
            {messages.length === 0 && !awaitingRemoteCopy && (
              <AgentsWelcome
                projectName={projectName}
                selectedProjectId={thread.projectId}
                canChangeProject={canChangeProject}
                onOpenProjectPicker={onOpenProjectPicker}
                agentModels={agentModels}
                welcomeBanner={welcomeBanner}
              />
            )}

            {windowStart > 0 ? (
              <button type="button" className="chat-window-earlier" onClick={showEarlierMessages}>
                Show {Math.min(windowStart, TRANSCRIPT_WINDOW_STEP)} earlier{' '}
                {Math.min(windowStart, TRANSCRIPT_WINDOW_STEP) === 1 ? 'message' : 'messages'}
              </button>
            ) : (
              leadingBtwAsides.map(renderBtwAside)
            )}
            <div ref={windowTopRef} className="chat-window-top" aria-hidden="true" />

            {transcriptItems.map((item) => {
              // Props an item doesn't use stay undefined, so a change to them
              // (sending flips taskBusy, a login flips the provider) only
              // re-renders the items that show it.
              if (item.kind === 'run') {
                const { parts } = item;
                const firstRun = parts.find((part) => part.kind === 'agent-run');
                const live =
                  thread.status === 'running' && !!latestAgentRun && parts.includes(latestAgentRun);
                return (
                  <AgentRunGroup
                    key={item.key}
                    parts={parts}
                    findMessageId={activeFindMatch && parts.some((part) => part.id === activeFindMatch.messageId) ? activeFindMatch.messageId : undefined}
                    findActivityId={activeFindMatch?.activityId}
                    steersRead={item.steersRead}
                    reportsReads={item.reportsReads}
                    btwAsides={parts.map((part) => btwAsidesByAnchor.get(part.id))}
                    workSince={firstRun ? workSinceIso(messages, firstRun, item.firstPartIndex + parts.indexOf(firstRun)) : undefined}
                    liveRunId={live ? latestAgentRun.id : undefined}
                    renderBtwAside={renderBtwAside}
                    onAuthenticateProvider={onAuthenticateProvider}
                    authenticatingProviderId={
                      parts.some((part) => part.authProviderId) ? authenticatingProviderId : undefined
                    }
                    onContinueRetryableError={
                      onContinueRetryableError && parts.some((part) => part.retryable)
                        ? handleContinueRetryableError
                        : undefined
                    }
                    retryBusy={
                      parts.some((part) => part.retryable)
                        ? isSending || Boolean(pendingTurn) || thread.status === 'running'
                        : undefined
                    }
                    onSelectAnotherModel={
                      onSelectAnotherModel && parts.some((part) => part.suggestModelSwitch)
                        ? handleSelectAnotherModel
                        : undefined
                    }
                    onSendMcpAppMessage={
                      onSendMcpAppMessage &&
                      parts.some((part) => part.activities?.some((activity) => Boolean(activity.mcpApp)))
                        ? handleSendMcpAppMessage
                        : undefined
                    }
                  />
                );
              }
              const { message } = item;
              return (
                <React.Fragment key={message.id}>
                  <ChatMessage
                    message={message}
                    onEdit={canEditMessages ? handleEditMessage : undefined}
                    onDiscardClaudeBackgroundTasks={handleDiscardClaudeBackgroundTasks}
                  />
                  {btwAsidesByAnchor.get(message.id)?.map(renderBtwAside)}
                </React.Fragment>
              );
            })}

            {onSelectAnotherModel && !isSending && !shell?.remote && !shell?.subagent &&
              !thread.queuedMessages?.length && messages.at(-1)?.role === 'agent' && (
                <button type="button" className="queued-message-action" onClick={handleSelectAnotherModel}>
                  Continue with another model
                </button>
              )}

            {isSending &&
              !awaitingRemoteCopy &&
              messages.at(-1)?.role !== 'agent' &&
              messages.at(-1)?.kind !== 'claude-background-intervention' && (
              <div className="message agent opacity-70">Starting agent...</div>
            )}

            {remoteSteerView.visible.map((steer) => (
              <React.Fragment key={steer.id}>
                <ChatMessage message={pendingRemoteSteerMessage(steer)} />
                <SteeredMessageReceipt
                  state={steer.state === 'sending' ? 'sending' : 'sent'}
                  machineName={shell?.remote?.machineName}
                />
              </React.Fragment>
            ))}

            {(thread.queuedMessages ?? []).map((queued, index, queue) => (
              <div key={queued.id} className={queued.questionAnswers?.length ? 'question-reply' : 'message user queued'}>
                {queued.questionAnswers?.length ? (
                  <AnsweredQuestions pairs={queued.questionAnswers} pending />
                ) : queued.text && (
                  <div className="whitespace-pre-wrap break-words">{queued.text}</div>
                )}
                {(queued.attachments?.length ?? 0) > 0 && (
                  <div className="message-attachments">
                    {queued.attachments!.map((attachment) => (
                      <div
                        key={attachment.id}
                        className="message-attachment"
                        title={attachment.path}
                      >
                        <AttachmentThumb attachment={attachment} />
                        <span>{attachment.name}</span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="queued-message-bar">
                  <FollowUpControls threadId={threadId} queued={queued} index={index}
                    queue={queue} paused={!!thread.queuePaused} />
                  {steerSupported && !queued.deliveryUnconfirmed && (
                    <button
                      type="button"
                      className="queued-message-action steer"
                      onClick={() => onSteerQueuedMessage(threadId, queued.id)}
                      disabled={!steerReady}
                      title={
                        steerReady
                          ? 'Send into the running turn now — the agent picks it up without losing its work'
                          : 'Steer is unavailable — sends when the current turn ends'
                      }
                    >
                      <Zap size={12} />
                      Steer now
                    </button>
                  )}
                  {onEditQueuedMessage && (
                    <button
                      type="button"
                      className="queued-message-action edit"
                      onClick={() => onEditQueuedMessage(threadId, queued.id)}
                      title="Edit queued message in composer"
                    >
                      <Pencil size={11} />
                      Edit
                    </button>
                  )}
                  <button
                    type="button"
                    className="queued-message-action remove"
                    onClick={() => removeQueuedThreadMessage(threadId, queued.id)}
                    title="Remove queued message"
                  >
                    <X size={12} />
                  </button>
                </div>
              </div>
            ))}

            {trailingBtwAsides.map(renderBtwAside)}
            <div ref={chatEndRef} />
          </div>
        </MarkdownBaseDirContext.Provider>
        </MarkdownRemoteContext.Provider>
        </OpenFileInCodeContext.Provider>
      </div>

      {isScrolledUp && (
        <button
          type="button"
          onClick={jumpToBottom}
          aria-label="Jump to bottom"
          className="absolute bottom-3 left-1/2 z-20 flex h-7 -translate-x-1/2 items-center gap-1.5 rounded-full bg-neutral-800/95 px-3 text-[12px] text-neutral-200 shadow-lg ring-1 ring-white/10 transition-colors duration-75 hover:bg-neutral-700"
        >
          <ArrowDown size={12} />
          <span>{hasUnreadWhileScrolledUp ? 'New messages' : 'Jump to bottom'}</span>
          {hasUnreadWhileScrolledUp && (
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" aria-hidden="true" />
          )}
        </button>
      )}

      {floatingPlan && tasksCardDismissedFor !== floatingPlan.messageId && (
        <FloatingTasksCard
          activity={floatingPlan.activity}
          runStatus={floatingPlan.runStatus}
          runRunning={
            floatingPlan.runStatus === 'running' || thread.status === 'running'
          }
          position={tasksCardPosition}
          onMove={handleMoveTasksCard}
          collapsed={tasksCardCollapsed}
          onToggleCollapsed={handleToggleTasksCard}
          onDismiss={handleDismissTasksCard}
        />
      )}

    </div>
  );
});
