import { codexReasoningOptionsForModel, codexServiceTiersForModel, type CodexReasoningEffort, type CodexServiceTier } from '../agentCatalog';
import { toast } from 'sonner';
import { useOrionStore, findProjectById, isNoProjectId, type Thread, type FileAttachment } from '../store';
import { localCodexSessionId } from '../shared/codex-thread.js';
import { confirmDialog } from './ConfirmDialog';
import { parseCodexThreadAction } from './slashCommands';
import { threadWorkingDir, type ThreadTurnStartResult } from './threadHelpers';
import { managedThreadDurangoWorkspace } from './durangoWorkspace';
import { withThreadStartReservation } from './turnStart';

export const codexThreadAction = async (thread: Thread, name: 'memories' | 'terminals' | 'search' | 'voice', argument: string) => {
  const action = parseCodexThreadAction(name, argument);
  if (!action) {
    toast.error(name === 'voice' ? 'Use /voice.' : name === 'search' ? 'Use /search <text>.' : name === 'memories' ? 'Use /memories, /memories on or /memories off.' : 'Use /terminals, /terminals stop <id> or /terminals clean.');
    return false;
  }
  const sessionId = thread.agentSessionIds?.codex;
  const project = findProjectById(useOrionStore.getState(), thread.projectId);
  if (!project || thread.remote || (name !== 'search' && (!sessionId || thread.pendingForkProviders?.includes('codex')))) {
    toast.error('Start a local Codex session in this thread first.');
    return false;
  }
  if (action.action === 'clean' || action.action === 'terminate') {
    const confirmed = await confirmDialog({
      title: action.action === 'clean' ? 'Stop all Codex background terminals?' : `Stop terminal ${action.processId}?`,
      description: `Running commands in “${thread.title}” will be interrupted.`,
      confirmLabel: 'Stop',
      tone: 'danger',
      focusCancel: true,
    });
    if (!confirmed) return false;
  }
  const projectPath = threadWorkingDir(thread, project);
  const stillOwnsSession = () => {
    const state = useOrionStore.getState();
    const current = state.threads.find((item) => item.id === thread.id);
    const currentProject = current && findProjectById(state, current.projectId);
    return state.selectedThreadId === thread.id && current && currentProject && !current.remote &&
      (name !== 'voice' || localCodexSessionId(current) === sessionId) &&
      (name === 'search' || (current.agentSessionIds?.codex === sessionId && !current.pendingForkProviders?.includes('codex'))) &&
      threadWorkingDir(current, currentProject) === projectPath;
  };
  if (!stillOwnsSession()) return false;
  const result = await window.orion?.codexThreadCommand?.({ threadId: thread.id, sessionId: sessionId ?? '', projectPath, ...action });
  if (!stillOwnsSession()) return false;
  if (!result?.ok) {
    toast.error(result?.error ?? 'Codex thread controls are unavailable.');
    return false;
  }
  if (action.action === 'voice' && sessionId) {
    const open = await confirmDialog({
      title: 'Realtime voice',
      description: 'You can attach audio files on supported models. For live voice, open this thread in ChatGPT Desktop and choose Voice if available for your account.',
      detail: 'Voices reported by the Codex CLI\n' + result.text,
      cancelLabel: 'Close',
      confirmLabel: 'Open ChatGPT Desktop',
      focusCancel: true,
    });
    if (!open) return true;
    if (!stillOwnsSession()) return false;
    const opened = await window.orion?.openCodexThread?.(sessionId);
    if (!opened?.ok) toast.error(opened?.error || 'Could not open ChatGPT Desktop.');
    return !!opened?.ok;
  }
  if (action.action === 'terminals' || action.action === 'memories' || action.action === 'search') {
    const text = result.text || (name === 'search' ? 'No matching conversations.' :
      name === 'memories' ? 'No memory summary available.' : 'No active background terminals.');
    // Keep memory and command output local, outside the conversation.
    void confirmDialog({
      title: name === 'search' ? 'Codex history' : name === 'memories' ? 'Thread memory' : 'Background terminals',
      description: name === 'search' ? `Results for “${argument}”` : name === 'memories' ? 'Use /memories on or /memories off to change this thread.' : 'Use /terminals stop <id> or /terminals clean to stop commands.',
      detail: text,
      cancelLabel: 'Close',
      confirmLabel: 'Copy',
      focusCancel: true,
    }).then(async (copy) => {
      if (copy) await navigator.clipboard.writeText(text).catch(() => toast.error('Could not copy.'));
    });
  } else toast.success(result.text || 'Codex thread updated.');
  return true;
};

