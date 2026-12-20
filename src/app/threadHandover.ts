import type { Message } from '../store';

// Pure helpers for thread handover between paired machines: normalizing
// transcripts, formatting rich resume context so the target machine's agent
// seamlessly picks up where the source left off, and building concise UI
// notices.

export const HANDOVER_CONTEXT_MAX_CHARS = 100_000;

export type PendingHandoverTarget = {
  /** Target machine id, or `null` when handing over back to this (local) machine. */
  machineId: string | null;
  machineName: string;
};

/**
 * Returns the active deferred handover target for an idle started thread, or
 * `null` when the thread is fresh, actively running, or already on that machine.
 */
export const resolvePendingHandoverTarget = (
  actualMachineId: string | null,
  pendingTarget: PendingHandoverTarget | null | undefined,
  options: { isStarted: boolean; isRunning: boolean }
): PendingHandoverTarget | null => {
  if (!options.isStarted || options.isRunning || !pendingTarget) return null;
  if (pendingTarget.machineId === actualMachineId) return null;
  return pendingTarget;
};

/**
 * Computes the next staged handover target when the user picks a machine on an
 * idle started thread. Picking the thread's actual current machine clears the
 * staged handover (`null`).
 */
export const nextPendingHandoverState = (
  actualMachineId: string | null,
  selectedMachine: { id: string; name: string } | null,
  localName: string
): PendingHandoverTarget | null => {
  const nextMachineId = selectedMachine?.id ?? null;
  if (nextMachineId === actualMachineId) return null;
  return {
    machineId: nextMachineId,
    machineName: selectedMachine?.name ?? localName,
  };
};

// Even an empty transcript can carry an explicit destination or workspace.
// Use the archive path instead of switching its machine in-place.
export const hasThreadHandoverState = (
  thread: Pick<import('../store').Thread, 'summary' | 'sourceTarget' | 'durangoWorkspace' | 'durangoWorkspaces'>
) => Boolean(thread.summary.messageCount || thread.sourceTarget || thread.durangoWorkspace || thread.durangoWorkspaces?.length);

export type HandoverExtraWorkspaceSummary = {
  name: string;
  path: string;
  sourcePath?: string | null;
  dirty?: boolean;
  changedFileCount?: number;
  unpushedCount?: number;
};

export type HandoverGitSummary = {
  branch?: string | null;
  unpushedCount?: number;
  changedFileCount?: number;
  changedFiles?: string[];
  dirty?: boolean;
  workspaceName?: string | null;
  targetBranch?: string;
  workspacePath?: string | null;
  sourceWorkspacePath?: string | null;
  depsPending?: boolean;
  extraWorkspaces?: HandoverExtraWorkspaceSummary[];
};

const QUESTION_TOOL_NAMES = new Set(['ask_question', 'AskUserQuestion', 'request_user_input']);
const UNANSWERED_QUESTION_OUTPUT_RE =
  /The user input request was cancelled|Answer in your next message\.|User declined/i;

const isQuestionActivity = (activity: NonNullable<Message['activities']>[number]): boolean => {
  if (!activity) return false;
  if (activity.toolName && QUESTION_TOOL_NAMES.has(activity.toolName)) return true;
  const title = (activity.title ?? '').trim();
  return (
    title === 'Question' ||
    title.startsWith('Question -') ||
    title.startsWith('Question —') ||
    title === 'AskUserQuestion' ||
    title === 'Tool - AskUserQuestion' ||
    title.startsWith('Used AskUserQuestion')
  );
};

/**
 * Extracts answered inline user-question blocks (Antigravity `ask_question`,
 * Claude `AskUserQuestion`, Codex `request_user_input`) from a message's
 * activity log so the target agent never forgets or re-asks answered questions.
 */
