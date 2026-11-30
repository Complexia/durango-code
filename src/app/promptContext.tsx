import {
  type FileAttachment,
  type LinkedBoardTask,
  type Message,
  type OrchestrationRoleId,
  type OrchestrationSettings,
  type ProviderId,
  type Thread,
  type ThreadDurangoWorkspace,
} from '../store';
import { type AgentModel } from '../agentCatalog';
import type { OrionBoardTask } from '../types';
import { formatSubagentReportContext } from '../subagent-reports.js';
import { getThreadActivityTime } from './time';

export const linkedTaskFromBoardTask = (task: OrionBoardTask): LinkedBoardTask => ({
  id: task.id,
  title: task.title,
  description: task.description,
  attachments: (task.attachments ?? []).map((attachment) => ({
    id: attachment.id,
    name: attachment.fileName,
    mimeType: attachment.contentType,
    size: attachment.size,
    path: attachment.localPath,
    downloadError: attachment.downloadError,
  })),
  injected: false,
});

export const linkedTaskAttachments = (tasks: LinkedBoardTask[]): FileAttachment[] =>
  tasks.flatMap((task) =>
    (task.attachments ?? [])
      .filter((attachment) => Boolean(attachment.path))
      .map((attachment) => ({
        id: `board-${task.id}-${attachment.id}`,
        name: attachment.name,
        path: attachment.path!,
        mimeType: attachment.mimeType,
        size: attachment.size,
      }))
  );

const linkedTaskBody = (task: LinkedBoardTask, lines: string[]) => {
  const description = task.description.trim();
  if (description) {
    lines.push('', 'Description:', description);
  }
  const taskAttachments = task.attachments ?? [];
  if (taskAttachments.length > 0) {
    lines.push('', 'Attachments:');
    taskAttachments.forEach((attachment, index) => {
      if (attachment.path) {
        lines.push(`${index + 1}. ${attachment.name} (${attachment.mimeType}): ${attachment.path}`);
      } else {
        lines.push(
          `${index + 1}. ${attachment.name} (${attachment.mimeType}): unavailable locally${
            attachment.downloadError ? ` — ${attachment.downloadError}` : ''
          }`
        );
      }
    });
  }
};

// Context block prepended to the first agent turn carrying a thread's linked
// Durango Tasks (formerly the Durango Code board), so the agent knows what cards it's working on and can read
// local copies of every board attachment. A thread may link any number of
// cards; they are all presented together as one body of work.
export const buildLinkedTaskContext = (tasks: LinkedBoardTask[], hasUserMessage: boolean) => {
  if (tasks.length === 0) return '';
  const multiple = tasks.length > 1;
  const noun = multiple ? 'tasks' : 'task';
  const pronoun = multiple ? 'them' : 'it';
  const lines = multiple
    ? [`## Linked tasks from Durango Tasks`, `${tasks.length} tasks are linked to this thread.`]
    : ['## Linked task from Durango Tasks', `Title: ${tasks[0].title}`];
  if (multiple) {
    tasks.forEach((task, index) => {
      lines.push('', `### Task ${index + 1}: ${task.title}`);
      linkedTaskBody(task, lines);
    });
  } else {
    linkedTaskBody(tasks[0], lines);
  }
  if (tasks.some((task) => (task.attachments ?? []).length > 0)) {
    lines.push('', 'Treat these attachments as part of the task context and inspect them as needed.');
  }
  if (hasUserMessage) {
    lines.push(
      '',
      `This thread is linked to the ${noun} above; treat ${pronoun} as the goal of the work. The user message follows.`,
      '',
      '---'
    );
  } else {
    lines.push(
      '',
      `This thread is linked to the ${noun} above; treat ${pronoun} as the goal of the work and carry ${pronoun} out.`
    );
  }
  return lines.join('\n');
};

