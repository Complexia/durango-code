import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Archive,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronRight,
  FolderOpen,
  Library,
  Loader2,
  MessageCircleQuestion,
  Paperclip,
  Plus,
  X,
} from 'lucide-react';
import { useOrionStore, type Thread } from '../../store';
import { ProjectBadge } from '../ProjectBadge';
import { type SidebarV2Actions } from '../SidebarV2';
import {
  appendBotDraftFiles,
  loadBotDraft,
  projectBotDraftKey,
  restoreUnsentBotDraft,
  useBotDraftSaver,
} from '../botDrafts';
import { registerBotFileDropHandler } from '../rootFileDrop';
import {
  botIsWorking,
  formatFileSize,
  newBotMessageId,
  projectBotsFor,
  relativeBotTime,
  type BotAttachmentFile,
  type BotProject,
  type BotProjectTarget,
  type DesktopBot,
} from '../bots';
import type { UserActionHandlers } from '../BotNeedsYou';
import type { RemoteSyncBatchResult } from '../useWorkspaceStatuses';
import type { EnrichedThread, ProjectWithHealth, SettleLandedCandidate } from '../commandCenter';
import { ProjectDeliveryTabs } from '../ProjectDeliveryView';
import { PIPELINE_STAGES } from '../CommandCenterPrimitives';
import {
  botCacheState,
  botProjectCache,
  projectCacheKey,
  type FaceBot,
  type NewBotProjectOption,
  type ProjectEntry,
} from './botCaches';
import { BotIcon, BotNeedsYouLabel } from './BotSidebarItems';
import { ProjectLibrary } from './BotLibraryPanel';

const ASK_SUGGESTIONS = ['Start a thread to…', 'What changed today?', 'Settle what’s done', 'Fix the failing tests'];

/**
 * One project: its bot and a prompt box to ask it (above all tabs), then
 * Work (delivery pipeline with List/Board toggle), Changes, Bots, and Library.
 */