export const extractAnsweredQuestions = (message: Message): string[] => {
  const activities = Array.isArray(message.activities) ? message.activities : [];
  const blocks: string[] = [];
  for (const activity of activities) {
    if (!isQuestionActivity(activity)) continue;
    if (activity.status === 'error') continue;
    const output = (activity.output ?? '').trim();
    if (!output || UNANSWERED_QUESTION_OUTPUT_RE.test(output)) continue;
    blocks.push(output.length > 3_000 ? `${output.slice(0, 2_999)}…` : output);
  }
  return blocks;
};

const summarizeLatestPlan = (message: Message): string => {
  const activities = Array.isArray(message.activities) ? message.activities : [];
  for (let i = activities.length - 1; i >= 0; i -= 1) {
    const plan = activities[i]?.plan;
    if (Array.isArray(plan) && plan.length > 0) {
      const lines = plan.slice(0, 20).map((step) => `- [${step.status}] ${step.content}`);
      return `Current task plan:\n${lines.join('\n')}`;
    }
  }
  return '';
};

const summarizeRecentActivities = (message: Message, maxItems = 16): string => {
  const activities = Array.isArray(message.activities) ? message.activities : [];
  if (activities.length === 0) return '';
  const tail = activities.slice(-maxItems);
  const lines = tail
    .map((activity) => {
      const label = [activity.title, activity.detail].filter(Boolean).join(' — ').trim();
      if (!label) return null;
      const status = activity.status ? ` [${activity.status}]` : '';
      return `- ${label.slice(0, 240)}${status}`;
    })
    .filter((line): line is string => Boolean(line));
  if (lines.length === 0) return '';
  return `Recent tool/activity log:\n${lines.join('\n')}`;
};

/**
 * Normalizes a thread's messages before importing onto a target machine:
 * any in-flight `running` message is closed cleanly with a handover status.
 */
export const normalizeHandoverMessages = (
  messages: Message[],
  targetMachineName: string,
  nowIso = new Date().toISOString()
): Message[] =>
  messages.map((message) => {
    if (message.status !== 'running') return message;
    return {
      ...message,
      status: 'stopped' as const,
      completedAt: message.completedAt ?? nowIso,
      statusText: `Handed over to ${targetMachineName}.`,
    };
  });

/**
 * Builds the `[Orion thread handover]` context injected on the target
 * machine's first fresh provider session so the agent has the full prior
 * conversation, git state, and (when handed over mid-run) exact work-in-progress.
 */