// Codex's dedicated reviewer is displayed inline on the resumed thread, but
// the reviewer model itself does not inherit prior turns. Carry Orion's recent
// transcript explicitly so references such as "the issues you found" resolve
// the same way they do in the surrounding chat.
export const REVIEW_THREAD_CONTEXT_MAX_CHARS = 80_000;
export const buildReviewThreadContext = (thread: Pick<Thread, 'linkedTasks'>, messages: Message[]) => {
  const entries = messages
    .filter(
      (message) =>
        (message.role === 'user' || message.role === 'agent') && message.content.trim().length > 0
    )
    .map((message) => {
      const role = message.role === 'user' ? 'User' : 'Assistant';
      const attachments = (message.attachments ?? [])
        .map((attachment) => `${attachment.name}: ${attachment.path}`)
        .join('\n');
      return `${role}:\n${message.content.trim()}${
        attachments ? `\n\nAttachments:\n${attachments}` : ''
      }`;
    });

  const selected: string[] = [];
  let selectedChars = 0;
  let truncated = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const separatorChars = selected.length > 0 ? 6 : 0;
    if (selectedChars + separatorChars + entry.length > REVIEW_THREAD_CONTEXT_MAX_CHARS) {
      truncated = true;
      if (selected.length === 0) {
        selected.push(entry.slice(-REVIEW_THREAD_CONTEXT_MAX_CHARS));
      }
      break;
    }
    selected.unshift(entry);
    selectedChars += separatorChars + entry.length;
  }

  const sections: string[] = [];
  if (thread.linkedTasks?.length) sections.push(buildLinkedTaskContext(thread.linkedTasks, false));
  if (selected.length > 0) {
    sections.push(
      [
        '[Orion thread context]',
        'These messages preceded the review. Use them to resolve references and understand the intent behind the changes.',
        ...(truncated ? ['Earlier messages were omitted to fit the review context limit.'] : []),
        '',
        selected.join('\n\n---\n\n'),
        '[/Orion thread context]',
      ].join('\n')
    );
  }
  return sections.join('\n\n');
};

// "Edit" on an earlier message cuts the transcript before it and starts a
// fresh provider session (a CLI can't rewind its own conversation). The kept
// messages travel as context on that fresh session's first turn, newest
// first within the limit, the way T3 Code replays an Antigravity thread.
export const EDITED_THREAD_CONTEXT_MAX_CHARS = 80_000;
export const buildEditedThreadContext = (messages: Message[], reason: 'edited' | 'session-broken' = 'edited') => {
  const entries = messages.flatMap((message) => {
    if (message.role !== 'user' && message.role !== 'agent') return [];
    const role = message.role === 'user' ? 'User' : 'Assistant';
    const reportContext = message.role === 'agent' ? formatSubagentReportContext(message.activities) : '';
    const trimmed = message.content.trim();
    if (!trimmed && !reportContext) return [];
    const attachments = (message.attachments ?? [])
      .map((attachment) => `${attachment.name}: ${attachment.path}`)
      .join('\n');
    const body = [reportContext, trimmed].filter(Boolean).join('\n\n');
    return [`${role}:\n${body}${attachments ? `\n\nAttachments:\n${attachments}` : ''}`];
  });
  if (entries.length === 0) return '';
  const selected: string[] = [];
  let selectedChars = 0;
  let truncated = false;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const separatorChars = selected.length > 0 ? 6 : 0;
    if (selectedChars + separatorChars + entry.length > EDITED_THREAD_CONTEXT_MAX_CHARS) {
      truncated = true;
      if (selected.length === 0) selected.push(entry.slice(-EDITED_THREAD_CONTEXT_MAX_CHARS));
      break;
    }
    selected.unshift(entry);
    selectedChars += separatorChars + entry.length;
  }
  return [
    '[Orion thread context]',
    reason === 'edited'
      ? 'The user edited an earlier message, so this is a fresh session. These are the messages of this thread before the edited one; continue the conversation from them. Work already done in the workspace (file changes, commands) stays as it is.'
      : "The previous session of this thread could not continue, so this is a fresh session. These are the thread's messages so far; continue the conversation from them. Work already done in the workspace (file changes, commands) stays as it is.",
    ...(truncated ? ['Earlier messages were omitted to fit the context limit.'] : []),
    '',
    selected.join('\n\n---\n\n'),
    '[/Orion thread context]',
  ].join('\n');
};

