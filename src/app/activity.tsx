import React, { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Bell, BookOpen, Bot, Brain, Check, ChevronDown, ChevronRight, CircleDashed, CircleX, Code2, Copy, FilePen, Globe, ListChecks, Search, Terminal, Wrench, X } from 'lucide-react';
import { type AgentActivity, type AgentPlanEntry, type AgentVisual, type BtwExchange, type McpAppDescriptor, type Message, type ThreadGoal, type TurnTokenStats } from '../store';
import { isSubagentReportActivity } from '../subagent-reports.js';
import {
  extractCommandFromJsonInput,
  looksLikeJsonPayload,
  meaningfulCommandLine,
  parseLegacyAntigravityMcpInput,
  summarizeAntigravityMetaTool,
  type UnwrappedAntigravityMcpCall,
} from '../shared/antigravity-tools.js';
import type { McpAppSendMessageResult } from './McpAppVisual';
import { LazyMcpAppVisual } from './LazyMcpAppVisual';
import { PaneErrorBoundary } from './PaneErrorBoundary';

/** Provided by ChatTranscript so clickable file paths in tool/diff blocks open in Code. */
export const OpenFileInCodeContext = React.createContext<((filePath: string) => void) | null>(null);

export const formatRunDuration = (startedAt?: string, completedAt?: string) => {
  if (!startedAt) return '';
  const started = new Date(startedAt).getTime();
  const ended = completedAt ? new Date(completedAt).getTime() : Date.now();
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return '';

  const seconds = Math.max(0, Math.round((ended - started) / 1000));
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder > 0 ? `${minutes}m ${remainder}s` : `${minutes}m`;
};

export const AgentActivityIcon: React.FC<{ activity: AgentActivity }> = ({ activity }) => {
  if (activity.type === 'plan') return <ListChecks size={15} />;
  if (activity.kind === 'edit') return <FilePen size={15} />;
  if (activity.kind === 'read') return <BookOpen size={15} />;
  if (activity.kind === 'search') return <Search size={15} />;
  if (activity.kind === 'fetch') return <Globe size={15} />;
  if (activity.kind === 'task') return <Bot size={15} />;
  if (activity.type === 'thought') return <Brain size={15} />;
  if (isCommandActivity(activity)) return <Terminal size={15} />;
  if (activity.type === 'error') return <X size={15} />;
  if (activity.type === 'result') return <Check size={15} />;
  return <Wrench size={15} />;
};

// A detail long enough that the one-line preview loses information — these
// rows expand on click to show the full text.
export const isExpandableDetail = (detail?: string) =>
  !!detail && (detail.length > 160 || detail.includes('\n'));

export const hostnameForUrl = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};