export const buildHandoverResumeContext = (
  messages: Message[],
  options: {
    sourceMachineName: string;
    targetMachineName: string;
    wasRunning: boolean;
    gitSummary?: HandoverGitSummary | null;
    warnings?: string[];
  }
): string => {
  const { sourceMachineName, targetMachineName, wasRunning, gitSummary, warnings = [] } = options;
  const lastAgentIndex = (() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'agent') return i;
    }
    return -1;
  })();

  const allAnsweredQuestions: string[] = [];
  const entries = messages.flatMap((message, index) => {
    if (message.role !== 'user' && message.role !== 'agent') return [];
    const role = message.role === 'user' ? 'User' : 'Assistant';
    const trimmed = (message.content ?? '').trim();
    const answered = message.role === 'agent' ? extractAnsweredQuestions(message) : [];
    if (answered.length > 0) allAnsweredQuestions.push(...answered);
    const answeredBlock = answered.length > 0 ? `Answered user questions:\n${answered.join('\n\n')}` : '';
    const planBlock = wasRunning && index === lastAgentIndex ? summarizeLatestPlan(message) : '';
    // Include recent tool/activity details for the final agent run when handing
    // over mid-run so the target agent knows exactly what files/commands ran.
    const activityBlock =
      wasRunning && index === lastAgentIndex ? summarizeRecentActivities(message) : '';
    if (!trimmed && !answeredBlock && !planBlock && !activityBlock) return [];
    const attachments = (message.attachments ?? [])
      .map((attachment) => `${attachment.name}: ${attachment.path}`)
      .join('\n');
    const body = [trimmed, answeredBlock, planBlock, activityBlock].filter(Boolean).join('\n\n');
    return [`${role}:\n${body}${attachments ? `\n\nAttachments:\n${attachments}` : ''}`];
  });

  const selected: string[] = [];
  let selectedChars = 0;
  let truncated = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const separatorChars = selected.length > 0 ? 6 : 0;
    if (selectedChars + separatorChars + entry.length > HANDOVER_CONTEXT_MAX_CHARS) {
      truncated = true;
      if (selected.length === 0) selected.push(entry.slice(-HANDOVER_CONTEXT_MAX_CHARS));
      break;
    }
    selected.unshift(entry);
    selectedChars += separatorChars + entry.length;
  }

  const gitLines: string[] = [];
  if (gitSummary?.branch) gitLines.push(`Branch: ${gitSummary.branch}`);
  if (gitSummary?.targetBranch) gitLines.push(`Source landing target: ${JSON.stringify(gitSummary.targetBranch)}. Landing here does not deploy.`);
  if (gitSummary?.workspaceName) {
    gitLines.push(
      gitSummary.workspacePath
        ? `Workspace: ${gitSummary.workspaceName} (${gitSummary.workspacePath})`
        : `Workspace: ${gitSummary.workspaceName}`
    );
  }
  if (
    gitSummary?.sourceWorkspacePath &&
    gitSummary.workspacePath &&
    gitSummary.sourceWorkspacePath !== gitSummary.workspacePath
  ) {
    gitLines.push(
      `Transferred from source workspace: ${gitSummary.sourceWorkspacePath} (all commits and uncommitted edits were snapshotted and applied here — continue directly in this workspace; do not look for the old path or create another workspace).`
    );
  }
  if (gitSummary?.unpushedCount && gitSummary.unpushedCount > 0) {
    gitLines.push(`Carried over ${gitSummary.unpushedCount} unpushed commit(s).`);
  }
  if (gitSummary?.dirty) {
    gitLines.push(
      gitSummary.changedFileCount
        ? `Carried over ${gitSummary.changedFileCount} uncommitted change(s) into this workspace.`
        : 'Carried over uncommitted working tree changes into this workspace.'
    );
  }
  if (Array.isArray(gitSummary?.changedFiles) && gitSummary.changedFiles.length > 0) {
    const preview = gitSummary.changedFiles.slice(0, 25);
    const extra = gitSummary.changedFiles.length - preview.length;
    gitLines.push(
      `Changed/untracked files:\n${preview.map((file) => `- ${file}`).join('\n')}${extra > 0 ? `\n- … and ${extra} more` : ''}`
    );
  }
  if (Array.isArray(gitSummary?.extraWorkspaces) && gitSummary.extraWorkspaces.length > 0) {
    const lines = gitSummary.extraWorkspaces.map((ws) => {
      const origin = ws.sourcePath && ws.sourcePath !== ws.path ? ` (from ${ws.sourcePath})` : '';
      const changes = ws.dirty
        ? ws.changedFileCount
          ? ` — ${ws.changedFileCount} uncommitted change(s)`
          : ' — uncommitted changes'
        : '';
      return `- ${ws.name}: ${ws.path}${origin}${changes}`;
    });
    gitLines.push(`Additional transferred workspaces:\n${lines.join('\n')}`);
  }
  if (gitSummary?.depsPending) {
    gitLines.push(
      'Dependencies are being cloned into this workspace in the background (atomic swap); if an immediate test or build reports a missing package, wait a few seconds or run `durango-code ws deps`.'
    );
  }
  if (warnings.length > 0) {
    gitLines.push(`Transfer notes: ${warnings.join(' ')}`);
  }

  const decisionsBlock =
    allAnsweredQuestions.length > 0
      ? `User decisions / answered questions from earlier in this thread (already answered — do not ask these again):\n${allAnsweredQuestions.join('\n\n')}`
      : '';

  const header = wasRunning
    ? `This thread was actively running on ${sourceMachineName} and has been handed over to ${targetMachineName} to continue seamlessly.`
    : `This thread was moved from ${sourceMachineName} to ${targetMachineName} so you can continue the same conversation here.`;

  const instruction = wasRunning
    ? 'Your previous run was paused mid-turn for the handover. All prior answered questions/decisions, branch commits, and uncommitted file changes have been brought into this workspace. Briefly orient yourself if needed (do not redo completed work and do not re-ask already answered questions) and continue directly from where you left off to finish the user’s request.'
    : 'All conversation history, answered user questions/decisions, branch state, and uncommitted changes have been brought into this workspace. Do not re-ask questions the user already answered. Continue naturally from the user’s next message.';

  return [
    '[Orion thread handover]',
    header,
    instruction,
    ...(gitLines.length > 0 ? ['', ...gitLines] : []),
    ...(decisionsBlock ? ['', decisionsBlock] : []),
    ...(truncated ? ['', 'Earlier messages were omitted to fit the context limit.'] : []),
    ...(selected.length > 0 ? ['', selected.join('\n\n---\n\n')] : []),
    '[/Orion thread handover]',
  ].join('\n');
};