// Human labels for the Orion orchestrator's delegation roles — shared by the
// Settings → Orchestration tab and the orchestration payload/prompt so the
// names the user configures are the names the orchestrator sees.
export const orchestrationRoleMeta: Array<{
  id: OrchestrationRoleId;
  label: string;
  desc: string;
  /** How the role is named inside the [Orion orchestration] prompt block. */
  promptLabel: string;
}> = [
  {
    id: 'mainDriver',
    label: 'Main driver',
    desc: 'Coordinates the work, talks to you, and delegates to the other models',
    promptLabel: 'main driver',
  },
  {
    id: 'computerUse',
    label: 'Computer use',
    desc: 'Desktop control and GUI automation tasks',
    promptLabel: 'computer use',
  },
  {
    id: 'exploring',
    label: 'Exploring',
    desc: 'Codebase exploration, research, and read-only investigation',
    promptLabel: 'exploring',
  },
  {
    id: 'implementation',
    label: 'Implementation',
    desc: 'Code changes and implementation work',
    promptLabel: 'implementation',
  },
  {
    id: 'imageVideoGen',
    label: 'Image / video generation',
    desc: 'Generating images, video, and other media assets',
    promptLabel: 'image/video generation',
  },
];

export const accessModeOptions: Array<{
  value: 'read-only' | 'workspace-write' | 'full-access';
  label: string;
}> = [
  { value: 'read-only', label: 'Read only' },
  { value: 'workspace-write', label: 'Workspace write' },
  { value: 'full-access', label: 'Full access' },
];

export const antigravityAccessModeOptions: Array<{
  value: 'read-only' | 'workspace-write' | 'auto' | 'full-access';
  label: string;
}> = [
  { value: 'read-only', label: 'Read only' },
  { value: 'workspace-write', label: 'Workspace write' },
  { value: 'auto', label: 'Auto' },
  { value: 'full-access', label: 'Full access' },
];

// Context block prepended to every orchestrated turn. main.js writes managed
// CLAUDE.md/AGENTS.md sections that tell the agent orchestration applies when
// the prompt contains exactly this [Orion orchestration] marker.
export const buildOrchestrationContext = (
  roles: Array<{ role: string; modelLabel: string; slug: string }>,
  generalInstructions: string,
  accessMode: 'read-only' | 'workspace-write' | 'auto' | 'full-access'
) => {
  const roleSummary = orchestrationRoleMeta
    .filter((meta) => meta.id !== 'mainDriver')
    .map((meta) => {
      const entry = roles.find((role) => role.role === meta.id);
      return entry ? `${meta.promptLabel} → ${entry.modelLabel} (${entry.slug})` : null;
    })
    .filter(Boolean)
    .join('; ');
  const lines = [
    '[Orion orchestration]',
    'You are the Durango Code orchestrator (main driver). Delegate specialized work to the configured role models and integrate their results; see the "Durango Code Orchestration" section of CLAUDE.md / AGENTS.md for delegation mechanics.',
    `Roles: ${roleSummary}.`,
    'Prefer the spawn_subagent tool when available; otherwise run the provider CLIs directly. Report progress and the integrated final result yourself.',
  ];
  if (accessMode === 'read-only') {
    lines.push(
      'Access mode: Read only. Every delegated CLI must remain read-only: codex uses `--sandbox read-only`; claude uses `--permission-mode plan`; cursor uses `--mode plan --sandbox enabled`; grok uses `--permission-mode plan`. Never use bypass, force, auto-approve, or browser-control flags. Kimi may only be delegated through the `spawn_subagent` tool, whose child inherits this access mode; never invoke kimi prompt mode directly because it auto-approves every tool and cannot be made read-only. The same holds for Antigravity (`agy`): delegate it only through `spawn_subagent`.'
    );
  } else if (accessMode === 'workspace-write' || accessMode === 'auto') {
    lines.push(
      'Access mode: Workspace write. Delegated CLIs must remain sandboxed to the workspace: codex uses `--sandbox workspace-write`; claude uses `--permission-mode acceptEdits`; cursor uses `--sandbox enabled --force`; grok uses `--permission-mode acceptEdits`. Do not disable a sandbox or use unrestricted bypass flags. Kimi may only be delegated through the `spawn_subagent` tool, whose child inherits this access mode; never invoke kimi prompt mode directly because it auto-approves every tool and cannot be sandboxed. The same holds for Antigravity (`agy`): delegate it only through `spawn_subagent`.'
    );
  } else {
    lines.push(
      'Access mode: Full access. Delegated CLIs may use their explicit bypass/full-access flags.'
    );
  }
  const trimmedInstructions = generalInstructions.trim();
  if (trimmedInstructions) lines.push(trimmedInstructions);
  lines.push('[/Orion orchestration]');
  return lines.join('\n');
};