export const ProjectPage: React.FC<{
  entryWithHealth: ProjectWithHealth;
  allEnrichedItems: EnrichedThread[];
  soleProjectPathOfBot: (bot: Pick<DesktopBot, 'project'> | null | undefined) => string | null;
  viewMode: 'list' | 'board';
  onChangeViewMode: (mode: 'list' | 'board') => void;
  onBack: () => void;
  onOpenBot: (botId: string) => void;
  onNewThread: (projectId: string) => void;
  onOpenThread: (threadId: string) => void;
  onOpenThreadIfHere: (threadId: string) => boolean;
  onBotAdded: (bot: DesktopBot) => void;
  onRequestNewBot: (project: NewBotProjectOption) => void;
  threadActions: SidebarV2Actions;
  userActionHandlers?: UserActionHandlers;
  onSettleLanded: (candidates: SettleLandedCandidate[]) => void;
  onRefreshWorkspaces: () => void;
  onRefreshRemoteMany: (threads: readonly Thread[]) => Promise<RemoteSyncBatchResult>;
  /** The account the Bots view shows ('local' signed out): unsent prompts are kept per account. */
  account: string | null;
}> = ({
  entryWithHealth,
  allEnrichedItems,
  soleProjectPathOfBot,
  viewMode,
  onChangeViewMode,
  onBack,
  onOpenBot,
  onNewThread,
  onOpenThread,
  onOpenThreadIfHere,
  onBotAdded,
  onRequestNewBot,
  threadActions,
  userActionHandlers,
  onSettleLanded,
  onRefreshWorkspaces,
  onRefreshRemoteMany,
  account,
}) => {
  const { project: entry, enrichedThreads, health } = entryWithHealth;
  const [selectedProjectBotId, setSelectedProjectBotId] = useState<string | null>(entry.bot?.id ?? null);
  const [createdBot, setCreatedBot] = useState<DesktopBot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const local = entry.local;
  const projectBots = useMemo(() => {
    if (!createdBot || entry.bots.some((item) => item.id === createdBot.id)) return entry.bots;
    return [createdBot, ...entry.bots];
  }, [createdBot, entry.bots]);
  const bot = useMemo(
    () => (selectedProjectBotId ? projectBots.find((item) => item.id === selectedProjectBotId) ?? projectBots[0] ?? null : projectBots[0] ?? null),
    [projectBots, selectedProjectBotId]
  );

  useEffect(() => {
    if (createdBot && entry.bots.some((item) => item.id === createdBot.id)) {
      setCreatedBot(null);
    }
  }, [createdBot, entry.bots]);

  useEffect(() => {
    if (selectedProjectBotId && !projectBots.some((item) => item.id === selectedProjectBotId)) {
      setSelectedProjectBotId(projectBots[0]?.id ?? null);
    } else if (!selectedProjectBotId && projectBots[0]) {
      setSelectedProjectBotId(projectBots[0].id);
    }
  }, [projectBots, selectedProjectBotId]);

  const requestNewBot = () =>
    onRequestNewBot({
      projectId: local ? entry.id : null,
      key: entry.key,
      name: entry.name,
      path: entry.path,
      repoId: entry.repoId,
      existingNames: projectBots.map((item) => item.name),
    });

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-5">
        <button type="button" onClick={onBack} className="text-[13.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]">
          Projects
        </button>
        <ChevronRight size={13} className="text-[var(--text-muted)] opacity-70" />
        <span className="truncate text-[14.5px] font-semibold text-[var(--text-primary)]">{entry.name}</span>
        {entry.path && (
          <span className="ml-1 hidden truncate rounded-md bg-[color-mix(in_srgb,var(--text-primary)_5%,transparent)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] md:inline">
            {entry.path.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~')}
          </span>
        )}
        <span className="ml-auto flex items-center gap-1.5">
          {(local || entry.key) && !entry.isUnassigned && (
            <button
              type="button"
              onClick={requestNewBot}
              className="flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] text-[var(--text-secondary)] ring-1 ring-[var(--border-default)] hover:bg-[color-mix(in_srgb,var(--text-primary)_7%,transparent)] hover:text-[var(--text-primary)]"
            >
              <Plus size={14} /> New bot
            </button>
          )}
          {local && (
            <button
              type="button"
              onClick={() => onNewThread(entry.id)}
              className="flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] text-[var(--text-secondary)] ring-1 ring-[var(--border-default)] hover:bg-[color-mix(in_srgb,var(--text-primary)_7%,transparent)] hover:text-[var(--text-primary)]"
            >
              <Plus size={14} /> New thread
            </button>
          )}
        </span>
      </div>
      {error && <div className="border-b border-[var(--border-subtle)] bg-red-500/10 px-5 py-2 text-[12.5px] text-red-500 dark:text-red-300">{error}</div>}
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <div className="mx-auto w-full max-w-[1160px] px-8 pb-10 pt-7">
          {!entry.isUnassigned && (
            <ProjectBotBox
              entry={entry}
              account={account}
              bots={projectBots}
              bot={bot}
              local={local}
              onSelectBot={setSelectedProjectBotId}
              onOpenBot={onOpenBot}
              onRequestNewBot={requestNewBot}
              onBotCreated={(created) => {
                setCreatedBot(created);
                setSelectedProjectBotId(created.id);
                onBotAdded(created);
              }}
              onError={setError}
            />
          )}
          <ProjectDeliveryTabs
            project={entry}
            enrichedThreads={enrichedThreads}
            health={health}
            projectBots={projectBots}
            allEnrichedItems={allEnrichedItems}
            soleProjectPathOfBot={soleProjectPathOfBot}
            viewMode={viewMode}
            onChangeViewMode={onChangeViewMode}
            threadActions={threadActions}
            userActionHandlers={userActionHandlers}
            onSettleLanded={onSettleLanded}
            onOpenThread={onOpenThread}
            onOpenThreadIfHere={onOpenThreadIfHere}
            onOpenBot={onOpenBot}
            onRequestNewBot={requestNewBot}
            onRefreshWorkspaces={onRefreshWorkspaces}
            onRefreshRemoteMany={onRefreshRemoteMany}
            renderLibrary={() =>
              (local && !entry.isUnassigned) || bot ? (
                <ProjectLibrary
                  key={entry.id}
                  target={(local && !entry.isUnassigned ? { projectId: entry.id } : { botId: bot!.id }) as BotProjectTarget}
                  name={entry.name}
                  path={entry.path}
                  bots={projectBots}
                  onOpenBot={onOpenBot}
                />
              ) : (
                <div className="px-4 py-6 text-[13px] text-[var(--text-muted)]">
                  {entry.isUnassigned
                    ? 'Library notes and files belong to named projects.'
                    : 'Create a bot for this project to keep notes and files.'}
                </div>
              )
            }
          />
        </div>
      </div>
    </div>
  );
};

/**
 * The project's bots and a box to ask one of them something, above both tabs.
 * With no bots yet, sending creates the first one (projects get bots only when asked).
 */