/**
 * The internal prompt used when auto-continuing a running thread on the target
 * machine (sent with `omitUserMessage: true` so no synthetic user bubble clutters
 * the conversation).
 */
export const buildHandoverContinuePrompt = (sourceMachineName: string): string =>
  `Continue seamlessly from where you left off before the thread was handed over from ${sourceMachineName}. Complete the in-progress task without redoing work already reflected in the workspace.`;

/**
 * Concise system divider message added to the transcript when a thread moves
 * between machines.
 */
export const buildHandoverSystemNote = ({
  sourceMachineName,
  targetMachineName,
  wasRunning,
  gitSummary,
  warnings = [],
}: {
  sourceMachineName: string;
  targetMachineName: string;
  wasRunning: boolean;
  gitSummary?: HandoverGitSummary | null;
  warnings?: string[];
}): string => {
  const verb = wasRunning ? 'Handed over' : 'Continued';
  const parts = [`${verb} from ${sourceMachineName} to ${targetMachineName}`];
  if (gitSummary?.workspaceName) parts.push(`workspace ${gitSummary.workspaceName}`);
  if (gitSummary?.branch) parts.push(`branch ${gitSummary.branch}`);
  if (gitSummary?.dirty) {
    parts.push(
      gitSummary.changedFileCount
        ? `${gitSummary.changedFileCount} uncommitted change${gitSummary.changedFileCount === 1 ? '' : 's'}`
        : 'uncommitted changes'
    );
  }
  if (gitSummary?.unpushedCount) parts.push(`${gitSummary.unpushedCount} unpushed commit${gitSummary.unpushedCount === 1 ? '' : 's'}`);
  if (gitSummary?.extraWorkspaces?.length) {
    parts.push(`also transferred ${gitSummary.extraWorkspaces.map((ws) => ws.name).join(', ')}`);
  }
  const base = `${parts.join(' · ')}.`;
  return warnings.length > 0 ? `${base} (${warnings.join(' ')})` : base;
};

export const handoverSummary = (git?: HandoverGitSummary | null, warnings?: string[]) => {
  const extras = git?.extraWorkspaces ?? [];
  const parts: string[] = [];
  if (git?.workspaceName) {
    const names = [git.workspaceName, ...extras.map((ws) => ws.name)];
    parts.push(`${names.length} workspace${extras.length ? 's' : ''} (${names.join(', ')})`);
  } else if (git?.branch) parts.push(git.branch);
  const changes = (git?.changedFileCount ?? 0) + extras.reduce((sum, ws) => sum + (ws.changedFileCount ?? 0), 0);
  if (changes) parts.push(`${changes} changed file${changes === 1 ? '' : 's'}`);
  const commits = (git?.unpushedCount ?? 0) + extras.reduce((sum, ws) => sum + (ws.unpushedCount ?? 0), 0);
  if (commits) parts.push(`${commits} unpushed commit${commits === 1 ? '' : 's'}`);
  return [...parts, ...(warnings ?? [])].join(' · ') || undefined;
};