export type ScopedInstructionsTarget = {
  id?: string | null;
  label?: string | null;
  providerId?: string | null;
  providerLabel?: string | null;
};

export type ResolvedScopedInstructions = {
  global: string;
  provider: string;
  providerLabel: string | null;
  model: string;
  modelLabel: string | null;
};

/**
 * Resolves the standing instructions that apply to a given model run:
 * global (all models) → provider (all models of this provider) → model (this model only).
 */
export const resolveScopedInstructions = (
  settings:
    | Pick<OrchestrationSettings, 'generalInstructions' | 'providerInstructions' | 'modelInstructions'>
    | undefined,
  target?: ScopedInstructionsTarget | null
): ResolvedScopedInstructions => {
  const global = (settings?.generalInstructions ?? '').trim();
  const providerId = target?.providerId ?? null;
  const provider =
    providerId && settings?.providerInstructions
      ? (settings.providerInstructions[providerId as ProviderId] ?? '').trim()
      : '';
  const modelId = target?.id ?? null;
  const model =
    modelId && settings?.modelInstructions
      ? (settings.modelInstructions[modelId] ?? '').trim()
      : '';
  return {
    global,
    provider,
    providerLabel: target?.providerLabel || providerId || null,
    model,
    modelLabel: target?.label || modelId || null,
  };
};

/**
 * Formats resolved global + provider + model instructions into a single body
 * string. When only global instructions are set, returns them verbatim.
 */
export const formatScopedInstructionsBody = (resolved: ResolvedScopedInstructions): string => {
  const sections: string[] = [];
  if (resolved.global) sections.push(resolved.global);
  if (resolved.provider) {
    const header = resolved.providerLabel
      ? `[Provider instructions — ${resolved.providerLabel}]`
      : '[Provider instructions]';
    sections.push(`${header}\n${resolved.provider}`);
  }
  if (resolved.model) {
    const header = resolved.modelLabel
      ? `[Model instructions — ${resolved.modelLabel}]`
      : '[Model instructions]';
    sections.push(`${header}\n${resolved.model}`);
  }
  return sections.join('\n\n');
};

// Context block prepended to every agent turn started from Orion, whatever
// model the thread runs on — the user's standing instructions act like a
// global/per-provider/per-model CLAUDE.md scoped to Orion, without touching
// on-disk files that the same CLIs would read when launched outside Orion.
// Orchestrated turns skip this block: the [Orion orchestration] block already
// carries the same resolved instructions.
export const buildGeneralInstructionsContext = (
  instructions: string | ResolvedScopedInstructions
) => {
  if (typeof instructions === 'string') {
    const trimmed = instructions.trim();
    if (!trimmed) return '';
    return [
      '[Orion general instructions]',
      'The user configured these standing instructions in Durango Code. They apply to every agent session run through Durango Code, alongside any project instructions:',
      trimmed,
      '[/Orion general instructions]',
    ].join('\n');
  }

  const body = formatScopedInstructionsBody(instructions);
  if (!body) return '';

  const hasScoped = Boolean(instructions.provider || instructions.model);
  const lead = hasScoped
    ? 'The user configured these standing instructions in Durango Code. They apply to this session alongside any project instructions (provider- and model-specific sections layer on top of general ones):'
    : 'The user configured these standing instructions in Durango Code. They apply to every agent session run through Durango Code, alongside any project instructions:';

  return ['[Orion general instructions]', lead, body, '[/Orion general instructions]'].join('\n');
};