const ProjectBotBox: React.FC<{
  entry: ProjectEntry;
  account: string | null;
  bots: DesktopBot[];
  bot: DesktopBot | null;
  local: boolean;
  onSelectBot: (botId: string) => void;
  onOpenBot: (botId: string) => void;
  onRequestNewBot: () => void;
  onBotCreated: (bot: DesktopBot) => void;
  onError: (error: string | null) => void;
}> = ({ entry, account, bots, bot, local, onSelectBot, onOpenBot, onRequestNewBot, onBotCreated, onError }) => {
  const draftKey = projectBotDraftKey(account, entry.id);
  const [draft, setDraft] = useState(() => loadBotDraft(draftKey).text);
  const draftSaver = useBotDraftSaver(draftKey);
  useEffect(() => draftSaver.save(draft), [draftSaver, draft]);
  const [busy, setBusy] = useState<'create' | 'send' | null>(null);
  const [sent, setSent] = useState(false);
  const botId = bot?.id ?? null;
  const libraryTarget = useMemo<BotProjectTarget | null>(
    () => (local ? { projectId: entry.id } : botId ? { botId } : null),
    [entry.id, local, botId]
  );
  const countsOf = (project: BotProject | null | undefined) => (project ? { notes: project.notes.length, files: project.files.length } : null);
  const [library, setLibrary] = useState<{ notes: number; files: number } | null>(() =>
    libraryTarget ? countsOf(botProjectCache.get(projectCacheKey(libraryTarget))) : null
  );
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!libraryTarget) return undefined;
    const generation = botCacheState.generation;
    void window.orion?.getBotProject?.(libraryTarget).then((result) => {
      if (cancelled || !result?.ok || generation !== botCacheState.generation) return;
      botProjectCache.set(projectCacheKey(libraryTarget), result.project ?? null);
      setLibrary(countsOf(result.project));
    });
    return () => {
      cancelled = true;
    };
  }, [libraryTarget]);

  const ensureBot = async (): Promise<DesktopBot | null> => {
    if (bot) return bot;
    setBusy('create');
    onError(null);
    const result = await window.orion?.ensureProjectBot?.({ projectId: entry.id });
    setBusy(null);
    if (!result?.ok || !result.bot) {
      onError(result?.error ?? 'Couldn’t create this project’s bot.');
      return null;
    }
    onBotCreated(result.bot);
    return result.bot;
  };

  const send = async () => {
    const sentText = draft;
    const content = sentText.trim();
    if (!content || busy) return;
    // Forget the saved copy now: leaving the page before the send finishes
    // must not bring a sent prompt back. A failed send puts it back.
    draftSaver.discard();
    const unsent = () => restoreUnsentBotDraft(draftKey, { text: sentText, files: [] });
    const target = await ensureBot();
    if (!target) {
      unsent();
      return;
    }
    setBusy('send');
    onError(null);
    let timeZone: string | undefined;
    try {
      timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      timeZone = undefined;
    }
    const result = await window.orion?.sendBotMessage?.({ botId: target.id, messageId: newBotMessageId(), content, ...(timeZone ? { timeZone } : {}) });
    setBusy(null);
    if (!result?.ok) {
      unsent();
      onError(result?.error ?? 'Couldn’t send that.');
      return;
    }
    // Text typed while it was sending stays.
    setDraft((current) => (current === sentText ? '' : current));
    setSent(true);
  };

  const name = bot?.name ?? entry.name;
  const faceBot: FaceBot = bot ?? { emoji: null, name: entry.name, role: 'bot', faceSeed: entry.key ?? entry.id };
  const status = bot
    ? bot.needsYou
      ? <span className="text-amber-300">needs you</span>
      : botIsWorking(bot)
        ? <span className="text-sky-300">working</span>
        : <>active {relativeBotTime(bot.lastActivityAt)}</>
    : null;

  return (
    <div>
      <div className="flex items-center gap-4">
        <span className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl bg-white/[0.04] text-[28px] ring-1 ring-white/[0.07]">
          <BotIcon bot={faceBot} px={38} projectPath={bots.length <= 1 ? entry.path : null} />
        </span>
        <div className="min-w-0 flex-1">
          {bot ? (
            <button type="button" onClick={() => onOpenBot(bot.id)} className="flex items-center gap-2 text-[22px] font-semibold text-neutral-50 hover:text-white" title={`Open the conversation with ${bot.name}`}>
              {bot.name}
              {bot.unread > 0 && <span className="rounded-full bg-sky-500 px-1.5 text-[11px] font-semibold leading-[18px] text-white">{bot.unread}</span>}
            </button>
          ) : (
            <div className="text-[22px] font-semibold text-neutral-50">{entry.name}</div>
          )}
          <div className="truncate text-[14px] text-neutral-400">
            {bot
              ? bot.projectPrimary
                ? bots.length > 1
                  ? `Primary bot · ${bots.length} bots in ${entry.name}`
                  : 'Primary project bot'
                : bots.length > 1
                  ? `One of ${bots.length} bots in ${entry.name}`
                  : 'Project bot'
              : 'No bots yet — create a custom bot or send a message below to start one'}
            {library && (library.notes || library.files) ? ` · ${library.notes} note${library.notes === 1 ? '' : 's'}, ${library.files} file${library.files === 1 ? '' : 's'} in library` : ''}
            {status && <> · {status}</>}
          </div>
        </div>
        {(local || entry.key) && bots.length === 0 && (
          <button
            type="button"
            onClick={onRequestNewBot}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-white/[0.07] px-3.5 text-[13px] font-medium text-neutral-100 ring-1 ring-white/[0.1] transition-colors duration-75 hover:bg-white/[0.12]"
          >
            <Plus size={14} /> Create bot
          </button>
        )}
      </div>
      {bots.length > 0 && (
        <div className="mt-3.5 flex flex-wrap items-center gap-1.5">
          {bots.map((candidate) => {
            const active = candidate.id === bot?.id;
            const candidateWorking = botIsWorking(candidate);
            return (
              <button
                key={candidate.id}
                type="button"
                onClick={() => onSelectBot(candidate.id)}
                onDoubleClick={() => onOpenBot(candidate.id)}
                title={`Message ${candidate.name} (double-click to open conversation)`}
                className={`flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12.5px] transition-colors duration-75 ${
                  active
                    ? 'bg-white/[0.1] font-medium text-neutral-100 ring-1 ring-white/[0.16]'
                    : 'bg-white/[0.03] text-neutral-400 ring-1 ring-white/[0.06] hover:bg-white/[0.06] hover:text-neutral-200'
                }`}
              >
                <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[11px]" aria-hidden>
                  <BotIcon bot={candidate} px={16} projectPath={bots.length === 1 ? entry.path : null} />
                </span>
                <span className="max-w-[160px] truncate">{candidate.name}</span>
                {candidate.projectPrimary && (
                  <span className="shrink-0 rounded-full bg-amber-400/12 px-1.5 text-[10px] font-medium leading-[15px] text-amber-300/90 ring-1 ring-amber-400/20">
                    Primary
                  </span>
                )}
                {candidate.needsYou ? (
                  <BotNeedsYouLabel compact />
                ) : candidate.unread > 0 ? (
                  <span className="rounded-full bg-sky-500 px-1 text-[10px] font-semibold leading-[15px] text-white">{candidate.unread}</span>
                ) : candidateWorking ? (
                  <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-400" />
                ) : null}
              </button>
            );
          })}
          {(local || entry.key) && (
            <button
              type="button"
              onClick={onRequestNewBot}
              className="flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-neutral-400 ring-1 ring-dashed ring-white/[0.12] transition-colors duration-75 hover:bg-white/[0.05] hover:text-neutral-100"
            >
              <Plus size={12} /> New bot
            </button>
          )}
        </div>
      )}
      {(bot || local) && (
        <div className="mt-5 rounded-2xl bg-white/[0.035] p-3.5 ring-1 ring-white/[0.08] focus-within:ring-white/[0.16]">
          <textarea
            ref={inputRef}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setSent(false);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
            rows={2}
            placeholder={`Ask ${name} to do something in this project…`}
            className="max-h-[220px] min-h-[48px] w-full resize-none bg-transparent px-1 text-[15px] leading-relaxed text-neutral-100 outline-none placeholder:text-neutral-500"
          />
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {sent && bot ? (
              <span className="flex items-center gap-1.5 px-1 text-[13px] text-neutral-400">
                <Check size={14} className="text-emerald-400" /> Sent to {bot.name}.
                <button type="button" onClick={() => onOpenBot(bot.id)} className="text-neutral-300 underline-offset-2 hover:underline">
                  Open the conversation ›
                </button>
              </span>
            ) : (
              ASK_SUGGESTIONS.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  onClick={() => {
                    setDraft(suggestion.endsWith('…') ? suggestion.slice(0, -1) + ' ' : suggestion);
                    inputRef.current?.focus();
                  }}
                  className="rounded-full bg-white/[0.05] px-3 py-1 text-[12.5px] text-neutral-300 ring-1 ring-white/[0.06] hover:bg-white/[0.09]"
                >
                  {suggestion}
                </button>
              ))
            )}
            <button
              type="button"
              disabled={!draft.trim() || busy !== null}
              onClick={() => void send()}
              className="ml-auto flex h-8 items-center gap-1.5 rounded-lg bg-white/[0.1] px-3 text-[13px] font-medium text-neutral-100 hover:bg-white/[0.15] disabled:opacity-40"
            >
              {busy ? <Loader2 size={13} className="animate-spin" /> : <ArrowUp size={13} />}
              {busy === 'create' ? 'Making its bot…' : 'Send'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