export const branchCodexThread = async (
  source: Thread,
  side: boolean,
  question: string,
  start: (id: string, prompt: string, attachments: FileAttachment[]) => Promise<ThreadTurnStartResult>,
  restore: (id: string, prompt: string, attachments: FileAttachment[]) => void,
) => {
  const id = await useOrionStore.getState().branchThread(source.id, { select: false });
  if (!id) throw new Error('The thread could not be branched.');
  const state = useOrionStore.getState();
  if (side) state.updateThread(id, { title: `Side · ${source.title}` });
  if (state.selectedThreadId === source.id) {
    if (side) state.openThreadInSplit(id);
    // The split can be at its configured pane limit.
    if (useOrionStore.getState().selectedThreadId !== id) state.selectThread(id);
  }
  if (question) {
    const started = await start(id, question, []);
    if (!started.ok) {
      restore(id, question, []);
      toast.error(started.error ?? 'Could not start side chat.');
    }
  }
};

// Start from the finalized plan item only. The surrounding assistant message
// may contain progress, questions or unrelated discussion.
export const implementCodexPlan = async (
  sourceId: string,
  start: (id: string, markdown: string) => Promise<ThreadTurnStartResult>,
) => {
  const state = useOrionStore.getState();
  const source = state.threads.find(t => t.id === sourceId);
  const last = state.transcripts[sourceId]?.messages.findLast(m => m.kind === 'agent-run');
  if (!source?.codexPlanMode || source.remote || source.subagent || source.status === 'running' ||
      !source.modelId?.startsWith('codex:') || last?.status !== 'done' || !last.codexPlan ||
      !last.codexPlanMarkdown?.trim()) {
    throw new Error('Finish a local Codex plan before implementing it in a new thread.');
  }
  // A fresh session can start inside a workspace adopted mid-conversation.
  const workspace = managedThreadDurangoWorkspace(source) ?? source.durangoWorkspace;
  const id = state.createThread(source.projectId, `Implement · ${source.title}`, {
    modelId: source.modelId, accessMode: source.accessMode,
    durangoWorkspace: workspace ? { ...workspace, adopted: undefined } : workspace,
  });
  state.updateThread(id, {
    sourceTarget: source.sourceTarget,
    codexReasoningEffort: source.codexReasoningEffort === 'persistent' ? undefined : source.codexReasoningEffort,
    codexServiceTier: source.codexServiceTier,
  });
  const result = await start(id, last.codexPlanMarkdown);
  if (!result.ok) throw new Error(result.error || 'Could not start implementation.');
};

export const newCodexWorkspace = async (
  source: Thread,
  seed: string,
  reservations: Set<string>,
  ensure: (id: string, seed: string, explicit: boolean) => Promise<{ ok: boolean; error?: string }>,
) => {
  const state = useOrionStore.getState();
  if (isNoProjectId(source.projectId)) throw new Error('Choose a Durango project first.');
  // Only a fresh thread can change directories. Keep it off screen until its
  // workspace is bound and hold the regular turn reservation during setup.
  const id = state.createThread(source.projectId, undefined, {
    select: false, modelId: source.modelId, accessMode: source.accessMode,
  });
  if (!source.durangoWorkspace && source.sourceTarget) state.updateThread(id, { sourceTarget: source.sourceTarget });
  const result = await withThreadStartReservation(reservations, id, () => ensure(id, seed, true));
  const current = useOrionStore.getState();
  const created = current.threads.find((thread) => thread.id === id);
  if (!result.acquired || !result.value.ok || !created?.durangoWorkspace) {
    if (created && !created.summary.messageCount && !created.durangoWorkspace && !current.composerDrafts[id] && current.selectedThreadId !== id) {
      current.deleteThread(id);
    }
    throw new Error((result.acquired && result.value.error) || 'This project does not support Durango workspaces.');
  }
  if (current.selectedThreadId === source.id) current.selectThread(id);
  toast.success(`Created workspace ${created.durangoWorkspace.name}`);
};