export type ModelMention = {
  modelId: string;
  providerId: string;
  slug: string;
  label: string;
  token: string;
  /** Named in plain text ("have gpt-6.1-sol review this") rather than @-mentioned. */
  bare?: boolean;
};

export const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Slugs are normally the friendliest mention token. When two providers expose
// the same slug, qualify it with the provider id so selecting one model cannot
// silently mention both (for example Claude and Cursor's claude-opus-4-8).
export const modelMentionToken = (model: AgentModel, models: AgentModel[]) =>
  models.some(
    (candidate) =>
      candidate.id !== model.id && candidate.slug.toLowerCase() === model.slug.toLowerCase()
  )
    ? model.id
    : model.slug;

// A mention must not continue into a longer slug/id-like value or path (so
// "@gpt-5.4-mini" never also matches "@gpt-5.4"); a sentence's closing period
// may follow it.
const mentionEnd = '(?![A-Za-z0-9_:/\\\\-]|\\.[A-Za-z0-9])';

// Model family words that make a plain-text name unmistakably a model. A name
// without one (or its provider's name) can be ordinary software talk: PHP's
// "Composer 2.5", Apache "Spark 1.3", "K3".
const modelFamilyWords = new Set([
  'claude', 'opus', 'sonnet', 'haiku', 'fable', 'gpt', 'grok', 'gemini', 'kimi',
  'deepseek', 'glm', 'mimo', 'nemotron', 'qwen', 'llama', 'mistral',
]);

// The names a model can go by in plain text: its slug, id and label, the label
// without the provider's name ("Opus 5.5" for "Claude Opus 5.5") and with it
// ("Kimi K3"). Only versioned names that carry a model family or the provider's
// name count, so everyday words ("auto") and other software never match.
const bareModelNames = (model: AgentModel) => {
  const provider = model.providerLabel.trim().toLowerCase();
  const names = [model.slug, model.id, model.label];
  if (provider && model.label.toLowerCase().startsWith(`${provider} `)) {
    const rest = model.label.slice(provider.length + 1).trim();
    if (/^[A-Za-z]/.test(rest)) names.push(rest);
  } else if (provider) {
    names.push(`${provider} ${model.label}`);
  }
  const named = (word: string) => modelFamilyWords.has(word) || word === provider;
  return [...new Set(names.map((name) => name.trim().toLowerCase()))]
    .filter(
      (name) =>
        /[a-z]/.test(name) && /\d/.test(name) && name.split(/[^a-z0-9]+/).some(named)
    )
    .sort((a, b) => b.length - a.length);
};

// Spaces, hyphens and underscores are interchangeable in a bare name, so
// "gpt 6.1 sol", "GPT-6.1 Sol" and "gpt-6.1-sol" all name the same model.
const bareNamePattern = (name: string) =>
  name.split(/[\s_-]+/).filter(Boolean).map(escapeRegExp).join('[\\s_-]+');

const matchSpans = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].map(
    (match): [number, number] => [match.index, match.index + match[0].length]
  );