export const formatTokenCount = (value?: number) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${Math.round(value / 1000)}k`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
};

// Compact per-turn usage: "31.4k tokens · 82% cached · 1.2k reasoning".
export const formatTurnStats = (stats: TurnTokenStats) => {
  const parts: string[] = [];
  const total = formatTokenCount(stats.totalTokens ?? stats.inputTokens);
  if (total) parts.push(`${total} tokens`);
  if (
    typeof stats.cachedReadTokens === 'number' &&
    typeof stats.inputTokens === 'number' &&
    stats.inputTokens > 0
  ) {
    parts.push(`${Math.round((stats.cachedReadTokens / stats.inputTokens) * 100)}% cached`);
  }
  const reasoning = formatTokenCount(stats.reasoningTokens);
  if (reasoning && stats.reasoningTokens! > 0) parts.push(`${reasoning} reasoning`);
  if (
    typeof stats.contextTokens === 'number' &&
    typeof stats.contextWindow === 'number' &&
    stats.contextWindow > 0
  ) {
    parts.push(`${Math.round((stats.contextTokens / stats.contextWindow) * 100)}% context`);
  }
  return parts.join(' · ');
};

// Codex goal (/goal) presentation helpers.
export const goalStatusLabels: Record<ThreadGoal['status'], string> = {
  active: 'Pursuing',
  paused: 'Paused',
  blocked: 'Blocked',
  usageLimited: 'Usage-limited',
  budgetLimited: 'Budget hit',
  complete: 'Achieved',
};

export const goalUsageSummary = (goal: ThreadGoal) => {
  const used = formatTokenCount(goal.tokensUsed ?? 0) ?? '0';
  const budget =
    typeof goal.tokenBudget === 'number' ? formatTokenCount(goal.tokenBudget) : null;
  if (budget) return `${used}/${budget} tokens`;
  if ((goal.tokensUsed ?? 0) > 0) return `${used} tokens`;
  return '';
};

export const goalSummaryLine = (goal: ThreadGoal) => {
  const usage = goalUsageSummary(goal);
  return `${goalStatusLabels[goal.status] ?? goal.status}: ${goal.objective}${usage ? ` · ${usage}` : ''}`;
};

export type PlanProgressSummary = {
  total: number;
  completed: number;
  skipped: number;
  failed: number;
  inProgress: number;
  pending: number;
  settled: number;
  allSettled: boolean;
  allDone: boolean;
  progressPercent: number;
};

export const summarizePlanEntries = (entries: AgentPlanEntry[]): PlanProgressSummary => {
  let completed = 0;
  let skipped = 0;
  let failed = 0;
  let inProgress = 0;
  let pending = 0;
  for (const entry of entries) {
    if (entry.status === 'completed') completed += 1;
    else if (entry.status === 'skipped') skipped += 1;
    else if (entry.status === 'failed') failed += 1;
    else if (entry.status === 'in_progress') inProgress += 1;
    else pending += 1;
  }
  const total = entries.length;
  const settled = completed + skipped + failed;
  const allSettled = total > 0 && settled === total;
  const allDone = allSettled && failed === 0;
  const progressPercent = total > 0 ? (settled / total) * 100 : 0;
  return {
    total,
    completed,
    skipped,
    failed,
    inProgress,
    pending,
    settled,
    allSettled,
    allDone,
    progressPercent,
  };
};

// Live task checklist streamed by the agent (ACP / Codex / Claude plan updates).
// Once the run ends the in-progress task keeps its place in the list but stops
// spinning — it marks where the agent got to, not work still happening.
// Terminal skipped and failed entries keep their own states regardless of run status.
export const AgentPlanChecklist: React.FC<{ activity: AgentActivity; running: boolean }> = ({
  activity,
  running,
}) => (
  <div className="agent-plan-list">
    {(activity.plan ?? []).map((entry, index) => {
      const halted = entry.status === 'in_progress' && !running;
      const markerTitle =
        entry.status === 'completed'
          ? 'Completed'
          : entry.status === 'skipped'
            ? 'Skipped'
            : entry.status === 'failed'
              ? 'Failed'
              : halted
                ? 'Stopped here'
                : entry.status === 'in_progress'
                  ? 'In progress'
                  : 'Pending';
      return (
        <div key={index} className={`agent-plan-entry ${entry.status}${halted ? ' halted' : ''}`}>
          <span className="agent-plan-marker" title={markerTitle}>
            {entry.status === 'completed' ? (
              <Check size={12} />
            ) : entry.status === 'skipped' ? (
              <CircleDashed size={12} className="agent-plan-skipped" aria-hidden="true" />
            ) : entry.status === 'failed' ? (
              <CircleX size={12} className="agent-plan-failed" aria-hidden="true" />
            ) : halted ? (
              <span className="agent-plan-halted" aria-hidden="true" />
            ) : entry.status === 'in_progress' ? (
              <span className="agent-plan-spinner" aria-hidden="true" />
            ) : (
              <span className="agent-plan-dot" aria-hidden="true" />
            )}
          </span>
          <span className="agent-plan-content">{entry.content}</span>
          {halted && <span className="agent-plan-halted-tag">stopped here</span>}
        </div>
      );
    })}
  </div>
);

// How the Tasks card describes a plan whose run is no longer live.
const endedRunLabel = (status?: Message['status']) => {
  if (status === 'error') return 'Failed';
  if (status === 'stopped') return 'Stopped';
  return 'Ended';
};

// Drag + clamp behavior for the floating Tasks card pinned over the chat
// area. Keeps the card inside its positioned host while it is dragged and
// when the host resizes.
export const useFloatingCardDrag = (
  position: { x: number; y: number } | null,
  onMove: (position: { x: number; y: number }) => void
) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [hostMaxHeight, setHostMaxHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    const card = cardRef.current;
    const host = card?.offsetParent as HTMLElement | null;
    if (!card || !host) return undefined;

    const clampToHost = () => {
      const margin = 8;
      const nextMaxHeight = Math.max(host.clientHeight - margin * 2, 0);
      setHostMaxHeight((current) => (current === nextMaxHeight ? current : nextMaxHeight));
      if (!position) return;
      const maxX = Math.max(host.clientWidth - card.offsetWidth - margin, margin);
      const maxY = Math.max(host.clientHeight - card.offsetHeight - margin, margin);
      const next = {
        x: Math.min(Math.max(position.x, margin), maxX),
        y: Math.min(Math.max(position.y, margin), maxY),
      };
      if (next.x !== position.x || next.y !== position.y) onMove(next);
    };

    clampToHost();
    const observer = new ResizeObserver(clampToHost);
    observer.observe(host);
    observer.observe(card);
    return () => observer.disconnect();
  }, [onMove, position]);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // Header buttons (collapse/close) should click, not start a drag.
    if ((event.target as HTMLElement).closest('button')) return;
    const card = cardRef.current;
    const host = card?.offsetParent as HTMLElement | null;
    if (!card || !host) return;
    event.preventDefault();
    const cardRect = card.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    const grabX = event.clientX - cardRect.left;
    const grabY = event.clientY - cardRect.top;
    const margin = 8;
    setDragging(true);
    const handleMove = (move: PointerEvent) => {
      const maxX = hostRect.width - cardRect.width - margin;
      const maxY = hostRect.height - cardRect.height - margin;
      onMove({
        x: Math.min(Math.max(move.clientX - hostRect.left - grabX, margin), Math.max(maxX, margin)),
        y: Math.min(Math.max(move.clientY - hostRect.top - grabY, margin), Math.max(maxY, margin)),
      });
    };
    const handleUp = () => {
      setDragging(false);
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
  };

  return { cardRef, dragging, hostMaxHeight, handlePointerDown };
};

// Floating, movable "Tasks" card pinned over the chat area. Only rendered
// when the current agent turn streamed a plan (grok ACP task list) — simple
// turns that never emit tasks never show it. Mirrors the same plan activity
// that lives inside the run's step list, so it needs no extra plumbing.
export const FloatingTasksCard: React.FC<{
  activity: AgentActivity;
  runStatus?: Message['status'];
  runRunning: boolean;
  position: { x: number; y: number } | null;
  onMove: (position: { x: number; y: number }) => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onDismiss: () => void;
}> = ({
  activity,
  runStatus,
  runRunning,
  position,
  onMove,
  collapsed,
  onToggleCollapsed,
  onDismiss,
}) => {
  const { cardRef, dragging, hostMaxHeight, handlePointerDown } = useFloatingCardDrag(
    position,
    onMove
  );

  const entries = activity.plan ?? [];
  const summary = summarizePlanEntries(entries);
  const activeEntry = entries.find((entry) => entry.status === 'in_progress');
  const failedEntry = entries.find((entry) => entry.status === 'failed');
  // A finished-but-incomplete plan is the interesting case: say the run ended
  // and keep pointing at the task it never got past. When all steps resolved
  // as completed/skipped with no failures, treat the checklist as done rather
  // than ended mid-run.
  const endedLabel =
    !runRunning && !summary.allDone
      ? summary.failed > 0 && runStatus !== 'stopped'
        ? 'Failed'
        : endedRunLabel(runStatus)
      : null;
  // When the run failed on a plan step, point the collapsed caption at the
  // explicitly failed step instead of an unrelated in-progress entry.
  const collapsedEntry =
    !runRunning && failedEntry && endedLabel === 'Failed'
      ? failedEntry
      : activeEntry ?? (!runRunning || summary.allSettled ? failedEntry : undefined);
  const cardFailed =
    runStatus === 'error' || (summary.failed > 0 && (!runRunning || summary.allSettled));

  return (
    <div
      ref={cardRef}
      className={`tasks-float-card${collapsed ? ' collapsed' : ''}${dragging ? ' dragging' : ''}${
        endedLabel ? ' ended' : ''
      }${cardFailed ? ' failed' : ''}`}
      style={{
        ...(position ? { left: position.x, top: position.y, right: 'auto' } : {}),
        ...(hostMaxHeight !== null ? { maxHeight: hostMaxHeight } : {}),
      }}
    >
      <div
        className="tasks-float-header"
        onPointerDown={handlePointerDown}
        onDoubleClick={onToggleCollapsed}
        title="Drag to move · double-click to collapse"
      >
        <span className="tasks-float-title">
          <ListChecks size={13} />
          <span>Tasks</span>
          <span className="tasks-float-progress">
            {summary.completed}/{summary.total}
          </span>
          {summary.failed > 0 && (
            <span className="tasks-float-count failed">{summary.failed} failed</span>
          )}
          {summary.skipped > 0 && (
            <span className="tasks-float-count skipped">{summary.skipped} skipped</span>
          )}
          {summary.allDone ? (
            <span className="tasks-float-state done">
              <Check size={12} />
            </span>
          ) : summary.allSettled && summary.failed > 0 ? (
            <span className="tasks-float-state ended failed">Failed</span>
          ) : runRunning ? (
            <span className="agent-plan-spinner" aria-hidden="true" />
          ) : (
            <span className="tasks-float-state ended">{endedLabel}</span>
          )}
        </span>
        <span className="tasks-float-actions">
          <button
            type="button"
            onClick={onToggleCollapsed}
            title={collapsed ? 'Expand tasks' : 'Collapse tasks'}
            aria-label={collapsed ? 'Expand tasks' : 'Collapse tasks'}
            aria-expanded={!collapsed}
          >
            <ChevronDown size={13} />
          </button>
          <button type="button" onClick={onDismiss} title="Hide tasks card" aria-label="Hide tasks card">
            <X size={13} />
          </button>
        </span>
      </div>
      <div className="tasks-float-meter" aria-hidden="true">
        <span
          className="tasks-float-meter-fill"
          style={{ width: `${summary.progressPercent}%` }}
        />
      </div>
      {collapsed ? (
        collapsedEntry && (
          <div
            className={`tasks-float-current${endedLabel ? ' ended' : ''}${
              collapsedEntry.status === 'failed' ? ' failed' : ''
            }`}
          >
            {collapsedEntry.status === 'failed' ? (
              <span className="tasks-float-current-label failed">Failed</span>
            ) : (
              endedLabel && <span className="tasks-float-current-label">{endedLabel} at</span>
            )}
            <span className="tasks-float-current-text">{collapsedEntry.content}</span>
          </div>
        )
      ) : (
        <div className="tasks-float-body">
          <AgentPlanChecklist activity={activity} running={runRunning} />
        </div>
      )}
    </div>
  );
};

export const collapsedDetailPreview = (activity: AgentActivity) => {
  const detail = activity.detail ?? '';
  // The preview shows at most a few hundred characters, but reasoning details
  // grow to hundreds of KB over a long turn and this runs on every streamed
  // update — flatten only the slice that can actually be shown.
  const truncated = detail.length > 1200;
  const window = activity.type === 'thought' ? detail.slice(-1200) : detail.slice(0, 1200);
  const flattened = window.replace(/\s+/g, ' ').trim();
  // Thought streams show the tail so the row tracks what the agent is
  // thinking now, not the opening words. The row is a one-line ellipsized
  // span, so the leading cap is invisible for other types.
  if (activity.type === 'thought' && (flattened.length > 300 || truncated)) {
    return `…${flattened.slice(-300)}`;
  }
  return flattened;
};

// Multi-line tail preview for an actively streaming thought row: keeps the
// latest few lines (capped around 300 chars) so the user can read what the
// agent is thinking right now without a clipped single-line ticker.
export const liveThoughtPreview = (detail?: string) => {
  const raw = (detail ?? '').trim();
  if (!raw) return '';
  const window = raw.slice(-1600);
  const lines = window
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const maxLines = 3;
  const maxChars = 300;
  const slicedLines = lines.slice(-maxLines);
  let truncated = raw.length > 1600 || lines.length > maxLines;
  let text = slicedLines.join('\n');
  if (text.length > maxChars) {
    const tail = text.slice(-maxChars);
    const breakAt = tail.search(/\s/);
    text = (breakAt > 0 && breakAt < 40 ? tail.slice(breakAt + 1) : tail).trimStart();
    truncated = true;
  }
  return truncated ? `…${text}` : text;
};

// What a step did, for its icon and the group summary ("Ran 3 commands and
// read 2 files"), as in T3 Code's work log.
export type ActivityAction = 'command' | 'edit' | 'read' | 'search' | 'web' | 'agent' | 'thought' | 'update' | 'other';

const LEGACY_META_TITLE_TO_TOOL: Record<string, string> = {
  Task: 'manage_task',
  Subagents: 'manage_subagents',
  Schedule: 'schedule',
  Steps: 'update_steps',
  Swarm: 'swarm',
  Message: 'send_message',
};

const toolNameOf = (activity: AgentActivity) =>
  activity.title.startsWith('Tool - ') ? activity.title.slice('Tool - '.length).trim() : '';

const hasRawCommandMarker = (activity: AgentActivity) =>
  activity.type === 'command' || activity.kind === 'execute' || activity.title.startsWith('Command - ');

// Retroactively recognize already-persisted Antigravity `call_mcp_tool` steps
// that were stored as `{ type: 'command', kind: 'execute', title: 'MCP tool' }`
// with pretty-printed `{ ServerName, ToolName, Arguments }` JSON in `input`.
const legacyMcpCallFor = (activity: AgentActivity): UnwrappedAntigravityMcpCall | null => {
  const isBareMcpTitle = activity.title === 'MCP tool';
  const isMcpTitle = isBareMcpTitle || activity.title.startsWith('MCP tool - ');
  const isRawCmd = hasRawCommandMarker(activity);

  if (isMcpTitle) {
    const parsed = parseLegacyAntigravityMcpInput(activity.input, { allowPartial: true });
    if (parsed) return parsed;
    if (isRawCmd || (isBareMcpTitle && !activity.detail?.trim())) {
      return { serverName: '', toolName: '', arguments: null, label: 'MCP tool', summary: '' };
    }
    return null;
  }

  if (isRawCmd && !activity.detail?.trim() && activity.input?.trimStart().startsWith('{')) {
    return parseLegacyAntigravityMcpInput(activity.input, { allowPartial: false });
  }

  return null;
};

const isCommandActivity = (activity: AgentActivity) =>
  !legacyMcpCallFor(activity) && hasRawCommandMarker(activity);

export const activityAction = (activity: AgentActivity): ActivityAction => {
  if (activity.type === 'thought') return 'thought';
  if (isCommandActivity(activity)) return 'command';
  if (activity.title.startsWith('Background task') || isSubagentReportActivity(activity)) return 'update';
  const name = toolNameOf(activity);
  if (activity.kind === 'edit' || /^(Edit|MultiEdit|Write|NotebookEdit|apply_patch)$/.test(name) || activity.title.startsWith('File changes')) {
    return 'edit';
  }
  if (activity.kind === 'read' || /^(Read|LS)$/.test(name)) return 'read';
  if (activity.kind === 'search' || /^(Grep|Glob)$/.test(name)) return 'search';
  if (activity.kind === 'fetch' || /^(WebFetch|WebSearch)$/.test(name) || activity.title === 'Web search') return 'web';
  if (activity.kind === 'task' || /^(Task|Agent)$/.test(name) || activity.title.startsWith('Subagents')) return 'agent';
  return 'other';
};

const firstLine = (text: string) => text.trim().split('\n', 1)[0] ?? '';

// Long absolute paths keep their tail: the file name is what identifies them.
const shortPath = (path: string) => {
  const parts = path.split('/').filter(Boolean);
  return path.length > 48 && parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : path;
};

const humanToolName = (name: string) => {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!mcp) return name;
  const tool = mcp[2].replace(/_/g, ' ');
  return `${tool.charAt(0).toUpperCase()}${tool.slice(1)} · ${mcp[1].replace(/^claude_ai_/, '').replace(/_/g, ' ')}`;
};

const commandLabelFor = (activity: AgentActivity): { text: string; code?: boolean } => {
  const rawDetail = activity.detail ?? '';
  const fromDetail = meaningfulCommandLine(rawDetail);
  if (fromDetail) return { text: fromDetail, code: true };

  const rawInput = activity.input?.trim() ?? '';
  const jsonInput = rawInput.startsWith('{') ? extractCommandFromJsonInput(rawInput) : null;
  if (jsonInput?.command) {
    const fromJsonCmd = meaningfulCommandLine(jsonInput.command);
    if (fromJsonCmd) return { text: fromJsonCmd, code: true };
  }
  if (jsonInput?.summary) {
    return { text: jsonInput.summary };
  }

  if (rawInput && !looksLikeJsonPayload(rawInput)) {
    const fromInput = meaningfulCommandLine(rawInput);
    if (fromInput) return { text: fromInput, code: true };
  }

  const strippedTitle = activity.title.replace(/^Command - /, '').trim();
  const fromTitle = meaningfulCommandLine(strippedTitle);
  if (fromTitle) return { text: fromTitle, code: true };

  return { text: firstLine(rawDetail) || strippedTitle || 'Command', code: true };
};

/** One line saying what a step did. `code` marks a shell command, set in mono. */
export const activityLabel = (activity: AgentActivity): { text: string; code?: boolean } => {
  const detail = firstLine(activity.detail ?? '');
  if (activity.type === 'thought') return { text: collapsedDetailPreview(activity) || 'Thought' };
  const legacyMcp = legacyMcpCallFor(activity);
  if (legacyMcp) {
    return { text: legacyMcp.summary ? `${legacyMcp.label} · ${legacyMcp.summary}` : legacyMcp.label };
  }
  if (isCommandActivity(activity)) {
    return commandLabelFor(activity);
  }
  const name = toolNameOf(activity);
  if (!name) {
    if (activity.kind === 'read' && detail) {
      const verb = /^List\b/i.test(activity.title) ? 'Listed' : 'Read';
      return { text: `${verb} ${shortPath(detail)}` };
    }
    if (activity.kind === 'edit' && detail) {
      const verb = /^Write\b/i.test(activity.title) ? 'Wrote' : 'Edited';
      return { text: `${verb} ${shortPath(detail)}` };
    }
    if (detail && detail !== activity.title && !looksLikeJsonPayload(detail)) {
      const sep = activity.title.indexOf(' - ');
      const titleTail = sep >= 0 ? activity.title.slice(sep + 3) : '';
      if (titleTail && detail.startsWith(titleTail)) {
        return { text: `${activity.title.slice(0, sep)} · ${detail}` };
      }
      return { text: `${activity.title} · ${detail}` };
    }
    if (!detail && activity.input?.trimStart().startsWith('{')) {
      const metaTool = LEGACY_META_TITLE_TO_TOOL[activity.title];
      if (metaTool) {
        const metaSummary = summarizeAntigravityMetaTool(metaTool, activity.input);
        if (metaSummary) return { text: `${activity.title} · ${metaSummary}` };
      }
    }
    return { text: activity.title };
  }
  switch (name) {
    case 'Read':
      return { text: detail ? `Read ${shortPath(detail)}` : 'Read a file' };
    case 'Write':
      return { text: detail ? `Wrote ${shortPath(detail)}` : 'Wrote a file' };
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { text: detail ? `Edited ${shortPath(detail)}` : 'Edited a file' };
    case 'LS':
      return { text: detail ? `Listed ${shortPath(detail)}` : 'Listed files' };
    case 'Grep':
      return { text: detail ? `Searched for ${detail}` : 'Searched code' };
    case 'Glob':
      return { text: detail ? `Found files matching ${detail}` : 'Found files' };
    case 'WebFetch':
      return { text: detail ? `Fetched ${hostnameForUrl(detail)}` : 'Fetched a page' };
    case 'WebSearch':
      return { text: detail ? `Searched the web for ${detail}` : 'Searched the web' };
    case 'Task':
    case 'Agent':
      return { text: detail ? `Agent: ${detail}` : 'Ran an agent' };
    case 'ToolSearch':
      return { text: 'Loaded tools' };
    case 'mcp__orion__show_html':
      return { text: 'Showed a visual' };
    case 'mcp__orion__set_app_theme':
      return { text: 'Restyled Durango Code' };
    case 'mcp__orion__get_app_theme':
      return { text: 'Looked at the app theme' };
    case 'mcp__orion__manage_app_themes':
      return { text: 'Managed app themes' };
    case 'mcp__orion__generate_theme_media':
      return { text: 'Generated a theme backdrop' };
    case 'mcp__orion__request_secret':
      return { text: 'Asked for a secret' };
    case 'Skill':
      return { text: detail ? `Used the ${detail} skill` : 'Used a skill' };
    default: {
      const label = humanToolName(name);
      // An MCP call's summarized input is usually a JSON blob: noise on one line.
      return { text: detail && !detail.startsWith('{') ? `${label} · ${detail}` : label };
    }
  }
};

export const ActivityActionIcon: React.FC<{ action: ActivityAction | 'mixed' }> = ({ action }) => {
  switch (action) {
    case 'command':
      return <Terminal size={14} />;
    case 'edit':
      return <FilePen size={14} />;
    case 'read':
      return <BookOpen size={14} />;
    case 'search':
      return <Search size={14} />;
    case 'web':
      return <Globe size={14} />;
    case 'agent':
      return <Bot size={14} />;
    case 'thought':
      return <Brain size={14} />;
    case 'update':
      return <Bell size={14} />;
    default:
      return <Wrench size={14} />;
  }
};

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const summaryPhrase = (action: ActivityAction, activities: AgentActivity[]) => {
  const count = activities.length;
  switch (action) {
    case 'command':
      return `Ran ${plural(count, 'command', 'commands')}`;
    case 'edit': {
      const files = new Set(activities.map((activity) => activity.diff?.path ?? activity.detail ?? activity.id));
      return `Changed ${plural(files.size, 'file', 'files')}`;
    }
    case 'read':
      return `Read ${plural(count, 'file', 'files')}`;
    case 'search':
      return `Searched code ${count === 1 ? 'once' : `${count} times`}`;
    case 'web':
      return `Used the web ${count === 1 ? 'once' : `${count} times`}`;
    case 'agent':
      return `Ran ${plural(count, 'agent', 'agents')}`;
    case 'update':
      return `Received ${plural(count, 'update', 'updates')}`;
    default:
      return `Used ${plural(count, 'tool', 'tools')}`;
  }
};

const summaryPriority = (action: ActivityAction) =>
  action === 'command' || action === 'edit' || action === 'agent' ? 0 : action === 'other' || action === 'update' ? 2 : 1;

/** "Ran 3 commands and read 2 files": the two weightiest kinds of step, in order. */
export const summarizeActivities = (activities: AgentActivity[]) => {
  const steps = activities.filter((activity) => activity.type !== 'thought');
  if (steps.length === 0) {
    return activities.length === 1 ? 'Thought' : `Thought (×${activities.length})`;
  }
  const groups = new Map<ActivityAction, AgentActivity[]>();
  for (const activity of steps) {
    const action = activityAction(activity);
    const members = groups.get(action);
    if (members) members.push(activity);
    else groups.set(action, [activity]);
  }
  const ranked = [...groups].map(([action, members], index) => ({ action, members, index }));
  const selected = [...ranked]
    .sort((a, b) => summaryPriority(a.action) - summaryPriority(b.action) || a.index - b.index)
    .slice(0, 2)
    .sort((a, b) => a.index - b.index);
  const labels = selected.map(({ action, members }) => summaryPhrase(action, members));
  const rest = steps.length - selected.reduce((count, group) => count + group.members.length, 0);
  if (rest > 0) labels.push(`performed ${plural(rest, 'other action', 'other actions')}`);
  const sentence = labels.map((label, index) => (index === 0 ? label : label.charAt(0).toLowerCase() + label.slice(1)));
  return sentence.length < 3 ? sentence.join(' and ') : `${sentence.slice(0, -1).join(', ')}, and ${sentence.at(-1)}`;
};

const groupAction = (activities: AgentActivity[]): ActivityAction | 'mixed' => {
  const steps = activities.filter((activity) => activity.type !== 'thought');
  const source = steps.length > 0 ? steps : activities;
  const actions = new Set(source.map(activityAction));
  return actions.size === 1 ? [...actions][0] : 'mixed';
};

export const LIVE_RECENT_STEPS = 4;

export type LiveActivityPartition = {
  /** Earlier steps folded into the summary row above the live trail. */
  older: AgentActivity[];
  /** Whether `older` has at least one non-thought action worth summarizing. */
  hasOlderSteps: boolean;
  /** Recent non-thought actions shown directly while the turn runs (plus any awaiting approval). */
  recentTools: AgentActivity[];
  /** The currently streaming thought step, if one is running right now. */
  activeThought: AgentActivity | null;
};

/**
 * Split a live work-log group into: older steps (collapsed into one summary
 * row), up to `limit` recent non-thought actions (kept visible so long
 * tool-only runs show concrete progress), and the active streaming thought.
 */
export const partitionLiveActivities = (
  activities: AgentActivity[],
  limit = LIVE_RECENT_STEPS
): LiveActivityPartition => {
  const activeThought =
    activities.findLast((activity) => activity.type === 'thought' && activity.status === 'running') ?? null;

  const toolIndices: number[] = [];
  for (let index = 0; index < activities.length; index += 1) {
    if (activities[index].type !== 'thought') toolIndices.push(index);
  }

  const picked = new Set<number>();
  // Never hide a step awaiting user approval.
  for (const index of toolIndices) {
    if (activities[index].status === 'waiting') picked.add(index);
  }
  const budget = Math.max(limit, picked.size);
  // Prioritize currently running steps (newest first), then the most recent
  // completed steps, then restore chronological order.
  for (let i = toolIndices.length - 1; i >= 0 && picked.size < budget; i -= 1) {
    const index = toolIndices[i];
    if (activities[index].status === 'running') picked.add(index);
  }
  for (let i = toolIndices.length - 1; i >= 0 && picked.size < budget; i -= 1) {
    picked.add(toolIndices[i]);
  }

  const recentTools = toolIndices.filter((index) => picked.has(index)).map((index) => activities[index]);
  const older = activities.filter((activity, index) => activity !== activeThought && !picked.has(index));
  const hasOlderSteps = older.some((activity) => activity.type !== 'thought');

  return { older, hasOlderSteps, recentTools, activeThought };
};

const effectiveStatus = (activity: AgentActivity, runRunning: boolean) =>
  !runRunning && (activity.status === 'running' || activity.status === 'waiting') ? 'done' : activity.status ?? 'done';

const activityFailed = (activity: AgentActivity) =>
  activity.status === 'error' || activity.type === 'error' || (typeof activity.exitCode === 'number' && activity.exitCode !== 0);

export const CopyBlockButton: React.FC<{ text: string; label?: string }> = ({ text, label = 'Copy' }) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    []
  );

  const handleCopy = async (event: React.MouseEvent) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1500);
    } catch {
      // Clipboard denied.
    }
  };

  return (
    <button
      type="button"
      className={`agent-tool-copy-btn${copied ? ' copied' : ''}`}
      onClick={(event) => void handleCopy(event)}
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  );
};

/** Best-effort file path extraction for read/edit/diff activity rows. */
export const extractActivityFilePath = (activity: AgentActivity): string | null => {
  if (activity.diff?.path?.trim()) return activity.diff.path.trim();
  const action = activityAction(activity);
  if (action !== 'read' && action !== 'edit') return null;

  const detailLine = firstLine(activity.detail ?? '');
  if (detailLine && !detailLine.includes(' ') && !detailLine.startsWith('{')) {
    return detailLine;
  }
  const input = activity.input?.trim();
  if (input && input.startsWith('{')) {
    try {
      const parsed = JSON.parse(input) as Record<string, unknown>;
      for (const key of ['file_path', 'filePath', 'path', 'target_file', 'filename']) {
        const value = parsed[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
    } catch {
      // Non-JSON or truncated input.
    }
  }
  return detailLine && !detailLine.startsWith('{') ? detailLine : null;
};

const parseDiffHeaderPath = (line: string): string | null => {
  if (!line.startsWith('+++ ') && !line.startsWith('--- ')) return null;
  const raw = line.slice(4).trim().split('\t')[0]?.trim();
  if (!raw || raw === '/dev/null') return null;
  return raw.replace(/^[ab]\//, '');
};

// What an opened step shows: the full call and what it returned.
const DiffPatchView: React.FC<{
  patch: string;
  onOpenFile?: ((filePath: string) => void) | null;
}> = ({ patch, onOpenFile }) => (
  <pre className="agent-tool-output font-mono text-xs leading-relaxed overflow-x-auto">
    {patch.split('\n').map((line, index) => {
      const diffPath = onOpenFile ? parseDiffHeaderPath(line) : null;
      const cls =
        line.startsWith('+++') || line.startsWith('---')
          ? 'text-zinc-400 font-semibold'
          : line.startsWith('@@')
            ? 'text-sky-400'
            : line.startsWith('+')
              ? 'text-emerald-400 bg-emerald-500/10 block'
              : line.startsWith('-')
                ? 'text-rose-400 bg-rose-500/10 block'
                : 'text-zinc-300';
      if (diffPath && onOpenFile) {
        return (
          <span key={index} className={cls}>
            <button
              type="button"
              className="inline cursor-pointer border-0 bg-transparent p-0 font-mono text-xs font-semibold text-sky-300 underline decoration-sky-400/40 underline-offset-2 hover:text-sky-200"
              onClick={() => onOpenFile(diffPath)}
              title={`Open ${diffPath} in Code`}
            >
              {line}
            </button>
            {'\n'}
          </span>
        );
      }
      return (
        <span key={index} className={cls}>
          {line}
          {'\n'}
        </span>
      );
    })}
  </pre>
);

const ActivityDetails: React.FC<{ activity: AgentActivity; label: string }> = ({ activity, label }) => {
  const onOpenFileInCode = useContext(OpenFileInCodeContext);
  const detail = activity.detail?.trim();
  const showDetail = !!detail && detail !== label && activity.type !== 'command' && detail !== activity.input?.trim();
  const patch = activity.diff?.patch?.trim();
  const filePath = extractActivityFilePath(activity);
  return (
    <div className="work-row-details" onClick={(event) => event.stopPropagation()}>
      {activity.type === 'thought' ? (
        <div className="work-row-thought">{activity.detail}</div>
      ) : (
        <>
          {filePath && onOpenFileInCode && (
            <div className="agent-tool-file-bar">
              <button
                type="button"
                className="agent-tool-open-file-btn"
                onClick={() => onOpenFileInCode(filePath)}
                title={`Open ${filePath} in Code`}
              >
                <Code2 size={12} />
                <span className="truncate">{filePath}</span>
                <span className="agent-tool-open-file-hint">Open in Code</span>
              </button>
            </div>
          )}
          {showDetail && <pre className="agent-tool-output input">{activity.detail}</pre>}
          {patch && (
            <div className="agent-tool-io">
              <div className="agent-tool-io-header">
                <span className="agent-tool-io-label">Diff</span>
                <CopyBlockButton text={patch} label="Copy diff" />
              </div>
              <DiffPatchView patch={patch} onOpenFile={onOpenFileInCode} />
            </div>
          )}
          {activity.input && (
            <div className="agent-tool-io">
              <div className="agent-tool-io-header">
                <span className="agent-tool-io-label">Called with</span>
                <CopyBlockButton text={activity.input} label="Copy input" />
              </div>
              <pre className="agent-tool-output input">{activity.input}</pre>
            </div>
          )}
          {activity.output && (
            <div className="agent-tool-io">
              <div className="agent-tool-io-header">
                <span className="agent-tool-io-label">Output</span>
                <CopyBlockButton text={activity.output} label="Copy output" />
              </div>
              <pre className="agent-tool-output">{activity.output}</pre>
            </div>
          )}
        </>
      )}
      {!!activity.sources?.length && (
        <span className="agent-tool-sources">
          {activity.sources.slice(0, 4).map((source) => (
            <a
              key={source.url}
              href={source.url}
              title={source.url}
              onClick={(event) => {
                event.preventDefault();
                void window.orion?.openExternalUrl?.(source.url);
              }}
            >
              {hostnameForUrl(source.url)}
            </a>
          ))}
        </span>
      )}
    </div>
  );
};

const hasActivityDetails = (activity: AgentActivity) =>
  activity.type === 'thought'
    ? !!activity.detail?.trim()
    : !!(
        activity.output ||
        activity.input ||
        activity.diff?.patch?.trim() ||
        activity.sources?.length ||
        isExpandableDetail(activity.detail)
      );

// One step as a single muted line (T3 Code's work log row): icon, what it did,
// a +N −N or exit chip. Clicking a step with a call or output opens it in place.
export const ActivitySearchContext = React.createContext<string | undefined>(undefined);

const AgentActivityRow: React.FC<{
  activity: AgentActivity;
  runRunning: boolean;
  live?: boolean;
  open: boolean;
  onToggle: (id: string) => void;
  /** Clickable even without details of its own (the live row opens its group). */
  expandable?: boolean;
  onSendMcpAppMessage?: (text: string) => Promise<McpAppSendMessageResult>;
}> = React.memo(({ activity, runRunning, live = false, open: manuallyOpen, onToggle, expandable: forceExpandable, onSendMcpAppMessage }) => {
  const status = effectiveStatus(activity, runRunning);
  const failed = activityFailed(activity);
  const label = activityLabel(activity);
  const found = React.useContext(ActivitySearchContext) === activity.id;
  const open = manuallyOpen || found;
  const expandable = forceExpandable ?? hasActivityDetails(activity);

  if (activity.mcpApp) {
    return (
      <PaneErrorBoundary name="MCP App" resetKey={activity.id} compact>
        <LazyMcpAppVisual
          mcpApp={activity.mcpApp}
          rawInput={activity.input}
          rawOutput={activity.output}
          status={status}
          onSendMessage={onSendMcpAppMessage}
        />
      </PaneErrorBoundary>
    );
  }

  if (activity.type === 'plan') {
    return (
      <div className={`agent-tool-row plan ${status}`}>
        <span className="agent-tool-icon">
          <AgentActivityIcon activity={activity} />
        </span>
        <span className="agent-tool-text">
          <span className="agent-tool-title">{activity.title}</span>
          <AgentPlanChecklist activity={activity} running={runRunning} />
        </span>
      </div>
    );
  }

  const isLiveThought = activity.type === 'thought' && live && status === 'running';
  const livePreview = isLiveThought ? liveThoughtPreview(activity.detail) : '';

  return (
    <div data-found-activity={found || undefined} className={`work-row ${status}${failed ? ' failed' : ''}${open ? ' open' : ''}`}>
      <button
        type="button"
        className="work-row-line"
        onClick={expandable ? () => onToggle(activity.id) : undefined}
        disabled={!expandable}
        aria-expanded={expandable ? open : undefined}
        title={isLiveThought ? (open ? 'Collapse thinking' : 'Expand full thinking') : label.text}
      >
        <span className="work-row-icon">
          <ActivityActionIcon action={activityAction(activity)} />
        </span>
        <span className={`work-row-label${label.code ? ' code' : ''}${live && status === 'running' ? ' live' : ''}`}>
          {isLiveThought ? 'Thinking' : label.text}
        </span>
        {isLiveThought && expandable && <ChevronRight size={12} className="work-row-thought-chevron" />}
        {activity.diff && (
          <span className="work-row-diff" title={activity.diff.path}>
            <span className="diff-add">+{activity.diff.additions}</span>
            <span className="diff-delete">−{activity.diff.deletions}</span>
          </span>
        )}
        {activity.autoReview &&
          (() => {
            const review = activity.autoReview;
            const customLabel = typeof review.label === 'string' ? review.label.trim() : '';
            let badgeText: string | null = null;
            let badgeTone = '';
            let defaultTitle = '';
            if (review.decision === 'escalated') {
              badgeText = 'Escalated';
              badgeTone = 'escalated text-[var(--warning)] border-[rgb(244_162_97_/_40%)]';
              defaultTitle = 'Escalated for manual review';
            } else if (review.decision === 'auto_approved') {
              badgeText = 'Auto-approved';
              badgeTone = 'auto-approved text-[var(--success)] border-[rgb(74_222_128_/_30%)]';
              defaultTitle = 'Auto-approved';
            } else if (customLabel) {
              badgeText = customLabel;
              badgeTone = 'neutral text-[var(--text-secondary)] border-[var(--border-subtle)]';
              defaultTitle = customLabel;
            }
            if (!badgeText) return null;
            return (
              <span
                className={`agent-tool-chip auto-review ${badgeTone}`}
                title={customLabel || review.triggerDetail || defaultTitle}
              >
                {badgeText}
              </span>
            );
          })()}
        {typeof activity.exitCode === 'number' && activity.exitCode !== 0 && (
          <span className="agent-tool-chip exit">exit {activity.exitCode}</span>
        )}
        {status === 'waiting' && <span className="agent-tool-chip waiting">needs approval</span>}
        {failed && typeof activity.exitCode !== 'number' && <X size={12} className="work-row-failed" />}
      </button>
      {isLiveThought && !open && livePreview && <div className="work-row-thought-live">{livePreview}</div>}
      {open && hasActivityDetails(activity) && <ActivityDetails activity={activity} label={label.text} />}
    </div>
  );
});

type ActivityChunk = { kind: 'steps'; activities: AgentActivity[] } | { kind: 'standalone'; activity: AgentActivity };

// Checklists and errors stand on their own; everything else between two
// stretches of text folds into one group.
const chunkActivities = (activities: AgentActivity[]): ActivityChunk[] => {
  const chunks: ActivityChunk[] = [];
  for (const activity of activities) {
    if (activity.type === 'plan' || activity.type === 'error' || activity.mcpApp) {
      chunks.push({ kind: 'standalone', activity });
      continue;
    }
    const last = chunks.at(-1);
    if (last?.kind === 'steps') last.activities.push(activity);
    else chunks.push({ kind: 'steps', activities: [activity] });
  }
  return chunks;
};

const useToggleSet = () => {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = useCallback(
    (id: string) =>
      setOpen((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    []
  );
  return [open, toggle] as const;
};

export const sameActivityItems = (
  a: readonly AgentActivity[],
  b: readonly AgentActivity[]
): boolean => a === b || (a.length === b.length && a.every((item, index) => item === b[index]));

type ActivityGroupProps = {
  activities: AgentActivity[];
  runRunning: boolean;
  live: boolean;
};

const ActivityGroup = React.memo(
  function ActivityGroup({ activities, runRunning, live }: ActivityGroupProps) {
    const [openRows, toggleRow] = useToggleSet();
    const [manuallyExpanded, setExpanded] = useState(false);
    const found = React.useContext(ActivitySearchContext);
    const expanded = manuallyExpanded || (!!found && activities.some((activity) => activity.id === found));
    const [thoughtExpanded, setThoughtExpanded] = useState(false);
    const toggleLiveThought = useCallback(() => setThoughtExpanded((value) => !value), []);
    const renderRows = () => (
      <div className="work-group-rows">
        {activities.map((activity) => (
          <AgentActivityRow
            key={activity.id}
            activity={activity}
            runRunning={runRunning}
            live={live && (activity.status === 'running' || activity.status === 'waiting')}
            open={openRows.has(activity.id)}
            onToggle={toggleRow}
          />
        ))}
      </div>
    );

    // Live: older steps collapse into one summary row, the latest few real
    // actions stay visible beneath it so long tool-only runs show concrete
    // progress, and an active streaming thought renders its live peek at the
    // bottom (expandable on its own without opening the full history).
    if (live) {
      if (expanded) {
        return (
          <div className="work-group">
            <WorkGroupSummary
              label={summarizeActivities(activities)}
              action={groupAction(activities)}
              failed={activities.some(activityFailed)}
              expanded
              onToggle={() => setExpanded(false)}
            />
            {renderRows()}
          </div>
        );
      }
      const { older, hasOlderSteps, recentTools, activeThought } = partitionLiveActivities(activities);
      const showOlder = hasOlderSteps || (recentTools.length === 0 && !activeThought && older.length > 0);
      return (
        <>
          {showOlder && older.length === 1 && (
            <div className="work-group">
              <AgentActivityRow
                activity={older[0]}
                runRunning={runRunning}
                open={openRows.has(older[0].id)}
                onToggle={toggleRow}
              />
            </div>
          )}
          {showOlder && older.length > 1 && (
            <div className="work-group">
              <WorkGroupSummary
                label={summarizeActivities(older)}
                action={groupAction(older)}
                failed={older.some(activityFailed)}
                expanded={false}
                onToggle={() => setExpanded(true)}
              />
            </div>
          )}
          {recentTools.length > 0 && (
            <div className="work-group live">
              {recentTools.map((activity) => (
                <AgentActivityRow
                  key={activity.id}
                  activity={activity}
                  runRunning={runRunning}
                  live={activity.status === 'running' || activity.status === 'waiting'}
                  open={openRows.has(activity.id)}
                  onToggle={toggleRow}
                />
              ))}
            </div>
          )}
          {activeThought && (
            <div className="work-group live">
              <AgentActivityRow
                activity={activeThought}
                runRunning={runRunning}
                live
                open={thoughtExpanded}
                onToggle={toggleLiveThought}
              />
            </div>
          )}
        </>
      );
    }

    if (activities.length === 1) {
      return (
        <div className="work-group">
          <AgentActivityRow
            activity={activities[0]}
            runRunning={runRunning}
            open={openRows.has(activities[0].id)}
            onToggle={toggleRow}
          />
        </div>
      );
    }

    return (
      <div className="work-group">
        <WorkGroupSummary
          label={summarizeActivities(activities)}
          action={groupAction(activities)}
          failed={activities.some(activityFailed)}
          expanded={expanded}
          onToggle={() => setExpanded((value) => !value)}
        />
        {expanded && renderRows()}
      </div>
    );
  },
  (previous, next) =>
    previous.runRunning === next.runRunning &&
    previous.live === next.live &&
    sameActivityItems(previous.activities, next.activities)
);

const WorkGroupSummary: React.FC<{
  label: string;
  action: ActivityAction | 'mixed';
  failed?: boolean;
  expanded: boolean;
  onToggle: () => void;
}> = ({ label, action, failed = false, expanded, onToggle }) => (
  <button type="button" className={`work-group-summary${expanded ? ' open' : ''}`} onClick={onToggle} aria-expanded={expanded}>
    <span className="work-row-icon">
      <ActivityActionIcon action={action} />
    </span>
    <span className="work-row-label">{label}</span>
    {failed && <X size={12} className="work-row-failed" />}
    <ChevronRight size={13} className="work-group-chevron" />
  </button>
);

export type AgentActivityCardProps = {
  activities: AgentActivity[];
  runStatus?: Message['status'];
  runRunning?: boolean;
  /** This stretch is where the run is working right now. */
  live?: boolean;
  /** The agent is between steps: end the stretch with the Thinking line. */
  thinking?: boolean;
  onSendMcpAppMessage?: (text: string) => Promise<McpAppSendMessageResult>;
};

// A stretch of steps between two pieces of text, in T3 Code's work-log form:
// one summary line ("Ran 3 commands and read 2 files ›") once it is done, the
// current step alone while it runs. Plans and errors stay visible on their own.
export const AgentActivityCard = React.memo(
  function AgentActivityCard({
    activities,
    runStatus,
    runRunning = runStatus === 'running',
    live = false,
    thinking = false,
    onSendMcpAppMessage,
  }: AgentActivityCardProps) {
    const [openRows, toggleRow] = useToggleSet();
    if (activities.length === 0) return null;
    const chunks = chunkActivities(activities);
    return (
      <div className="agent-steps">
        {chunks.map((chunk, index) =>
          chunk.kind === 'standalone' ? (
            <AgentActivityRow
              key={chunk.activity.id}
              activity={chunk.activity}
              runRunning={runRunning}
              open={openRows.has(chunk.activity.id)}
              onToggle={toggleRow}
              onSendMcpAppMessage={onSendMcpAppMessage}
            />
          ) : (
            <ActivityGroup
              key={chunk.activities[0].id}
              activities={chunk.activities}
              runRunning={runRunning}
              live={live && index === chunks.length - 1}
            />
          )
        )}
        {thinking && <ThinkingRow />}
      </div>
    );
  },
  (previous, next) =>
    previous.runStatus === next.runStatus &&
    previous.runRunning === next.runRunning &&
    previous.live === next.live &&
    previous.thinking === next.thinking &&
    previous.onSendMcpAppMessage === next.onSendMcpAppMessage &&
    sameActivityItems(previous.activities, next.activities)
);

/** "Thinking" in the live step's place, so a starting step replaces it in place. */
export const ThinkingRow: React.FC<{ label?: string }> = ({ label = 'Thinking' }) => (
  <div className="work-row thinking">
    <span className="work-row-line">
      <span className="work-row-icon">
        <Brain size={14} />
      </span>
      <span className="work-row-label live">{label}</span>
    </span>
  </div>
);

// Split an agent run into chronological segments: text that streamed before
// an activity renders before it, text after it renders after. Activities
// recorded before contentOffset existed (older messages) anchor at 0, which
// reproduces the previous steps-then-text layout.
export type AgentRunSegment =
  | { kind: 'text'; text: string; startOffset: number }
  | { kind: 'activities'; activities: AgentActivity[] }
  | { kind: 'answers'; id: string; pairs: NonNullable<AgentActivity['questionAnswers']> }
  | { kind: 'visual'; activity: AgentActivity & { visual: AgentVisual } }
  | { kind: 'mcp-app'; activity: AgentActivity & { mcpApp: McpAppDescriptor } }
  | { kind: 'theme'; activity: AgentActivity & { theme: NonNullable<AgentActivity['theme']> } }
  | { kind: 'btw'; exchange: BtwExchange };

export const buildAgentRunSegments = (
  content: string,
  activities: AgentActivity[],
  btwExchanges: BtwExchange[] = [],
  previousSegments?: readonly AgentRunSegment[]
): AgentRunSegment[] => {
  if (activities.length === 0 && btwExchanges.length === 0) {
    if (!content) return [];
    const prev = previousSegments?.[0];
    if (previousSegments?.length === 1 && prev?.kind === 'text' && prev.startOffset === 0 && prev.text === content) {
      return previousSegments as AgentRunSegment[];
    }
    return [{ kind: 'text', text: content, startOffset: 0 }];
  }
  const segments: AgentRunSegment[] = [];
  let cursor = 0;

  const markers = [
    ...activities.map((activity, index) => ({
      kind: 'activity' as const,
      value: activity,
      offset: activity.contentOffset ?? 0,
      ts: activity.ts,
      index,
    })),
    ...btwExchanges.map((exchange, index) => ({
      kind: 'btw' as const,
      value: exchange,
      offset: exchange.contentOffset ?? content.length,
      ts: exchange.createdAt,
      index: activities.length + index,
    })),
  ].sort((a, b) => a.offset - b.offset || a.ts.localeCompare(b.ts) || a.index - b.index);

  for (const marker of markers) {
    const offset = Math.max(cursor, Math.min(marker.offset, content.length));
    if (offset > cursor) {
      segments.push({ kind: 'text', text: content.slice(cursor, offset), startOffset: cursor });
      cursor = offset;
    }
    if (marker.kind === 'btw') {
      segments.push({ kind: 'btw', exchange: marker.value });
      continue;
    }
    if (marker.value.questionAnswers?.length) {
      segments.push({ kind: 'answers', id: marker.value.id, pairs: marker.value.questionAnswers });
      continue;
    }
    // A show_html page stands on its own between the steps around it.
    if (marker.value.visual) {
      segments.push({ kind: 'visual', activity: marker.value as AgentActivity & { visual: AgentVisual } });
      continue;
    }
    // An interactive SEP-1865 MCP App card stands on its own too.
    if (marker.value.mcpApp) {
      segments.push({ kind: 'mcp-app', activity: marker.value as AgentActivity & { mcpApp: McpAppDescriptor } });
      continue;
    }
    // So does a theme an agent applied (set_app_theme), with its Save toggle.
    if (marker.value.theme) {
      segments.push({
        kind: 'theme',
        activity: marker.value as AgentActivity & { theme: NonNullable<AgentActivity['theme']> },
      });
      continue;
    }
    const last = segments[segments.length - 1];
    if (last?.kind === 'activities') {
      last.activities.push(marker.value);
    } else {
      segments.push({ kind: 'activities', activities: [marker.value] });
    }
  }

  if (cursor < content.length) {
    segments.push({ kind: 'text', text: content.slice(cursor), startOffset: cursor });
  }

  if (previousSegments?.length) {
    const prevActivitiesByFirstId = new Map<string, AgentActivity[]>();
    for (const prev of previousSegments) {
      if (prev.kind === 'activities' && prev.activities.length > 0) {
        prevActivitiesByFirstId.set(prev.activities[0].id, prev.activities);
      }
    }
    if (prevActivitiesByFirstId.size > 0) {
      for (const segment of segments) {
        if (segment.kind === 'activities' && segment.activities.length > 0) {
          const prevList = prevActivitiesByFirstId.get(segment.activities[0].id);
          if (prevList && sameActivityItems(prevList, segment.activities)) {
            segment.activities = prevList;
          }
        }
      }
    }
  }

  return segments;
};

// Shared 1 Hz clock for live elapsed durations (`useRunTicker`). One timer and
// one `visibilitychange` listener serve every mounted consumer; the interval
// runs only while there is at least one subscriber and the document is visible.
const runTickerListeners = new Set<() => void>();
let runTickerCount = 0;
let runTickerIntervalId: number | null = null;
let runTickerVisibilityBound = false;

const emitRunTick = () => {
  runTickerCount += 1;
  for (const listener of [...runTickerListeners]) listener();
};

const stopRunTickerInterval = () => {
  if (runTickerIntervalId !== null && typeof window !== 'undefined') {
    window.clearInterval(runTickerIntervalId);
    runTickerIntervalId = null;
  }
};

const startRunTickerInterval = () => {
  if (runTickerIntervalId !== null || typeof window === 'undefined') return;
  if (typeof document !== 'undefined' && document.hidden) return;
  runTickerIntervalId = window.setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) {
      stopRunTickerInterval();
      return;
    }
    emitRunTick();
  }, 1000);
};

const handleRunTickerVisibilityChange = () => {
  if (runTickerListeners.size === 0) return;
  if (document.hidden) {
    stopRunTickerInterval();
  } else {
    emitRunTick();
    startRunTickerInterval();
  }
};

const subscribeRunTicker = (listener: () => void) => {
  runTickerListeners.add(listener);
  if (runTickerListeners.size === 1) {
    if (typeof document !== 'undefined' && !runTickerVisibilityBound) {
      document.addEventListener('visibilitychange', handleRunTickerVisibilityChange);
      runTickerVisibilityBound = true;
    }
    startRunTickerInterval();
  }
  return () => {
    runTickerListeners.delete(listener);
    if (runTickerListeners.size === 0) {
      stopRunTickerInterval();
      if (typeof document !== 'undefined' && runTickerVisibilityBound) {
        document.removeEventListener('visibilitychange', handleRunTickerVisibilityChange);
        runTickerVisibilityBound = false;
      }
    }
  };
};

const subscribeRunTickerNoop = () => () => {};
const getRunTickerSnapshot = () => runTickerCount;
const getDisabledRunTickerSnapshot = () => 0;

// Re-render once a second while a run is active so the elapsed time ticks.
export const useRunTicker = (enabled: boolean) => {
  useSyncExternalStore(
    enabled ? subscribeRunTicker : subscribeRunTickerNoop,
    enabled ? getRunTickerSnapshot : getDisabledRunTickerSnapshot,
    getDisabledRunTickerSnapshot
  );
};