export const runCodexCommand = (options: {
  command: NonNullable<ReturnType<typeof import('./slashCommands').parseCodexCommand>>;
  thread: Thread;
  model: import('../agentCatalog').AgentModel;
  busy: boolean;
  hasAttachments: boolean;
  clear: () => void;
  openReasoning: () => void;
  openStatus: () => void;
  openSettings: (tab: 'usage' | 'skills') => void;
  compact: () => void;
  archive: (id: string) => void;
  togglePin: (id: string) => void;
  rename: () => void;
  branch: (side: boolean, question: string) => Promise<void>;
  worktree: (name: string) => Promise<void>;
  setReasoning: (effort: CodexReasoningEffort | undefined) => void;
  setTier: (tier: CodexServiceTier) => void;
}): string | undefined => {
  const { command: { name, argument }, thread, model, clear } = options;
  const state = useOrionStore.getState();
  const fail = (error: string) => { toast.error(error); return undefined; };
  if (thread.remote && !['reasoning', 'fast', 'pin', 'archive', 'usage'].includes(name)) {
    return fail(`/${name} requires a local Codex thread.`);
  }
  if (argument && ['voice', 'compact', 'status', 'fork', 'usage', 'mcp', 'init', 'new', 'pin', 'archive'].includes(name)) {
    return fail(`/${name} takes no arguments.`);
  }
  if (options.busy && (['voice', 'compact', 'archive', 'init'].includes(name) || (argument && ['plan', 'persistent'].includes(name)))) {
    return fail(`Wait for the current turn to finish before using /${name}.`);
  }
  if (options.hasAttachments && ['voice', 'worktree', 'fork', 'side', 'archive', 'new'].includes(name)) {
    return fail(`Remove the attachments before using /${name}.`);
  }
  const handleFailure = (error: unknown) => fail(error instanceof Error ? error.message : 'Codex command failed.');
  switch (name) {
    case 'compact':
      if (!thread.agentSessionIds?.codex || thread.pendingForkProviders?.includes('codex')) {
        return fail('Start a Codex conversation in this thread before compacting.');
      }
      clear();
      options.compact();
      return;
    case 'status': clear(); options.openStatus(); return;
    case 'fast': {
      if (!codexServiceTiersForModel(model).some((tier) => tier.value === 'priority')) return fail('Fast is unavailable for this model.');
      if (argument && !/^(on|off)$/i.test(argument)) return fail('Use /fast, /fast on or /fast off.');
      const fast = argument ? /^on$/i.test(argument) : thread.codexServiceTier !== 'priority';
      options.setTier(fast ? 'priority' : 'default');
      clear();
      toast.success(fast ? 'Fast enabled' : 'Standard speed');
      return;
    }
    case 'reasoning': {
      if (argument) {
        const effort = codexReasoningOptionsForModel(model).find((item) => item.value === argument.toLowerCase());
        if (!effort) return fail('That reasoning level is unavailable for this model.');
        options.setReasoning(effort.value);
        clear();
      } else {
        clear();
        options.openReasoning();
      }
      return;
    }
    case 'persistent': {
      if (!codexReasoningOptionsForModel(model).some((item) => item.value === 'persistent')) {
        return fail('Persistent mode is unavailable for this model.');
      }
      const enable = Boolean(argument) || thread.codexReasoningEffort !== 'persistent';
      options.setReasoning(enable ? 'persistent' : undefined);
      toast.info(enable ? 'Persistent mode enabled. Longer runs can use substantially more tokens.' : 'Persistent mode off');
      if (argument) return argument;
      clear();
      return;
    }
    case 'plan':
      state.updateThread(thread.id, { codexPlanMode: argument ? true : !thread.codexPlanMode });
      if (argument) return argument;
      clear();
      return;
    case 'init':
      return 'Inspect this project and create a concise AGENTS.md guide covering its structure, conventions, commands and verification. If instructions already exist, preserve them and suggest improvements.';
    case 'pin': clear(); options.togglePin(thread.id); return;
    case 'archive': clear(); options.archive(thread.id); return;
    case 'rename':
      clear();
      if (argument) state.updateThread(thread.id, { title: argument });
      else options.rename();
      return;
    case 'new':
      clear();
      state.createThread(thread.projectId, undefined, {
        modelId: model.id,
        accessMode: thread.accessMode,
        durangoWorkspace: thread.durangoWorkspace,
      });
      return;
    case 'worktree':
      clear();
      void options.worktree(argument || thread.title).catch(handleFailure);
      return;
    case 'side':
    case 'fork':
      if (!thread.agentSessionIds?.codex && name === 'side') return fail('Start a Codex conversation before opening a side chat.');
      clear();
      void options.branch(name === 'side', argument).catch(handleFailure);
      return;
    case 'usage':
    case 'mcp':
      clear();
      options.openSettings(name === 'usage' ? 'usage' : 'skills');
      return;
    case 'voice':
      clear();
      void codexThreadAction(thread, name, argument).catch(handleFailure);
      return;
    case 'memories':
    case 'terminals':
    case 'search':
      void codexThreadAction(thread, name, argument).then((ok) => { if (ok) clear(); }).catch(handleFailure);
      return;
  }
};

export const codexContextModeLabel = (model: import('../agentCatalog').AgentModel, mode?: string) => {
  if (mode === 'disabled') return 'Disabled';
  if (model.supportsExperimentalContext === false) return 'Model default';
  if (mode === 'enabled' || (mode !== 'codex' && model.slug === 'gpt-6-astra')) return 'Experimental';
  return 'Codex default';
};