// Scan the user's original text for models it mentions: @-mention tokens, and
// model names written as plain text ("have gpt-6.1-sol review this"). A name
// found only inside a longer one ("Grok 4.7" in "Grok 4.7 Fast") mentions the
// longer model alone.
export const parseModelMentions = (text: string, models: AgentModel[]): ModelMention[] => {
  const found: Array<{ mention: ModelMention; spans: Array<[number, number]> }> = [];
  for (const model of models) {
    // The Orion orchestrator is not a delegation target — "@orion" is never a mention.
    if (model.providerId === 'orion') continue;
    const token = modelMentionToken(model, models);
    const tagged = matchSpans(
      text,
      new RegExp(`(?<=^|\\s)@${escapeRegExp(token)}${mentionEnd}`, 'gi')
    );
    const names = bareModelNames(model);
    const bare =
      names.length > 0
        ? matchSpans(
            text,
            new RegExp(
              `(?<![A-Za-z0-9._:/\\\\@-])(?:${names.map(bareNamePattern).join('|')})${mentionEnd}`,
              'gi'
            )
          )
        : [];
    if (tagged.length === 0 && bare.length === 0) continue;
    found.push({
      mention: {
        modelId: model.id,
        providerId: model.providerId,
        slug: model.slug,
        label: model.label,
        token,
        ...(tagged.length === 0 ? { bare: true } : {}),
      },
      spans: [...tagged, ...bare],
    });
  }
  // One sweep over every span, longest first among equal starts: a span lies
  // inside a longer name when an earlier span reaches at least as far. Spans
  // identical to it (two providers' same name) don't count.
  const spans = found
    .flatMap(({ spans }, index) => spans.map(([start, end]) => ({ start, end, index })))
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const standsAlone = new Set<number>();
  let reach = -1;
  for (let group = 0; group < spans.length; ) {
    const { start, end } = spans[group];
    let next = group;
    for (; next < spans.length && spans[next].start === start && spans[next].end === end; next += 1) {
      if (reach < end) standsAlone.add(spans[next].index);
    }
    reach = Math.max(reach, end);
    group = next;
  }
  return found
    .filter(({ mention }, index) => !mention.bare || standsAlone.has(index))
    .map(({ mention }) => mention);
};

// Context block prepended when the user mentions models, by @-mention or by
// name, on any thread — mentions work when talking to a specific model too,
// not just Orion.
export const buildModelMentionsContext = (mentions: ModelMention[]) =>
  [
    '[Model mentions]',
    'The user referenced these models in their message, with an @-mention or by name. When asked to use a mentioned model (for example "review this with gpt-6.1-sol"), delegate that work to it with the `spawn_subagent` tool from Durango Code\'s `orion` MCP server (the fully-qualified name varies by provider, for example mcp__orion__spawn_subagent, orion.spawn_subagent, or a plugin-prefixed equivalent), passing model: "<modelId>" and a self-contained prompt (plus effort: "<level>" when the user asks for a reasoning level). The task runs as a visible Durango Code subthread and the call returns its final report (where spawn_subagent says the subagent runs in the background, collect the report with wait_subagents instead of spawning it again) — integrate that into your work. Do NOT hunt for or invoke that model\'s CLI yourself unless no `spawn_subagent` tool is genuinely present in your tool list. A model named without an @ may only be under discussion; delegate only when the user asks for work from it.',
    ...mentions.map(
      (mention) =>
        `- ${mention.bare ? '' : '@'}${mention.token} → ${mention.label} (${mention.modelId})`
    ),
    '[/Model mentions]',
  ].join('\n');

export type ThreadMention = {
  thread: Thread;
  token: string;
};

// The 8-character id fragment that anchors an @thread mention token. Titles
// change (they are even LLM-refined asynchronously), so the fragment — not the
// title slug — is what a mention resolves by.
export const threadMentionIdFragment = (threadId: string) =>
  threadId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);

export const threadMentionToken = (thread: Thread) => {
  const slug = thread.title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return `thread:${slug ? `${slug}-` : ''}${threadMentionIdFragment(thread.id)}`;
};

// A thread of another machine (a remote-control mirror) is also known by its
// id there, which is how that machine's transcripts and agents write it. That
// alias never wins over a thread's own id (a synced copy of a thread can have
// the same id on both machines) and is dropped when two mirrors share it.
const hostAliasFragment = (thread: Thread) =>
  thread.remote?.threadId ? threadMentionIdFragment(thread.remote.threadId) : '';

const usableHostAliases = (threads: Thread[]) => {
  const own = new Set(threads.map((thread) => threadMentionIdFragment(thread.id)));
  const counts = new Map<string, number>();
  for (const thread of threads) {
    const alias = hostAliasFragment(thread);
    if (alias) counts.set(alias, (counts.get(alias) ?? 0) + 1);
  }
  return (thread: Thread) => {
    const alias = hostAliasFragment(thread);
    return alias && !own.has(alias) && counts.get(alias) === 1 ? alias : '';
  };
};

const threadMentionPattern = (fragment: string, flags = 'i') =>
  new RegExp(`(^|\\s)@thread:[A-Za-z0-9-]*${escapeRegExp(fragment)}(?![A-Za-z0-9._:/-])`, flags);

// Scan the user's original text for @thread mention tokens. Matching keys off
// the trailing id fragment so a mention still resolves if the thread was
// retitled between typing and sending.
export const parseThreadMentions = (
  text: string,
  threads: Thread[],
  excludeThreadId?: string
): ThreadMention[] => {
  if (!/@thread:/i.test(text)) return [];
  const aliasOf = usableHostAliases(threads);
  const mentions: ThreadMention[] = [];
  for (const thread of threads) {
    if (thread.id === excludeThreadId) continue;
    const fragments = [threadMentionIdFragment(thread.id), aliasOf(thread)].filter(Boolean);
    if (fragments.some((fragment) => threadMentionPattern(fragment).test(text))) {
      mentions.push({ thread, token: threadMentionToken(thread) });
    }
  }
  return mentions;
};

/**
 * `text` with its mentions of `thread` (by its own id) pointed at `targetId`
 * instead: a turn sent to the machine a mirrored thread runs on names the
 * thread by its id there, so that machine's read_thread finds it. Mentions
 * already written with that id stay as they are.
 */
export const retargetThreadMention = (text: string, thread: Thread, targetId: string) => {
  const fragment = threadMentionIdFragment(thread.id);
  if (!fragment) return text;
  const token = `@${threadMentionToken({ ...thread, id: targetId })}`;
  return text.replace(threadMentionPattern(fragment, 'gi'), (_match, lead: string) => `${lead}${token}`);
};

/**
 * Context for a turn on another machine whose prompt mentions threads that
 * machine can't read (this machine's own, or a third machine's): read_thread's
 * newest page of each, read here when the message was sent.
 */
export const buildRemoteThreadMentionsContext = (
  mentions: ThreadMention[],
  pages: Array<{ threadId: string; text: string }>,
  targetMachineName: string
) => {
  const byId = new Map(pages.map((page) => [page.threadId, page.text]));
  return [
    '[Thread mentions from another machine]',
    `The user referenced these Durango Code threads with @-mentions. They live on the machine the user is typing on, not on ${targetMachineName} where you run, so read_thread cannot open them here. The newest page of each transcript is included below as it was when the message was sent. If you can reach that machine with the machine_* tools (machine_list), machine_read_thread reads earlier pages (or pages through a long message with offset, limit=1, and char_offset).`,
    ...mentions.map(({ thread, token }) =>
      [`## @${token} → "${thread.title}"`, byId.get(thread.id) ?? '(Could not read this thread.)'].join('\n')
    ),
    '[/Thread mentions from another machine]',
  ].join('\n\n');
};

// `@thread:<ref>` references in chat text, where <ref> is a full thread id or
// an @thread mention token. Group 1 is the ref without the `@thread:` prefix.
// The ref is a whole token: never the start of a longer one (`@thread:t_42`,
// `@thread:notes.md`, `@thread:a/b`, `@thread:a\b`), which stays text.
export const threadReferencePattern =
  /(?<![A-Za-z0-9._/\\-])@thread:([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)(?![\w/\\-]|\.\w)/g;

// Resolve a thread reference written in chat — by users or agents — to a known
// thread: exact id first, then the id fragment that ends a mention token (or
// stands alone). An ambiguous fragment resolves to nothing rather than a guess.
export const resolveThreadReference = (reference: string, threads: Thread[]) => {
  const ref = reference.toLowerCase();
  const exact = threads.find((thread) => thread.id.toLowerCase() === ref);
  if (exact) return exact;
  const endsWith = (fragment: string) => fragment.length === 8 && (ref === fragment || ref.endsWith(`-${fragment}`));
  const matches = threads.filter((thread) => endsWith(threadMentionIdFragment(thread.id)));
  if (matches.length > 0) return matches.length === 1 ? matches[0] : undefined;
  // A thread of another machine, by its id there (its agents write that).
  const byHostId = threads.filter((thread) => thread.remote?.threadId?.toLowerCase() === ref);
  if (byHostId.length > 0) return byHostId.length === 1 ? byHostId[0] : undefined;
  const aliasOf = usableHostAliases(threads);
  const aliased = threads.filter((thread) => endsWith(aliasOf(thread)));
  return aliased.length === 1 ? aliased[0] : undefined;
};

// Context block prepended when the user @-mentions other Orion threads. It
// deliberately carries only metadata — the agent pulls transcript pages on
// demand through the read_thread MCP tool instead of having whole threads
// stuffed into its prompt.
export const buildThreadMentionsContext = (
  mentions: ThreadMention[],
  projectNameById?: Map<string, string>
) =>
  [
    '[Thread mentions]',
    'The user referenced these Durango Code threads (separate agent conversations in this app) with @-mentions. Their transcripts are NOT included here. To see what happened in a mentioned thread, call the `read_thread` tool from Durango Code\'s `orion` MCP server (the fully-qualified name varies by provider, for example mcp__orion__read_thread, orion.read_thread, or a plugin-prefixed equivalent) with its thread_id. It returns thread metadata plus a page of messages — the newest page by default; browse earlier ones with offset/limit, or pass offset, limit=1, and char_offset to read the rest of a very long message. Read a mentioned thread before making claims about what happened in it, and pull only the pages the task needs. To point the user at a thread in your reply, write `@thread:<thread_id>`; Durango Code renders it as a clickable link that opens the thread.',
    ...mentions.map(({ thread, token }) => {
      const projectName = projectNameById?.get(thread.projectId);
      const details = [
        `thread_id: ${thread.id}`,
        `${thread.summary.messageCount} messages`,
        `status: ${thread.status}`,
        ...(projectName ? [`project: ${projectName}`] : []),
        `last active: ${getThreadActivityTime(thread).toISOString()}`,
      ].join('; ');
      return `- @${token} → "${thread.title}" (${details})`;
    }),
    '[/Thread mentions]',
  ].join('\n');

export const linkedTaskStatusLabel = (status?: string) => {
  switch (status) {
    case 'running':
      return 'In progress';
    case 'finished':
      return 'In review';
    case 'done':
      return 'Done';
    case 'error':
      return 'Error';
    default:
      return 'Linked';
  }
};

// Fresh agent sessions in a Durango workspace learn about it, so project
// instructions that say "create a workspace first" are satisfied rather than
// followed into a second one. A workspace an earlier agent in the thread made
// itself (`adopted`) is not where the session starts, so it says to work there.
export const buildDurangoWorkspaceContext = (workspace: ThreadDurangoWorkspace) => {
  const where =
    `the Durango workspace \`${workspace.name}\` at ${workspace.path} ` +
    `(ports ${workspace.portBase}-${workspace.portBase + workspace.portBlock - 1}; see .durango/ws.env)`;
  return [
    '[Durango workspace]',
    workspace.adopted
      ? `An earlier turn of this thread created ${where} for its work. Your shell starts in the project's base ` +
        'checkout: do this thread\'s edits, installs, dev servers and tests in the workspace (cd there or use its ' +
        'paths), not in the base checkout, and do not create another one. `durango-code ws sync` rebases onto ' +
        'latest `main`, `durango-code ws deps` materializes additional target dependencies if scoped, and ' +
        '`durango-code change create`, `change amend` and `land` work from the workspace directory.'
      : `Durango Code created ${where} for this thread. ` +
        'You are already working in it: do all of this task\'s work here and do not create another workspace ' +
        'with `durango-code ws new`. Use `durango-code ws sync` to rebase onto latest `main`, `durango-code ws deps` ' +
        'if you need additional target dependencies, and `durango-code change create`, `change amend` and `land` ' +
        'from this directory; Durango Code removes the workspace when the user is done with it.',
    '[/Durango workspace]',
  ].join('\n');
};
