import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bot,
  Brain,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  CornerDownLeft,
  Eraser,
  ExternalLink,
  File,
  FolderOpen,
  Hand,
  Inbox,
  ListChecks,
  Loader2,
  Mail,
  Paperclip,
  Pause,
  Play,
  Radar,
  Reply,
  RotateCw,
  Shield,
  Square,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react';
import { useOrionStore } from '../../store';
import { formatShortTime } from '../time';
import { MarkdownContent, StreamingMarkdownContent } from '../markdown';
import { CopyMessageButton } from '../chat';
import { handleLightboxImageClick } from '../imageLightbox';
import { isEphemeralDropPath, localMediaSrc } from '../attachments';
import { useBotsShellSlot } from '../botsShellSlot';
import {
  appendBotDraftFiles,
  botDraftKey,
  loadBotDraft,
  restoreUnsentBotDraft,
  useBotDraftSaver,
} from '../botDrafts';
import {
  BotActionsRow,
  BotCards,
  BotFileGallery,
  threadIsHere,
  useBotFileLinks,
  useMessageFiles,
  type BotActionHandlers,
} from '../BotReplyCards';
import { registerBotFileDropHandler } from '../rootFileDrop';
import {
  BOT_THREAD_FIRST_PAGE,
  BOT_THREAD_OLDER_PAGE,
  BOT_THREAD_POLL_PAGE,
  BOT_THREAD_POLL_ROUNDS,
  botPollCursor,
  mergeBotMessages,
  useBotMessageWindow,
} from '../botThreadWindow';
import {
  botInboxSource,
  botIsWorking,
  botModelLabel,
  formatFileSize,
  LOCAL_BOT_PLACE,
  newBotMessageId,
  noticeRequestIdFromMessageId,
  parseNeedsPersonNotice,
  relativeBotTime,
  requestResolutionActor,
  requestResolutionLabel,
  sameBotThreadRequests,
  sameDesktopBot,
  sameDesktopBotLiveList,
  taskReportActions,
  taskReportBody,
  type BotAttachmentFile,
  type BotAttachmentUploadStatus,
  type BotModelChoice,
  type DesktopBot,
  type DesktopBotLive,
  type DesktopBotMessage,
  type DesktopBotRequestResolution,
  type DesktopBotThread,
} from '../bots';
import {
  botReplyDisplayAuthor,
  botReplyTarget,
  parseBotReplyQuote,
  withBotReplyQuote,
  type BotReplyTarget,
} from '../botReplyQuote';
import { BotModelMenu } from '../BotModelMenu';
import { BotNeedsYouPanel, type UserActionHandlers } from '../BotNeedsYou';
import {
  allBotCards,
  botNeedsYouCards,
  botResolvedRequests,
  botSentAnswers,
  localResolutionForNotice,
  threadCardsKey,
  withNeedsYouNow,
  type BotThreadRequest,
} from '../botThreadRequests';
import { computeBotWorkSummary, type EnrichedThread, type FleetOverview } from '../commandCenter';
import { BotWorkRadarRail } from '../BotWorkRadarRail';
import {
  botCacheState,
  botReplyTargets,
  botThreadCache,
  botThreadEpochs,
  copyText,
  releasePreview,
  rememberSentPreviews,
  THIS_DEVICE,
  THREAD_POLL_ACTIVE_MS,
  THREAD_POLL_IDLE_MS,
  visible,
  withSentPreviews,
  type BubbleFile,
  type Outgoing,
} from './botCaches';
import { BotAvatar } from './BotSidebarItems';
import { BotContextModal } from './BotContextModal';
import { BotExecutionTracePill, BotLiveTracePill, resolveMessageTrace } from './BotExecutionTrace';
import { BotRoutinesModal } from './BotRoutinesModal';
import { stopBotReply } from './botApiClient';
import {
  clearBotLiveLane,
  formatBotProviderLabel,
  formatCooldownRemaining,
  getActiveCooldowns,
  mergeLiveRepliesWithIpc,
  summarizeQuotaAlerts,
  useBotLiveSnapshot,
  useBotLiveUpdates,
  useBotWorkerState,
} from './botLiveStore';

type BotPaneProps = {
  botId: string;
  /** Latest profile fields from the sidebar list so edits show in the header at once. */
  botHint?: Pick<DesktopBot, 'name' | 'emoji' | 'job' | 'projectPrimary' | 'paused' | 'trustTier'> | null;
  allBots: DesktopBot[];
  allEnrichedItems: EnrichedThread[];
  fleet: FleetOverview;
  sweepCount: number;
  radarOpen: boolean;
  onToggleRadar: () => void;
  /** Local project path for a project bot so its icon uses the project's icon when available. */
  projectPath?: string | null;
  projectPathOfBot: (bot: Pick<DesktopBot, 'project'> | null | undefined) => string | null;
  soleProjectPathOfBot: (bot: Pick<DesktopBot, 'project'> | null | undefined) => string | null;
  /** The recommended models the bot can be set to (null: no picker). */
  modelChoices: BotModelChoice[] | null;
  /** Full searchable catalog (recommended + cloud catalog + local Claude models). */
  modelCatalog: BotModelChoice[] | null;
  /** The bots are this computer's own (signed out). */
  local: boolean;
  /** Whether this machine is configured to answer bots locally. */
  machineReplies: boolean;
  onChanged: () => void;
  onTogglePause?: (bot: DesktopBot) => Promise<void> | void;
  onAskedChange: (botId: string, asked: boolean) => void;
  onOpenProject: (bot: DesktopBot) => void;
  onOpenProjectById: (projectId: string) => void;
  onOpenBot: (botId: string) => void;
  onOpenSweep: () => void;
  /** Opens a Durango Code thread here in the usual thread view; false when it isn't on this computer. */
  onOpenThread: (threadId: string) => boolean;
  onRefreshWorkspaces: () => void;
  /** What the threads it started wait on the person for (Durango's list). */
  requests?: BotThreadRequest[];
  userActionHandlers?: UserActionHandlers;
};

export const BotPane = React.memo(function BotPane({
  botId,
  botHint,
  allBots,
  allEnrichedItems,
  fleet,
  sweepCount,
  radarOpen,
  onToggleRadar,
  projectPath,
  projectPathOfBot,
  soleProjectPathOfBot,
  modelChoices,
  modelCatalog,
  local,
  machineReplies,
  onChanged,
  onTogglePause,
  onAskedChange,
  onOpenProject,
  onOpenProjectById,
  onOpenBot,
  onOpenSweep,
  onOpenThread,
  onRefreshWorkspaces,
  requests,
  userActionHandlers,
}: BotPaneProps) {
  // `thread.messages`: every message loaded so far (the newest page, older
  // pages scrolled back to, and what polls brought), in seq order; unchanged
  // messages keep their objects so their rows don't redraw (botThreadWindow.ts).
  const [thread, setThreadState] = useState<DesktopBotThread | null>(() => botThreadCache.get(botId) ?? null);
  const shellSlot = useBotsShellSlot();
  const [error, setError] = useState<string | null>(null);
  const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const [uploadStatuses, setUploadStatuses] = useState<ReadonlyMap<string, BotAttachmentUploadStatus>>(() => new Map());
  const [routinesOpen, setRoutinesOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [stoppingKey, setStoppingKey] = useState<string | null>(null);
  const [pausing, setPausing] = useState(false);
  const ipcLiveUpdates = useBotLiveUpdates(botId);
  const workerState = useBotWorkerState();
  const completedTraces = useBotLiveSnapshot().completedTraces;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const hasIpcLive = ipcLiveUpdates.some((item) => item.status === 'running');
  const working = (thread ? botIsWorking(thread.bot) : false) || hasIpcLive;
  const hasUploadingAttachment = useMemo(() => {
    for (const item of uploadStatuses.values()) if (item.status === 'uploading') return true;
    return Boolean(thread?.messages.some((message) => message.files?.some((file) => file.status === 'uploading')));
  }, [uploadStatuses, thread?.messages]);
  const sending = outgoing.some((message) => !message.failed) || hasUploadingAttachment;
  const threadRef = useRef(thread);
  const mountedRef = useRef(true);
  const mountEpochRef = useRef(botThreadEpochs.get(botId) ?? 0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const setThread = useCallback(
    (update: (current: DesktopBotThread | null) => DesktopBotThread | null) => {
      if (!mountedRef.current || (botThreadEpochs.get(botId) ?? 0) !== mountEpochRef.current) return;
      const next = update(threadRef.current);
      if (next === threadRef.current) return;
      threadRef.current = next;
      if (next) botThreadCache.set(botId, next);
      setThreadState(next);
    },
    [botId]
  );

  /** A page from Durango (or this device's bots); null when it failed (the error is shown if nothing is). */
  const fetchPage = useCallback(
    async (page: { limit: number; beforeSeq?: number; afterSeq?: number }) => {
      const generation = botCacheState.generation;
      const epoch = botThreadEpochs.get(botId) ?? 0;
      const result = await window.orion?.getBotThread?.({ botId, read: visible(), ...page });
      if (!result || !mountedRef.current || generation !== botCacheState.generation || epoch !== (botThreadEpochs.get(botId) ?? 0)) return null;
      if (!result.ok || !result.bot) {
        setError(result.error ?? 'Couldn’t load this bot.');
        return null;
      }
      setError(null);
      return result as DesktopBotThread & { hasNewer?: boolean };
    },
    [botId]
  );

  const botHintName = botHint?.name;
  const botHintEmoji = botHint?.emoji;
  const botHintJob = botHint?.job;
  const botHintProjectPrimary = botHint?.projectPrimary;
  const botHintPaused = botHint?.paused;
  const botHintTrustTier = botHint?.trustTier;
  useEffect(() => {
    if (!botHintName) return;
    setThread((current) => {
      if (!current) return current;
      const nextEmoji = botHintEmoji ?? null;
      const nextJob = botHintJob ?? current.bot.job;
      const nextProjectPrimary = botHintProjectPrimary !== undefined ? botHintProjectPrimary : current.bot.projectPrimary;
      const nextPaused = botHintPaused !== undefined ? botHintPaused : current.bot.paused;
      const nextTrustTier = botHintTrustTier !== undefined ? botHintTrustTier : current.bot.trustTier;
      if (
        current.bot.name === botHintName &&
        current.bot.emoji === nextEmoji &&
        current.bot.job === nextJob &&
        current.bot.projectPrimary === nextProjectPrimary &&
        current.bot.paused === nextPaused &&
        current.bot.trustTier === nextTrustTier
      ) {
        return current;
      }
      return {
        ...current,
        bot: {
          ...current.bot,
          name: botHintName,
          emoji: nextEmoji,
          job: nextJob,
          projectPrimary: nextProjectPrimary,
          paused: nextPaused,
          trustTier: nextTrustTier,
        },
      };
    });
  }, [botHintName, botHintEmoji, botHintJob, botHintProjectPrimary, botHintPaused, botHintTrustTier, setThread]);

  /** The newest page, replacing what was loaded (opening the thread, or catching up after a long gap). */
  const loadNewest = useCallback(async () => {
    const result = await fetchPage({ limit: BOT_THREAD_FIRST_PAGE });
    if (result) {
      setThread(() => ({
        bot: result.bot,
        ...(result.resolvedRequests?.length ? { resolvedRequests: result.resolvedRequests } : {}),
        live: result.live ?? [],
        messages: result.messages ?? [],
        hasMore: result.hasMore === true,
      }));
    }
  }, [fetchPage, setThread]);

  /**
   * What changed since the last load: the bot, its live replies, and only the
   * messages after the cursor (botPollCursor). Nothing new: nothing redraws.
   */
  const poll = useCallback(async () => {
    const shown = threadRef.current;
    let cursor = shown ? botPollCursor(shown.messages, shown.live) : null;
    if (cursor === null) {
      await loadNewest();
      return;
    }
    for (let round = 0; round < BOT_THREAD_POLL_ROUNDS; round += 1) {
      const result = await fetchPage({ limit: BOT_THREAD_POLL_PAGE, afterSeq: cursor });
      if (!result) return;
      // Conversation was cleared elsewhere (threadId rotated): reload from scratch.
      if (result.bot.threadId && shown?.bot.threadId && result.bot.threadId !== shown.bot.threadId) {
        await loadNewest();
        return;
      }
      setThread((current) => {
        if (!current) return current;
        const messages = mergeBotMessages(current.messages, result.messages);
        const live = result.live ?? [];
        const resolvedRequests = result.resolvedRequests ?? [];
        const same =
          messages === current.messages &&
          sameDesktopBot(current.bot, result.bot) &&
          sameDesktopBotLiveList(current.live, live) &&
          sameBotThreadRequests(current.resolvedRequests, resolvedRequests);
        return same
          ? current
          : {
              ...current,
              bot: result.bot,
              ...(resolvedRequests.length ? { resolvedRequests } : { resolvedRequests: undefined }),
              live,
              messages,
            };
      });
      // Durango without cursors (older) sends the newest page: merged above, done.
      if (result.hasNewer !== true || !result.messages?.length) return;
      cursor = result.messages[result.messages.length - 1].seq;
    }
    // Far behind (away a long time): start again from the newest page.
    await loadNewest();
  }, [fetchPage, loadNewest, setThread]);

  /** The page before the oldest loaded message (scrolling back). → whether it loaded. */
  const loadOlder = useCallback(async () => {
    const oldest = threadRef.current?.messages[0];
    if (!oldest) return false;
    const result = await fetchPage({ limit: BOT_THREAD_OLDER_PAGE, beforeSeq: oldest.seq });
    if (!result) return false;
    const older = (result.messages ?? []).filter((message) => message.seq < oldest.seq);
    setThread((current) =>
      current
        ? {
            ...current,
            messages: mergeBotMessages(current.messages, older),
            // Durango without cursors sends the newest page again: nothing older to show.
            hasMore: older.length > 0 && result.hasMore === true,
          }
        : current
    );
    return older.length > 0;
  }, [fetchPage, setThread]);

  // Opening: what is new since the cached copy, or the newest page.
  useEffect(() => {
    void poll();
  }, [poll]);

  // Live background attachment upload state from main (survives tab switches,
  // updates the message's attachment badge immediately without waiting on polls).
  useEffect(() => {
    let active = true;
    void window.orion?.getBotAttachmentStatuses?.({ botId }).then((result) => {
      if (!active || !result?.ok || !result.items?.length) return;
      setUploadStatuses((current) => {
        const next = new Map(current);
        for (const item of result.items ?? []) next.set(item.pendingId, item);
        return next;
      });
    });
    const unsubscribe = window.orion?.onBotAttachmentStatus?.((status) => {
      if (!active || status.botId !== botId) return;
      setUploadStatuses((current) => {
        const next = new Map(current);
        next.set(status.pendingId, status);
        return next;
      });
      if (status.status === 'ready' || status.status === 'failed' || status.status === 'uploading') {
        setThread((current) => {
          if (!current) return current;
          let changed = false;
          const messages = current.messages.map((message) => {
            if (message.id !== status.messageId || !message.files?.length) return message;
            let rowChanged = false;
            const nextFiles = message.files.map((file) => {
              if (file.pendingId !== status.pendingId) return file;
              const nextStatus = status.status === 'ready' ? undefined : status.status;
              const nextAssetId = status.assetId ?? file.assetId;
              const nextError = status.status === 'failed' ? status.error : undefined;
              if (file.status === nextStatus && file.assetId === nextAssetId && file.error === nextError) return file;
              rowChanged = true;
              return {
                ...file,
                ...(nextAssetId ? { assetId: nextAssetId } : {}),
                ...(nextStatus ? { status: nextStatus } : { status: undefined }),
                ...(nextError ? { error: nextError } : { error: undefined }),
              };
            });
            if (!rowChanged) return message;
            changed = true;
            return { ...message, files: nextFiles };
          });
          return changed ? { ...current, messages } : current;
        });
      }
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [botId, setThread]);

  const retryAttachment = useCallback(
    async (messageId: string, pendingId: string) => {
      setUploadStatuses((current) => {
        const existing = current.get(pendingId);
        if (!existing) return current;
        const next = new Map(current);
        next.set(pendingId, { ...existing, status: 'uploading', error: undefined, canRetry: false });
        return next;
      });
      const result = await window.orion?.retryBotAttachmentUpload?.({ botId, messageId, pendingId });
      if (!result?.ok) {
        const errorMessage = result?.error ?? 'Couldn’t retry upload.';
        setUploadStatuses((current) => {
          const existing = current.get(pendingId);
          if (!existing) return current;
          const next = new Map(current);
          next.set(pendingId, { ...existing, status: 'failed', error: errorMessage, canRetry: true });
          return next;
        });
      }
    },
    [botId]
  );

  // Local resolutions (answered here in a thread or local panel card): show at 0 ms and refresh soon.
  const localResolved = useSyncExternalStore(botResolvedRequests.subscribe, botResolvedRequests.get);
  const storeThreads = useOrionStore((state) => state.threads);
  const hasOpenRequests = Boolean((requests?.length ?? 0) > 0 || (thread?.bot.requests?.length ?? 0) > 0);
  useEffect(() => {
    if (localResolved.size === 0) return undefined;
    const timer = window.setTimeout(() => {
      if (visible()) void poll().catch(() => {});
    }, 700);
    return () => window.clearTimeout(timer);
  }, [localResolved, poll]);

  // Brisk while a reply is being written (or just sent, or requests are pending/answering), slow otherwise.
  // A poll that finds nothing new keeps the same thread object, so this
  // timer is set again by `tick` itself rather than by a redraw.
  const workingRef = useRef(false);
  workingRef.current = working || sending || hasOpenRequests;
  useEffect(() => {
    let timer = 0;
    let stopped = false;
    const tick = async () => {
      if (visible()) await poll().catch(() => {});
      if (!stopped) timer = window.setTimeout(tick, workingRef.current ? THREAD_POLL_ACTIVE_MS : THREAD_POLL_IDLE_MS);
    };
    timer = window.setTimeout(tick, working || sending || hasOpenRequests ? THREAD_POLL_ACTIVE_MS : THREAD_POLL_IDLE_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [poll, working, sending, hasOpenRequests]);

  const messageIds = useMemo(() => thread?.messages.map((message) => message.id) ?? [], [thread?.messages]);
  const stored = useMemo(() => new Set(messageIds), [messageIds]);
  const { range, onScroll: onWindowScroll, toLatest, settle, reveal, loadingOlder } = useBotMessageWindow({
    ids: messageIds,
    scrollRef,
    hasMore: thread?.hasMore === true,
    loadOlder,
    resetKey: botId,
  });
  // The avatar's fields only: message rows don't redraw on every status change.
  const faceKey = thread ? `${thread.bot.id}|${thread.bot.name}|${thread.bot.emoji}|${thread.bot.role}|${thread.bot.project?.key ?? ''}` : '';
  // eslint-disable-next-line react-hooks/exhaustive-deps -- by its face fields
  const face = useMemo(() => thread?.bot ?? null, [faceKey]);
  const pending = outgoing.filter((message) => !stored.has(message.id));

  // The message the next one replies to (Reply on a message): kept per bot while the app runs.
  const [replyTarget, setReplyTargetState] = useState<BotReplyTarget | null>(() => botReplyTargets.get(botId) ?? null);
  const setReplyTarget = useCallback(
    (target: BotReplyTarget | null) => {
      if (target) botReplyTargets.set(botId, target);
      else botReplyTargets.delete(botId);
      setReplyTargetState(target);
    },
    [botId]
  );
  const botNameRef = useRef(thread?.bot.name ?? botHint?.name ?? 'Bot');
  botNameRef.current = thread?.bot.name ?? botHint?.name ?? botNameRef.current;
  const replyToMessage = useCallback(
    (message: DesktopBotMessage) => setReplyTarget(botReplyTarget(message, botNameRef.current)),
    [setReplyTarget]
  );

  // A reply quote clicked: the message it answers, scrolled into view and
  // briefly highlighted (older pages are loaded until it is found).
  const [jumpTarget, setJumpTarget] = useState<{ id: string; at: number } | null>(null);
  const jumpingRef = useRef(false);
  const jumpTo = useCallback(
    async (seq: number) => {
      if (jumpingRef.current) return;
      jumpingRef.current = true;
      try {
        for (let page = 0; page < 20; page += 1) {
          const found = threadRef.current?.messages.find((message) => message.seq === seq);
          if (found) {
            stick.current = false;
            if (reveal(found.id)) setJumpTarget({ id: found.id, at: Date.now() });
            return;
          }
          const oldest = threadRef.current?.messages[0];
          if (!oldest || oldest.seq < seq || threadRef.current?.hasMore !== true) return;
          if (!(await loadOlder())) return;
        }
      } finally {
        jumpingRef.current = false;
      }
    },
    [loadOlder, reveal]
  );
  const jumpToMessage = useCallback((seq: number) => void jumpTo(seq), [jumpTo]);
  useLayoutEffect(() => {
    if (!jumpTarget) return;
    const row = scrollRef.current?.querySelector<HTMLElement>(`[data-bot-row="${CSS.escape(jumpTarget.id)}"]`);
    if (!row) return;
    row.scrollIntoView({ block: 'center' });
    row.classList.remove('bot-row-flash');
    // Restart the highlight's animation when the same message is jumped to again.
    void row.offsetWidth;
    row.classList.add('bot-row-flash');
    const timer = window.setTimeout(() => row.classList.remove('bot-row-flash'), 1600);
    return () => window.clearTimeout(timer);
  }, [jumpTarget, range.start, range.end]);

  const selectedBot = thread?.bot;
  const selectedChoice = modelCatalog?.find(choice => choice.id === selectedBot?.model);
  const forceCloud = !machineReplies || selectedBot?.runOn?.[0] === 'cloud';
  // Pin the paid route to the model shown in the composer. Never retry a local failure as a cloud send.
  const cloudModel = !local && selectedChoice && (forceCloud || selectedChoice.local === false) ? selectedChoice.id : undefined;
  const send = useCallback(
    async (text: string, files: BotAttachmentFile[] = [], id = newBotMessageId(), replyTo: BotReplyTarget | null = null) => {
      const typed = text.trim();
      if (!typed && !files.length) return;
      // A reply carries the message it answers as a quote line in front (botReplyQuote.ts).
      const content = replyTo ? withBotReplyQuote(typed, replyTo) : typed;
      stick.current = true;
      toLatest();
      rememberSentPreviews(id, files);
      setOutgoing((current) => [...current.filter((message) => message.id !== id), { id, content, ...(files.length ? { files } : {}) }]);
      let timeZone: string | undefined;
      try {
        timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      } catch {
        timeZone = undefined;
      }
      const result = await window.orion?.sendBotMessage?.({
        botId,
        messageId: id,
        ...(cloudModel ? { cloudModel } : {}),
        content,
        // Paths only: thumbnails stay in this window.
        ...(files.length ? { files: files.map(({ path, name, size }) => ({ path, name, size })) } : {}),
        ...(timeZone ? { timeZone } : {}),
      });
      if (!result?.ok) {
        setOutgoing((current) => current.map((message) => (message.id === id ? { ...message, failed: result?.error ?? 'Couldn’t send.' } : message)));
        return;
      }
      const pendingAttachments = result.pendingAttachments ?? [];
      if (pendingAttachments.length) {
        setUploadStatuses((current) => {
          const next = new Map(current);
          for (const item of pendingAttachments) {
            if (!next.has(item.pendingId)) next.set(item.pendingId, item);
          }
          return next;
        });
      }
      // Stored: it stops saying "Sending…" now, before the thread reloads.
      const pendingIds = pendingAttachments.map((item) => item.pendingId);
      setOutgoing((current) =>
        current.map((message) => (message.id === id ? { ...message, sent: true, ...(pendingIds.length ? { pendingIds } : {}) } : message))
      );
      void poll();
      onChanged();
    },
    [botId, poll, onChanged, toLatest, cloudModel]
  );

  const dismissAsk = useCallback(
    async (target: { messageId?: string; partId?: string; question: string }): Promise<boolean> => {
      const previous = threadRef.current;
      const previousAsked = previous?.bot.asked ?? previous?.bot.needsYou ?? false;
      const normalizedTarget = target.question.replace(/\s+/g, ' ').trim();
      const matchesCard = (card: { id: string; component: string; props: unknown }) => {
        if (card.component !== 'bot-ask') return false;
        if (target.partId) return card.id === target.partId;
        const props = (card.props && typeof card.props === 'object' ? card.props : {}) as Record<string, unknown>;
        return typeof props.question === 'string' && props.question.replace(/\s+/g, ' ').trim() === normalizedTarget;
      };
      let optimisticAsked = false;
      if (previous) {
        const patchedMessages = previous.messages.map((message) => {
          if (target.messageId && message.id !== target.messageId) return message;
          if (!message.cards?.some(matchesCard)) return message;
          return {
            ...message,
            cards: message.cards.map((card) => {
              if (!matchesCard(card)) return card;
              const props = (card.props && typeof card.props === 'object' ? card.props : {}) as Record<string, unknown>;
              return { ...card, props: { ...props, dismissed: true, dismissedAt: Date.now() } };
            }),
          };
        });
        for (let index = patchedMessages.length - 1; index >= 0; index -= 1) {
          const message = patchedMessages[index];
          if (message.role === 'user' && botInboxSource(message.authorLabel) === 'person') break;
          if (message.role !== 'assistant' || !message.cards?.length) continue;
          if (
            message.cards.some((card) => {
              if (card.component !== 'bot-ask') return false;
              const props = (card.props && typeof card.props === 'object' ? card.props : {}) as Record<string, unknown>;
              return props.dismissed !== true;
            })
          ) {
            optimisticAsked = true;
            break;
          }
        }
        const hasPendingRequest = Boolean((requests ?? previous.bot.requests)?.some((req) => req.status !== 'answering'));
        setThread(() => ({
          ...previous,
          messages: patchedMessages,
          bot: { ...previous.bot, asked: optimisticAsked, needsYou: optimisticAsked || hasPendingRequest },
        }));
      }
      onAskedChange(botId, optimisticAsked);
      const result = await window.orion
        ?.dismissBotAsk?.({
          botId,
          ...(target.messageId ? { messageId: target.messageId } : {}),
          ...(target.partId ? { partId: target.partId } : {}),
          question: target.question,
        })
        .catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
      if (!result?.ok) {
        if (previous) setThread(() => previous);
        onAskedChange(botId, previousAsked);
        toast.error(result?.error ?? 'Couldn’t dismiss the question.');
        return false;
      }
      if (typeof result.needsYou === 'boolean' && result.needsYou !== optimisticAsked) {
        const finalAsked = result.needsYou;
        onAskedChange(botId, finalAsked);
        setThread((current) => {
          if (!current) return current;
          const hasPendingRequest = Boolean((requests ?? current.bot.requests)?.some((req) => req.status !== 'answering'));
          return { ...current, bot: { ...current.bot, asked: finalAsked, needsYou: finalAsked || hasPendingRequest } };
        });
      }
      onChanged();
      return true;
    },
    [botId, onAskedChange, onChanged, requests, setThread]
  );

  // What reply cards do: a button or an answer sends text as the person's message; Open thread opens it here.
  const sendRef = useRef(send);
  sendRef.current = send;
  const openThreadRef = useRef(onOpenThread);
  openThreadRef.current = onOpenThread;
  const dismissAskRef = useRef(dismissAsk);
  dismissAskRef.current = dismissAsk;
  const handlers = useMemo<BotActionHandlers>(
    () => ({
      onReply: (text) => void sendRef.current(text),
      onOpenThread: (threadId) => openThreadRef.current(threadId),
      onDismissAsk: (target) => dismissAskRef.current(target),
    }),
    []
  );
  // Questions (ask_user cards) the person answered in this thread: question → answer.
  // The same Map while its answers don't change, so memoized rows don't redraw on every new message.
  const answeredRef = useRef<{ key: string; map: Map<string, string> }>({ key: '', map: new Map() });
  const answeredQuestions = useMemo(() => {
    const answered = new Map<string, string>();
    for (const message of thread?.messages ?? []) {
      const match = message.role === 'user' ? /^> \*\*Answering:\*\* (.+)\n\n([\s\S]+)$/.exec(message.content) : null;
      if (match) answered.set(match[1].trim(), match[2].trim());
    }
    const key = JSON.stringify([...answered]);
    if (key !== answeredRef.current.key) answeredRef.current = { key, map: answered };
    return answeredRef.current.map;
  }, [thread?.messages]);

  /** The person picks the bot's reply model and/or reasoning effort: saved, then shown at once (the next poll confirms it). → an error, or null. */
  const pickModel = useCallback(
    async ({ model, reasoningEffort }: { model?: string; reasoningEffort?: string | null }) => {
      const result = await window.orion?.setBotModel?.({ botId, ...(model ? { model } : {}), ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) });
      if (!result?.ok) return result?.error ?? 'Couldn’t update the bot. Try again.';
      setThread((current) => {
        if (!current) return current;
        const nextModel = result.bot?.model ?? (model ? result.model ?? model : current.bot.model);
        const nextEffort =
          result.bot?.reasoningEffort !== undefined
            ? result.bot.reasoningEffort
            : result.reasoningEffort !== undefined
              ? result.reasoningEffort
              : reasoningEffort !== undefined
                ? reasoningEffort
                : current.bot.reasoningEffort;
        return { ...current, bot: { ...current.bot, model: nextModel, reasoningEffort: nextEffort } };
      });
      onChanged();
      return null;
    },
    [botId, onChanged, setThread]
  );

  const handleStopReply = useCallback(
    async (laneId?: string, key = 'all') => {
      setStoppingKey(key);
      const res = await stopBotReply({ botId, ...(laneId ? { laneId } : {}) });
      clearBotLiveLane(botId, laneId);
      setStoppingKey(null);
      if (res.ok) {
        toast.success('Stopped reply');
        void poll();
        onChanged();
      } else {
        toast.error(res.error ?? 'Couldn’t stop the reply.');
      }
    },
    [botId, onChanged, poll]
  );

  const handleTogglePause = useCallback(async () => {
    const currentBot = threadRef.current?.bot;
    if (!currentBot || !onTogglePause || pausing) return;
    setPausing(true);
    try {
      await onTogglePause(currentBot);
      void poll();
    } finally {
      setPausing(false);
    }
  }, [onTogglePause, pausing, poll]);

  const ipcLiveKey = ipcLiveUpdates.map((u) => `${u.laneId}:${u.text.length}:${u.activeTool ?? ''}:${u.toolTimeline.length}`).join();
  const liveKey = `${thread?.live.map((reply) => `${reply.messageId}:${reply.content.length}`).join() ?? ''}|${ipcLiveKey}`;
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && stick.current && range.following) element.scrollTop = element.scrollHeight;
  }, [thread?.messages.length, pending.length, liveKey, range.following]);

  // Decouple Radar computation from unrelated live bot typing / message polls by
  // keying strictly on stable bot identity fields rather than the full `thread` object.
  const radarBotId = thread?.bot.id ?? null;
  const radarBotRole = thread?.bot.role ?? null;
  const radarBotName = thread?.bot.name ?? '';
  const radarSummary = useMemo(
    () =>
      radarBotId && radarBotRole
        ? computeBotWorkSummary({
            bot: { id: radarBotId, name: radarBotName, role: radarBotRole } as DesktopBot,
            allItems: allEnrichedItems,
            scope: radarBotRole === 'primary' ? 'fleet' : 'bot',
          })
        : null,
    [allEnrichedItems, radarBotId, radarBotName, radarBotRole]
  );

  if (!thread) {
    return (
      <div className="flex flex-1 items-center justify-center text-[13px] text-neutral-500">
        {error ?? <Loader2 size={16} className="animate-spin" />}
      </div>
    );
  }
  const { bot } = thread;
  const rowBot = face ?? bot;
  const activeRequests = requests ?? bot.requests;
  const liveCards = botNeedsYouCards(bot.id, activeRequests, storeThreads);
  const openPendingRequestIds = new Set<string>();
  for (const card of liveCards) {
    if (card.request?.status === 'answering' || card.request?.status === 'resolved') continue;
    if (card.kind === 'input') {
      let raw = card.action.id.startsWith('q:') ? card.action.id.slice(2) : card.action.id;
      if (card.request?.actionThreadId && raw.startsWith(`${card.request.actionThreadId}:`)) raw = raw.slice(card.request.actionThreadId.length + 1);
      openPendingRequestIds.add(`input:${raw}`);
    } else {
      openPendingRequestIds.add(`action:${card.action.id}`);
    }
  }
  const latestAssistantAt = thread.messages.reduce(
    (max, message) => (message.role === 'assistant' && message.createdAt > max ? message.createdAt : max),
    0
  );
  const live = mergeLiveRepliesWithIpc(thread.live, ipcLiveUpdates, stored);
  const activeCooldowns = getActiveCooldowns(workerState?.harnessCooldowns);
  const quotaAlerts = summarizeQuotaAlerts(workerState?.quotaHealth);
  const localActiveLanes = (workerState?.running ?? []).filter((lane) => lane.botId === bot.id);
  // A reply that has shown text has its place: messages sent after that go below it, here and once stored.
  const placed = live.filter((reply): reply is DesktopBotLive & { seq: number } => typeof reply.seq === 'number');
  const unplaced = live.filter((reply) => typeof reply.seq !== 'number');
  // Only the mounted window (useBotMessageWindow); live replies placed inside it, or below it while following.
  const shown = thread.messages.slice(range.start, range.end);
  const fromSeq = range.start > 0 && shown.length ? shown[0].seq : -Infinity;
  const toSeq = range.following || !shown.length ? Infinity : shown[shown.length - 1].seq;
  const timeline: ({ kind: 'message'; seq: number; message: DesktopBotMessage } | { kind: 'live'; seq: number; reply: DesktopBotLive })[] = [
    ...shown.map((message) => ({ kind: 'message' as const, seq: message.seq, message })),
    ...placed.filter((reply) => reply.seq > fromSeq && reply.seq <= toSeq).map((reply) => ({ kind: 'live' as const, seq: reply.seq, reply })),
  ].sort((a, b) => a.seq - b.seq);
  const olderAbove = range.start > 0 || thread.hasMore;
  const starting = !bot.paused && live.length === 0 && (working || pending.some((message) => message.sent));
  const liveRow = (reply: DesktopBotLive) => {
    const rowStopKey = reply.laneId ?? reply.messageId;
    const isStopping = stoppingKey === rowStopKey || stoppingKey === 'all';
    return (
      <AssistantRow key={`live-${reply.messageId}`} bot={bot} projectPath={projectPath}>
        {reply.content ? <StreamingMarkdownContent content={reply.content} refLinks /> : null}
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11.5px] text-neutral-500">
          <span className="inline-flex items-center gap-1.5">
            <Loader2 size={11} className="animate-spin" />
            {reply.activeTool ? `Using ${reply.activeTool}` : reply.content ? 'Writing…' : 'Thinking…'}
            {reply.place === LOCAL_BOT_PLACE ? (
              <span className="text-neutral-600">· on {THIS_DEVICE}</span>
            ) : reply.place !== 'cloud' ? (
              <span className="text-neutral-600">· on your machine</span>
            ) : (
              <span className="text-neutral-600">· in Cloud</span>
            )}
          </span>
          <button
            type="button"
            disabled={isStopping}
            onClick={() => void handleStopReply(reply.laneId, rowStopKey)}
            title="Stop this bot reply"
            className="inline-flex h-5 items-center gap-1 rounded-full bg-red-500/12 px-2 text-[10.5px] font-medium text-red-300 ring-1 ring-red-400/25 transition-colors hover:bg-red-500/22 disabled:opacity-45"
          >
            {isStopping ? <Loader2 size={9} className="animate-spin" /> : <Square size={8} className="fill-current" />}
            {isStopping ? 'Stopping…' : 'Stop'}
          </button>
        </div>
        <BotLiveTracePill reply={reply} />
      </AssistantRow>
    );
  };
  const radarCount = radarSummary
    ? radarSummary.needsCount +
      radarSummary.readyCount +
      radarSummary.workingCount +
      (bot.role === 'primary' ? fleet.unmirroredRequests.length : 0)
    : 0;
  const radarHasNeeds = Boolean(
    radarSummary && (radarSummary.needsCount > 0 || (bot.role === 'primary' && fleet.unmirroredRequests.length > 0))
  );
  const radarHasReady = Boolean(radarSummary && radarSummary.readyCount > 0);
  const statusText = bot.paused
    ? 'Paused'
    : working
      ? live.length > 1
        ? `Working on ${live.length} replies…`
        : localActiveLanes.length > 0 && localActiveLanes[0].harness
          ? `Working via ${formatBotProviderLabel(localActiveLanes[0].harness)}…`
          : bot.waiting && !live.length ? 'Queued…' : 'Working…'
      : bot.needsYou
        ? 'Waiting on you'
        : (modelCatalog?.length || modelChoices?.length)
          ? null
          : botModelLabel(bot.model, modelChoices);

  // The bot's name, status, and actions: portaled into the shell bar's title
  // slot (between the sidebar and right shell controls), or rendered as a
  // header row atop the pane when that slot isn't mounted.
  const header = (
    <>
      <div className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden">
        <BotAvatar bot={bot} size="md" projectPath={projectPath} />
        <div className="min-w-0 flex-1 overflow-hidden">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className="min-w-0 truncate text-[13.5px] font-semibold leading-[1.25] text-[var(--text-primary)]"
              title={bot.name}
            >
              {bot.name}
            </span>
            {bot.role === 'primary' && (
              <span className="hidden shrink-0 text-[11px] text-[var(--text-muted)] sm:inline">all projects</span>
            )}
            {bot.projectPrimary && (
              <span className="shrink-0 rounded-full bg-amber-400/12 px-1.5 text-[10px] font-medium leading-[16px] text-amber-300/90 ring-1 ring-amber-400/20">
                Primary
              </span>
            )}
            {bot.trustTier && bot.trustTier !== 'full-access' && (
              <span
                title={`Trust tier: ${bot.trustTier}`}
                className="hidden shrink-0 items-center gap-1 rounded-full bg-sky-400/12 px-1.5 text-[10px] font-medium leading-[16px] text-sky-300 ring-1 ring-sky-400/20 md:inline-flex"
              >
                <Shield size={9} />
                {bot.trustTier === 'supervised' ? 'Supervised' : 'Workspace Write'}
              </span>
            )}
          </div>
          {statusText && (
            <div className="flex min-w-0 items-center gap-1.5 text-[11px] leading-[1.3] text-[var(--text-muted)]">
              {bot.paused ? (
                <Pause size={10} className="shrink-0" />
              ) : working ? (
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-400" />
              ) : bot.needsYou ? (
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
              ) : null}
              <span className="min-w-0 truncate" title={statusText}>
                {statusText}
              </span>
            </div>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
        {(working || live.length > 0) && !bot.paused && (
          <button
            type="button"
            disabled={stoppingKey !== null}
            onClick={() => void handleStopReply(live[0]?.laneId, 'all')}
            title="Stop active bot reply"
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-red-500/15 px-2 text-[11.5px] font-medium text-red-300 ring-1 ring-red-400/25 transition-colors duration-75 hover:bg-red-500/25 disabled:opacity-45"
          >
            {stoppingKey !== null ? <Loader2 size={11} className="animate-spin" /> : <Square size={9} className="fill-current" />}
            <span>Stop</span>
          </button>
        )}
        {onTogglePause && bot.paused && (
          <button
            type="button"
            disabled={pausing}
            onClick={() => void handleTogglePause()}
            title={`Resume ${bot.name}`}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md bg-emerald-500/15 px-2 text-[11.5px] font-medium text-emerald-300 ring-1 ring-emerald-400/25 transition-colors duration-75 hover:bg-emerald-500/25 disabled:opacity-45"
          >
            {pausing ? <Loader2 size={11} className="animate-spin" /> : <Play size={11} />}
            <span>Resume</span>
          </button>
        )}
        {onTogglePause && !bot.paused && (
          <button
            type="button"
            disabled={pausing}
            onClick={() => void handleTogglePause()}
            title={`Pause ${bot.name}`}
            aria-label={`Pause ${bot.name}`}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors duration-75 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-45"
          >
            {pausing ? <Loader2 size={13} className="animate-spin" /> : <Pause size={13} />}
          </button>
        )}
        <button
          type="button"
          onClick={() => setRoutinesOpen(true)}
          title={`Routines & run history for ${bot.name}`}
          aria-label={`Routines & run history for ${bot.name}`}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors duration-75 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <CalendarClock size={13.5} />
        </button>
        <button
          type="button"
          onClick={() => setContextOpen(true)}
          title={`Inspect context, memory & token budget for ${bot.name}`}
          aria-label={`Inspect context, memory & token budget for ${bot.name}`}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition-colors duration-75 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Brain size={13.5} />
        </button>
        {bot.project && (
          <button
            type="button"
            onClick={() => onOpenProject(bot)}
            className="inline-flex h-7 max-w-[132px] shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] text-[var(--text-secondary)] transition-colors duration-75 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            title={`${bot.project.name} — threads, notes and files`}
            aria-label={`Open ${bot.project.name} project`}
          >
            <FolderOpen size={13} className="shrink-0" />
            <span className="hidden truncate xl:inline">{bot.project.name}</span>
          </button>
        )}
        <button
          type="button"
          onClick={onToggleRadar}
          aria-pressed={radarOpen}
          title={bot.role === 'primary' ? 'Toggle Fleet Radar across all bots & projects' : `Toggle Active Work panel for ${bot.name}`}
          aria-label={bot.role === 'primary' ? 'Toggle Fleet Radar' : 'Toggle Active Work'}
          className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] transition-colors duration-75 ${
            radarOpen
              ? 'bg-[var(--bg-hover)] font-medium text-[var(--text-primary)] ring-1 ring-[var(--border-default)]'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Radar size={13} className={`shrink-0 ${radarHasNeeds ? 'text-amber-300' : radarHasReady ? 'text-emerald-300' : ''}`} />
          <span className="hidden lg:inline">{bot.role === 'primary' ? 'Fleet Radar' : 'Active Work'}</span>
          {radarCount > 0 && (
            <span
              className={`rounded-full px-1.5 text-[10.5px] font-semibold leading-[16px] tabular-nums ${
                radarHasNeeds
                  ? 'bg-amber-400/20 text-amber-200'
                  : radarHasReady
                    ? 'bg-emerald-400/20 text-emerald-200'
                    : 'bg-sky-400/20 text-sky-200'
              }`}
            >
              {radarCount}
            </span>
          )}
        </button>
        {shellSlot && <span className="ml-1.5 h-4 w-px shrink-0 bg-[var(--border-default)]" aria-hidden="true" />}
      </div>
    </>
  );
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      {shellSlot ? (
        createPortal(header, shellSlot)
      ) : (
        <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4">{header}</div>
      )}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {(activeCooldowns.length > 0 || quotaAlerts.length > 0) && (
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-amber-400/15 bg-amber-500/[0.06] px-4 py-1.5 text-[11.5px] text-amber-200">
              <AlertTriangle size={12} className="shrink-0 text-amber-300" />
              {activeCooldowns.map((cd) => (
                <span key={cd.provider}>
                  <strong>{formatBotProviderLabel(cd.provider)}</strong> cooling down ({cd.reason},{' '}
                  {formatCooldownRemaining(cd.remainingMs)} left) → cloud fallback
                </span>
              ))}
              {quotaAlerts.map((alert) => (
                <span
                  key={alert.provider}
                  className={`rounded-full px-1.5 py-px text-[10.5px] font-medium ${
                    alert.level === 'exhausted'
                      ? 'bg-red-500/20 text-red-200 ring-1 ring-red-400/30'
                      : 'bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/30'
                  }`}
                >
                  {formatBotProviderLabel(alert.provider)} quota {alert.level}
                </span>
              ))}
            </div>
          )}
          <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            className="h-full overflow-y-auto [scrollbar-gutter:stable_both-edges]"
            onScroll={(event) => {
              const element = event.currentTarget;
              stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
              onWindowScroll();
              if (stick.current) settle();
            }}
          >
            <div className="mx-auto flex w-full max-w-[776px] flex-col gap-4 px-2 pb-6 pt-5">
              {thread.messages.length === 0 && pending.length === 0 && !working && (
                <div className="mt-16 text-center text-[13px] leading-relaxed text-neutral-500">
                  Text {bot.name} like a person: send as many messages as you like.
                </div>
              )}
              {olderAbove && (
                // Earlier messages load as you scroll up; it spins only while a page loads.
                <div className="flex h-5 justify-center text-neutral-600" aria-label="Earlier messages load as you scroll up">
                  {loadingOlder && <Loader2 size={12} className="animate-spin" />}
                </div>
              )}
              {timeline.map((row) => {
                if (row.kind !== 'message') return liveRow(row.reply);
                const noticeRef = row.message.role === 'user' ? noticeRequestIdFromMessageId(row.message.id) : null;
                const resolvedOverride = !row.message.requestResolved ? localResolutionForNotice(localResolved, noticeRef) : null;
                const waitingRequest = Boolean(
                  !row.message.requestResolved &&
                    !resolvedOverride &&
                    noticeRef &&
                    openPendingRequestIds.has(`${noticeRef.kind}:${noticeRef.id}`)
                );
                return (
                  <div key={row.message.id} data-bot-row={row.message.id} className="flex flex-col">
                    <BotMessage
                      bot={rowBot}
                      projectPath={projectPath}
                      message={row.message}
                      capturedTrace={completedTraces.get(row.message.id) ?? null}
                      handlers={handlers}
                      answeredQuestions={answeredQuestions}
                      waitingRequest={waitingRequest}
                      resolvedOverride={resolvedOverride}
                      uploadStatuses={row.message.role === 'user' && row.message.files?.some((file) => file.pendingId) ? uploadStatuses : undefined}
                      onRetryAttachment={retryAttachment}
                      onReplyTo={replyToMessage}
                      onJumpTo={jumpToMessage}
                    />
                  </div>
                );
              })}
              {range.following && pending.map((message) => (
                <PersonBubble
                  key={message.id}
                  content={message.content}
                  onJumpTo={jumpToMessage}
                  files={message.files?.map((file, index) => {
                    const pendingId = message.pendingIds?.[index];
                    const liveStatus = pendingId ? uploadStatuses.get(pendingId) : undefined;
                    const status = liveStatus?.status ?? (pendingId ? 'uploading' : undefined);
                    return {
                      name: file.name,
                      size: file.size,
                      preview: file.preview,
                      ...(status === 'uploading' || status === 'failed' ? { status } : {}),
                      ...(liveStatus?.error ? { error: liveStatus.error } : {}),
                      ...(status === 'failed' && pendingId && liveStatus?.canRetry !== false
                        ? { onRetry: () => void retryAttachment(message.id, pendingId) }
                        : {}),
                    };
                  })}
                  meta={
                    message.failed ? (
                      <button type="button" className="text-red-400 hover:underline" onClick={() => void send(message.content, message.files ?? [], message.id)}>
                        {message.failed} Retry
                      </button>
                    ) : message.sent ? null : (
                      // Shown only if sending takes a moment (fades in after ~1 s).
                      <span className="bot-sending">Sending…</span>
                    )
                  }
                />
              ))}
              {range.following && unplaced.map(liveRow)}
              {range.following && starting && (
                <AssistantRow bot={bot} projectPath={projectPath}>
                  <div className="flex items-center gap-2 text-[11.5px] text-neutral-500">
                    <span className="inline-flex items-center gap-1.5">
                      <Loader2 size={11} className="animate-spin" /> Starting…
                    </span>
                    <button
                      type="button"
                      disabled={stoppingKey !== null}
                      onClick={() => void handleStopReply(undefined, 'all')}
                      title="Cancel starting reply"
                      className="inline-flex h-5 items-center gap-1 rounded-full bg-red-500/12 px-2 text-[10.5px] font-medium text-red-300 ring-1 ring-red-400/25 transition-colors hover:bg-red-500/22 disabled:opacity-45"
                    >
                      <Square size={8} className="fill-current" />
                      Stop
                    </button>
                  </div>
                </AssistantRow>
              )}
            </div>
          </div>
          {!range.following && (
            <button
              type="button"
              onClick={() => {
                stick.current = true;
                toLatest();
              }}
              className="absolute bottom-3 left-1/2 flex h-7 -translate-x-1/2 items-center gap-1.5 rounded-full bg-neutral-800/95 px-3 text-[12px] text-neutral-200 shadow-lg ring-1 ring-white/10 transition-colors duration-75 hover:bg-neutral-700"
            >
              <ArrowDown size={12} /> Latest messages
            </button>
          )}
          </div>
          <BotNeedsYouPanel
            botId={bot.id}
            requests={activeRequests}
            resolvedRequests={thread.resolvedRequests}
            latestAssistantAt={latestAssistantAt || undefined}
            handlers={userActionHandlers}
            onAnswered={() => void poll()}
            onOpenThread={onOpenThread}
          />
          <BotComposer
            draftKey={botDraftKey(bot.id)}
            botName={bot.name}
            paused={bot.paused}
            onResume={onTogglePause ? () => void handleTogglePause() : undefined}
            replyTo={replyTarget}
            onClearReply={() => setReplyTarget(null)}
            onJumpTo={jumpToMessage}
            leadingControl={
              modelCatalog?.length || modelChoices?.length ? (
                <BotModelMenu
                  model={bot.model}
                  reasoningEffort={bot.reasoningEffort}
                  choices={modelChoices ?? []}
                  catalog={modelCatalog}
                  local={local}
                  busy={working}
                  machineReplies={!forceCloud}
                  placement="up"
                  onPick={pickModel}
                />
              ) : null
            }
            onSend={(text, files) => {
              const target = replyTarget;
              setReplyTarget(null);
              void send(text, files, undefined, target);
            }}
          />
        </div>
        {radarOpen && (
          <BotWorkRadarRail
            bot={bot}
            allBots={allBots}
            allEnrichedItems={allEnrichedItems}
            fleet={fleet}
            sweepCount={sweepCount}
            projectPathOfBot={projectPathOfBot}
            soleProjectPathOfBot={soleProjectPathOfBot}
            onOpenThread={(tid) => void onOpenThread(tid)}
            onOpenBot={onOpenBot}
            onOpenProject={onOpenProjectById}
            onOpenSweep={onOpenSweep}
            onRefreshWorkspaces={onRefreshWorkspaces}
            onClose={onToggleRadar}
            recentMessages={thread.messages}
            onOpenRoutines={() => setRoutinesOpen(true)}
            onOpenContext={() => setContextOpen(true)}
            onBotsChanged={onChanged}
          />
        )}
      </div>
      {routinesOpen && (
        <BotRoutinesModal
          botId={bot.id}
          botName={bot.name}
          onClose={() => setRoutinesOpen(false)}
          onTriggered={() => {
            void poll();
            onChanged();
          }}
        />
      )}
      {contextOpen && (
        <BotContextModal
          botId={bot.id}
          botName={bot.name}
          onClose={() => setContextOpen(false)}
        />
      )}
    </div>
  );
});


/** Reply: quote this message in the composer (next to Copy, on hover). */
const ReplyMessageButton: React.FC<{ onClick: () => void; className?: string }> = ({ onClick, className }) => (
  <button
    type="button"
    className={`message-copy-btn bot-reply-btn${className ? ` ${className}` : ''}`}
    onClick={onClick}
    aria-label="Reply to this message"
    title="Reply"
  >
    <Reply size={14} />
  </button>
);

/** The message a reply answers, above its text: who wrote it and how it starts; clicking jumps to it. */
const ReplyQuoteHeader: React.FC<{ author: string; excerpt: string; seq: number; onJump?: (seq: number) => void }> = ({ author, excerpt, seq, onJump }) => (
  <button
    type="button"
    onClick={() => onJump?.(seq)}
    disabled={!onJump}
    title={onJump ? 'Show the message this replies to' : undefined}
    className="bot-reply-quote mb-1.5 flex w-full min-w-0 items-center gap-1.5 rounded-md border-l-2 border-sky-400/50 bg-white/[0.04] py-1 pl-2 pr-2.5 text-left text-[12px] leading-snug text-neutral-400 transition-colors duration-75 enabled:hover:bg-white/[0.07] enabled:hover:text-neutral-300"
  >
    <Reply size={11} className="shrink-0 text-sky-400/80" />
    <span className="shrink-0 font-medium text-neutral-300">{botReplyDisplayAuthor(author)}</span>
    <span className="min-w-0 truncate">{excerpt}</span>
  </button>
);

const PersonBubble: React.FC<{
  content: string;
  files?: BubbleFile[];
  meta?: React.ReactNode;
  copyable?: boolean;
  onReplyTo?: () => void;
  onJumpTo?: (seq: number) => void;
}> = ({ content: stored, files, meta, copyable = true, onReplyTo, onJumpTo }) => {
  // A reply to an earlier message: its quote line is drawn as a compact header.
  const quote = parseBotReplyQuote(stored);
  const content = quote ? quote.text : stored;
  const answer = /^> \*\*Answering:\*\* (.+)\n\n([\s\S]+)$/.exec(content);
  const images = files?.filter((file) => file.preview) ?? [];
  const others = files?.filter((file) => !file.preview) ?? [];
  return (
    <div className="flex flex-col items-end gap-1">
      {images.length > 0 && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
          {images.map((file, index) => (
            <div key={`${file.name}-${index}`} className="flex flex-col items-end gap-1">
              <div
                className={`relative inline-block overflow-hidden rounded-xl ring-1 ${
                  file.status === 'failed' ? 'ring-red-400/55' : 'ring-white/[0.08]'
                }`}
              >
                <img
                  src={file.preview}
                  alt={file.name}
                  title={file.status === 'failed' && file.error ? `${file.name} — ${file.error}` : file.name}
                  onClick={handleLightboxImageClick}
                  className="block max-h-[180px] max-w-[260px] cursor-zoom-in object-cover"
                />
                {file.status === 'uploading' && (
                  <span
                    className="pointer-events-none absolute bottom-1.5 right-1.5 inline-flex items-center gap-1 rounded-full bg-black/75 px-2 py-0.5 text-[10.5px] font-medium text-neutral-200 ring-1 ring-white/15 backdrop-blur-sm"
                    aria-label={`Uploading ${file.name}`}
                  >
                    <Loader2 size={10} className="animate-spin text-sky-400" />
                    Uploading
                  </span>
                )}
                {file.status === 'failed' && (
                  <div className="absolute inset-x-1.5 bottom-1.5 flex items-center justify-between gap-2 rounded-lg bg-black/85 px-2 py-1 text-[11px] text-red-300 ring-1 ring-red-400/35 backdrop-blur-sm">
                    <span className="inline-flex min-w-0 items-center gap-1 truncate" title={file.error || 'Upload failed'}>
                      <AlertCircle size={11} className="shrink-0 text-red-400" />
                      <span className="truncate">Upload failed</span>
                    </span>
                    {file.onRetry && (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          file.onRetry?.();
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded bg-white/15 px-1.5 py-0.5 text-[10.5px] font-medium text-neutral-100 transition-colors hover:bg-white/25"
                      >
                        <RotateCw size={10} />
                        Retry
                      </button>
                    )}
                  </div>
                )}
              </div>
              {file.status === 'failed' && file.error && file.error !== 'Upload failed' && file.error !== 'Upload failed.' && (
                <span className="max-w-[260px] truncate pr-0.5 text-[11px] text-red-300/90" title={file.error}>
                  {file.error}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
          {others.map((file, index) => (
            <div key={`${file.name}-${index}`} className="flex flex-col items-end gap-0.5">
              <span
                className={`inline-flex max-w-[300px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] ring-1 ${
                  file.status === 'failed'
                    ? 'bg-red-500/[0.08] text-red-200 ring-red-400/35'
                    : 'bg-white/[0.06] text-neutral-300 ring-white/[0.08]'
                }`}
                title={file.status === 'failed' && file.error ? `${file.name} — ${file.error}` : file.name}
              >
                {file.status === 'failed' ? (
                  <AlertCircle size={12} className="shrink-0 text-red-400" />
                ) : (
                  <Paperclip size={12} className="shrink-0 text-neutral-500" />
                )}
                <span className="truncate">{file.name}</span>
                {file.size ? <span className="shrink-0 text-neutral-500">{formatFileSize(file.size)}</span> : null}
                {file.status === 'uploading' && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-neutral-400" aria-label={`Uploading ${file.name}`}>
                    <Loader2 size={10} className="animate-spin text-sky-400" />
                    Uploading
                  </span>
                )}
                {file.status === 'failed' && (
                  <>
                    <span className="shrink-0 text-[11px] text-red-300">Failed</span>
                    {file.onRetry && (
                      <button
                        type="button"
                        onClick={() => file.onRetry?.()}
                        className="inline-flex shrink-0 items-center gap-1 rounded bg-white/10 px-1.5 py-0.5 text-[10.5px] font-medium text-neutral-100 transition-colors hover:bg-white/20"
                      >
                        <RotateCw size={10} />
                        Retry
                      </button>
                    )}
                  </>
                )}
              </span>
              {file.status === 'failed' && file.error && file.error !== 'Upload failed' && file.error !== 'Upload failed.' && (
                <span className="max-w-[300px] truncate pr-0.5 text-[11px] text-red-300/90" title={file.error}>
                  {file.error}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {(content.trim() !== '' || quote) && (
        <div className={`bot-msg user relative max-w-[85%]${quote ? ' min-w-[220px]' : ''}`}>
          <div className="whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-white/[0.08] px-3.5 py-2 text-[13.5px] leading-relaxed text-neutral-100">
            {quote && <ReplyQuoteHeader author={quote.author} excerpt={quote.excerpt} seq={quote.seq} onJump={onJumpTo} />}
            {answer ? (
              <>
                <span className="mb-1 block border-l-2 border-sky-400/50 pl-2 text-[12px] text-neutral-400">{answer[1]}</span>
                {answer[2]}
              </>
            ) : (
              content
            )}
          </div>
          {copyable && <CopyMessageButton text={copyText(content, files)} />}
          {onReplyTo && <ReplyMessageButton onClick={onReplyTo} />}
        </div>
      )}
      {meta && <span className="pr-1 text-[11px] text-neutral-500">{meta}</span>}
    </div>
  );
};

const AssistantRow: React.FC<{ bot: DesktopBot; projectPath?: string | null; children: React.ReactNode; copy?: string; onReplyTo?: () => void }> = ({
  bot,
  projectPath,
  children,
  copy,
  onReplyTo,
}) => (
  <div className="bot-msg agent flex items-start gap-2.5">
    <BotAvatar bot={bot} projectPath={projectPath} />
    <div className="min-w-0 flex-1 text-[13.5px] leading-relaxed text-[var(--text-primary)]">
      {children}
      {copy && (
        <div className="bot-msg-actions">
          <CopyMessageButton text={copy} />
          {onReplyTo && <ReplyMessageButton onClick={onReplyTo} />}
        </div>
      )}
    </div>
  </div>
);

const INBOX_ICON = { routine: CalendarClock, task: ListChecks, bot: Bot, agent: Mail } as const;

const BotMessage: React.FC<{
  bot: DesktopBot;
  projectPath?: string | null;
  message: DesktopBotMessage;
  capturedTrace?: import('../bots').BotReplyTrace | null;
  handlers: BotActionHandlers;
  answeredQuestions: ReadonlyMap<string, string>;
  waitingRequest?: boolean;
  resolvedOverride?: DesktopBotRequestResolution | null;
  uploadStatuses?: ReadonlyMap<string, BotAttachmentUploadStatus>;
  onRetryAttachment?: (messageId: string, pendingId: string) => void;
  /** Reply to this message (the composer quotes it); stable across redraws. */
  onReplyTo?: (message: DesktopBotMessage) => void;
  /** A reply quote was clicked: show the message it answers. */
  onJumpTo?: (seq: number) => void;
}> = React.memo(({ bot, projectPath, message, capturedTrace, handlers, answeredQuestions, waitingRequest, resolvedOverride, uploadStatuses, onRetryAttachment, onReplyTo, onJumpTo }) => {
  const [expanded, setExpanded] = useState(false);
  const files = useMessageFiles(message.files);
  const replyTo = onReplyTo ? () => onReplyTo(message) : undefined;
  if (message.role === 'assistant') {
    const via = message.authorLabel?.startsWith('via ') ? message.authorLabel : null;
    const trace = resolveMessageTrace(message, capturedTrace);
    // Files it attached show under the text (a path it names would show twice).
    const showsFiles = files.length > 0 || Boolean(message.cards?.some((card) => card.component === 'asset-gallery'));
    return (
      <AssistantRow bot={bot} projectPath={projectPath} copy={copyText(message.content, message.files)} onReplyTo={replyTo}>
        <MarkdownContent content={message.content} pathPreviews={!showsFiles} refLinks />
        <BotFileGallery files={files} />
        {message.cards?.length ? <BotCards cards={message.cards} handlers={handlers} answeredQuestions={answeredQuestions} messageId={message.id} /> : null}
        {trace ? <BotExecutionTracePill trace={trace} viaLabel={via} /> : via ? <div className="mt-1 text-[11px] text-neutral-600">{via}</div> : null}
      </AssistantRow>
    );
  }
  const source = botInboxSource(message.authorLabel);
  if (source === 'person') {
    return (
      <PersonBubble
        content={message.content}
        files={withSentPreviews(message.id, personFiles(message.id, message.files, files, uploadStatuses, onRetryAttachment))}
        onReplyTo={replyTo}
        onJumpTo={onJumpTo}
      />
    );
  }
  const Icon = INBOX_ICON[source];
  // A task report carries its thread and change: open or ship them from here.
  const actions = source === 'task' ? taskReportActions(message.content) : [];
  const resolved = message.requestResolved ?? resolvedOverride ?? null;
  const needsPerson = source === 'task' ? parseNeedsPersonNotice(message.content) : null;
  if (resolved) {
    const dismissed = resolved.op === 'dismiss';
    const summary = needsPerson?.summary ?? taskReportBody(message.content);
    const fullText = taskReportBody(message.content);
    const expandable = expanded || summary.length > 160 || fullText !== summary;
    return (
      <div
        className={`bot-msg inbox mx-auto w-full max-w-[92%] rounded-xl border px-3 py-2 text-[12.5px] ${
          dismissed
            ? 'border-white/[0.07] bg-white/[0.02]'
            : 'border-emerald-400/25 bg-emerald-400/[0.045]'
        }`}
      >
        {replyTo && <ReplyMessageButton onClick={replyTo} />}
        <div className="flex items-center gap-1.5 text-neutral-400">
          {dismissed ? (
            <X size={12} className="shrink-0 text-neutral-400" />
          ) : (
            <CheckCircle2 size={12} className="shrink-0 text-emerald-400" />
          )}
          <span className="truncate font-medium text-neutral-200">{message.authorLabel}</span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[10.5px] text-neutral-500">
            <span>{relativeBotTime(message.createdAt)}</span>
          </span>
        </div>
        <div
          className={`mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] ${
            dismissed ? 'text-neutral-400' : 'text-emerald-300'
          }`}
        >
          <span className="inline-flex items-center gap-1 font-medium">
            {!dismissed && <Check size={11} className="shrink-0" />}
            {requestResolutionLabel(resolved)}
          </span>
          <span className="text-[10.5px] text-neutral-500">
            · {requestResolutionActor(resolved)} · {relativeBotTime(resolved.at)}
          </span>
        </div>
        <div className={`mt-1 whitespace-pre-wrap text-neutral-400/85 ${expanded ? '' : 'line-clamp-2'}`}>
          {expanded ? fullText : summary}
        </div>
        {expandable && (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="mt-1 inline-flex items-center gap-0.5 text-[11px] text-neutral-500 hover:text-neutral-300"
          >
            {expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            {expanded ? 'Less' : 'Details'}
          </button>
        )}
        {actions.length > 0 && <BotActionsRow actions={actions} handlers={handlers} />}
      </div>
    );
  }
  const activeWaiting = Boolean(needsPerson && waitingRequest);
  const bodyText = activeWaiting && !expanded ? needsPerson!.summary : source === 'task' ? taskReportBody(message.content) : message.content;
  const fullText = source === 'task' ? taskReportBody(message.content) : message.content;
  const canExpand = activeWaiting && fullText !== needsPerson!.summary;
  return (
    <div
      className={`bot-msg inbox mx-auto w-full max-w-[92%] rounded-xl border px-3 py-2 text-[12.5px] ${
        activeWaiting
          ? 'border-amber-400/35 bg-amber-400/[0.06]'
          : 'border-white/[0.07] bg-white/[0.025]'
      }`}
    >
      {replyTo && <ReplyMessageButton onClick={replyTo} />}
      <div className="flex items-center gap-1.5 text-neutral-400">
        {activeWaiting ? <Hand size={12} className="shrink-0 text-amber-300" /> : <Icon size={12} />}
        <span className="truncate font-medium text-neutral-300">{message.authorLabel}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[10.5px] text-neutral-600">
          {activeWaiting ? (
            <>
              <span className="font-medium text-amber-300">Waiting on you</span>
              <span aria-hidden="true">·</span>
            </>
          ) : message.silentRead ? (
            <>
              <span
                className="inline-flex items-center gap-0.5 text-neutral-500"
                title={message.silentRead.reason ? `Read without replying: ${message.silentRead.reason}` : 'Read without replying'}
              >
                <Check size={10} />
                Read
              </span>
              <span aria-hidden="true">·</span>
            </>
          ) : null}
          <span>{relativeBotTime(message.createdAt)}</span>
        </span>
      </div>
      <div className={`mt-1 whitespace-pre-wrap text-neutral-400 ${expanded ? '' : 'line-clamp-4'}`}>{bodyText}</div>
      {canExpand && (
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="mt-1 inline-flex items-center gap-0.5 text-[11px] text-neutral-500 hover:text-neutral-300"
        >
          {expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
          {expanded ? 'Less' : 'Details'}
        </button>
      )}
      {actions.length > 0 && <BotActionsRow actions={actions} handlers={handlers} />}
    </div>
  );
});

/** The person's files with thumbnail, background upload badge, and retry action when failed on this computer. */
const personFiles = (
  messageId: string,
  stored: DesktopBotMessage['files'],
  shown: ReturnType<typeof useMessageFiles>,
  uploadStatuses?: ReadonlyMap<string, BotAttachmentUploadStatus>,
  onRetryAttachment?: (messageId: string, pendingId: string) => void
): BubbleFile[] | undefined =>
  stored?.map((file, index) => {
    const loaded = shown[index];
    const live = file.pendingId ? uploadStatuses?.get(file.pendingId) : undefined;
    const contentType = loaded?.contentType ?? live?.contentType ?? file.contentType ?? '';
    const image = /^image\/(png|jpe?g|gif|webp)$/i.test(contentType);
    const localPath = loaded?.path ?? live?.localPath;
    const preview = image ? loaded?.url ?? (localPath ? localMediaSrc(localPath, []) : undefined) : undefined;
    const status = live ? live.status : file.assetId ? 'ready' : file.status;
    const error = live?.error ?? file.error;
    const canRetry = Boolean(status === 'failed' && file.pendingId && live?.localPath && live?.canRetry !== false && onRetryAttachment);
    return {
      name: file.name,
      ...(file.size ? { size: file.size } : {}),
      ...(preview ? { preview } : {}),
      ...(status === 'uploading' || status === 'failed' ? { status } : {}),
      ...(error ? { error } : {}),
      ...(canRetry ? { onRetry: () => onRetryAttachment!(messageId, file.pendingId!) } : {}),
    };
  });

/** Always open: messages queue while the bot works, like texting a person. */
const BOT_ATTACHMENTS_MAX = 10;

const supportsFieldSizing = () =>
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');

/** A file from the clipboard or a transient drop with no lasting path on disk: saved to a temp file first (bots:saveAttachment). */
const PREVIEW_TYPES = /^image\/(png|jpeg|gif|webp)$/;

const fileToAttachment = async (file: File): Promise<BotAttachmentFile | null> => {
  const filePath = window.orion?.getPathForFile?.(file) ?? '';
  // A blob: URL thumbnail, released when the file is removed (or its sent message is forgotten).
  const withPreview = (attachment: BotAttachmentFile): BotAttachmentFile =>
    PREVIEW_TYPES.test(file.type) ? { ...attachment, preview: URL.createObjectURL(file) } : attachment;
  if (filePath && !isEphemeralDropPath(filePath)) return withPreview({ path: filePath, name: file.name || 'file', size: file.size });
  const buffer = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let index = 0; index < buffer.length; index += 0x8000) binary += String.fromCharCode(...buffer.subarray(index, index + 0x8000));
  const extension = file.type.startsWith('image/') ? `.${file.type.slice('image/'.length).replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '')}` : '';
  const result = await window.orion?.saveBotAttachment?.({ name: file.name || `pasted${extension}`, data: btoa(binary) });
  return result?.ok && result.file ? withPreview(result.file) : null;
};

/** Always open: messages queue while the bot works, like texting a person. Files attach by button, paste or drop. */
const BotComposer: React.FC<{
  draftKey: string;
  botName: string;
  paused: boolean;
  onResume?: () => void;
  /** The message this one replies to: quoted above the box until sent or dismissed. */
  replyTo?: BotReplyTarget | null;
  onClearReply?: () => void;
  onJumpTo?: (seq: number) => void;
  /** Optional control placed on the left side of the composer toolbar (e.g. model picker). */
  leadingControl?: React.ReactNode;
  onSend: (text: string, files: BotAttachmentFile[]) => void;
}> = ({ draftKey, botName, paused, onResume, replyTo = null, onClearReply, onJumpTo, leadingControl, onSend }) => {
  // The unsent draft (text and files) comes back after switching bots, tabs or threads, and after a restart.
  const [initialDraft] = useState(() => loadBotDraft(draftKey));
  const [text, setText] = useState(initialDraft.text);
  const [files, setFiles] = useState<BotAttachmentFile[]>(initialDraft.files);
  const draftSaver = useBotDraftSaver(draftKey);
  useEffect(() => draftSaver.save(text, files), [draftSaver, text, files]);
  const [dragging, setDragging] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const scrollTimerRef = useRef<number | null>(null);
  const pinScrollFrameRef = useRef<number | null>(null);
  const pinToBottomPendingRef = useRef(false);
  const atBottomRef = useRef(true);
  const mountedSyncPinRef = useRef(true);
  const cancelPendingPin = () => {
    pinToBottomPendingRef.current = false;
    if (pinScrollFrameRef.current !== null) {
      cancelAnimationFrame(pinScrollFrameRef.current);
      pinScrollFrameRef.current = null;
    }
  };
  // Reply picked on a message: type the answer straight away.
  const replyKey = replyTo ? `${replyTo.id}:${replyTo.seq}` : '';
  useEffect(() => {
    if (!replyKey) return;
    const element = ref.current;
    if (!element) return;
    element.focus();
    const end = element.value.length;
    element.setSelectionRange(end, end);
  }, [replyKey]);
  useEffect(
    () => () => {
      if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
      cancelPendingPin();
    },
    []
  );
  const handleScroll = (event: React.UIEvent<HTMLTextAreaElement>) => {
    const element = event.currentTarget;
    if (!pinToBottomPendingRef.current) {
      atBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 2;
    }
    setScrolling(true);
    if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = window.setTimeout(() => {
      scrollTimerRef.current = null;
      setScrolling(false);
    }, 900);
  };
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const immediate = mountedSyncPinRef.current;
    mountedSyncPinRef.current = false;
    const stickToBottom =
      atBottomRef.current &&
      (immediate || document.activeElement !== element || element.selectionEnd === element.value.length);
    if (supportsFieldSizing()) {
      cancelPendingPin();
      if (!element.value) {
        atBottomRef.current = true;
        return;
      }
      if (!stickToBottom) return;
      if (immediate) {
        const scrollHeight = element.scrollHeight;
        if (scrollHeight > element.clientHeight) {
          element.scrollTop = scrollHeight;
        }
        atBottomRef.current = true;
        return;
      }
      pinToBottomPendingRef.current = true;
      pinScrollFrameRef.current = requestAnimationFrame(() => {
        pinScrollFrameRef.current = null;
        const pending = pinToBottomPendingRef.current;
        pinToBottomPendingRef.current = false;
        if (ref.current !== element || (!atBottomRef.current && !pending)) return;
        const scrollHeight = element.scrollHeight;
        if (scrollHeight > element.clientHeight) {
          element.scrollTop = scrollHeight;
          atBottomRef.current = true;
        }
      });
      return;
    }
    const prevScrollTop = element.scrollTop;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
    if (element.scrollHeight > element.clientHeight) {
      element.scrollTop = stickToBottom ? element.scrollHeight : prevScrollTop;
    }
    atBottomRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 2;
  }, [text]);
  // Thumbnails still in the box when it goes away are released (sent ones belong to their message).
  const filesRef = useRef(files);
  filesRef.current = files;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      filesRef.current.forEach((file) => releasePreview(file.preview));
    };
  }, []);
  const add = (next: BotAttachmentFile[]) => {
    setAttachError(null);
    const merged = [...filesRef.current];
    for (const file of next) {
      if (merged.some((item) => item.path === file.path) || merged.length >= BOT_ATTACHMENTS_MAX) releasePreview(file.preview);
      else merged.push(file);
    }
    if (filesRef.current.length + next.length > BOT_ATTACHMENTS_MAX) setAttachError(`Up to ${BOT_ATTACHMENTS_MAX} files per message.`);
    filesRef.current = merged;
    setFiles(merged);
  };
  const remove = (file: BotAttachmentFile) => {
    releasePreview(file.preview);
    filesRef.current = filesRef.current.filter((item) => item.path !== file.path);
    setFiles(filesRef.current);
  };
  const addFiles = async (list: FileList | File[]) => {
    const picked = await Promise.all([...list].map((file) => fileToAttachment(file).catch(() => null)));
    const ok = picked.filter((file): file is BotAttachmentFile => Boolean(file));
    if (!mountedRef.current) {
      // Composer unmounted while staging (e.g. switched bots): release transient
      // previews and save the files into the original bot's draft.
      ok.forEach((file) => releasePreview(file.preview));
      appendBotDraftFiles(draftKey, ok, BOT_ATTACHMENTS_MAX);
      return;
    }
    if (ok.length < picked.length) setAttachError('Some files couldn’t be attached.');
    add(ok);
  };
  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  useEffect(
    () =>
      registerBotFileDropHandler({
        botName,
        onDrop: (dropped) => void addFilesRef.current(dropped),
      }),
    [botName]
  );
  useEffect(() => {
    if (!dragging) return undefined;
    const clear = () => setDragging(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') clear();
    };
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    window.addEventListener('drop', clear, true);
    window.addEventListener('pointermove', clear, true);
    window.addEventListener('mousedown', clear, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('dragend', clear);
      window.removeEventListener('blur', clear);
      window.removeEventListener('drop', clear, true);
      window.removeEventListener('pointermove', clear, true);
      window.removeEventListener('mousedown', clear, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [dragging]);
  const pick = async () => {
    const result = await window.orion?.pickBotAttachments?.();
    if (!result) return;
    if (!mountedRef.current) {
      if (result.ok && result.files?.length) {
        result.files.forEach((file) => releasePreview(file.preview));
        appendBotDraftFiles(draftKey, result.files, BOT_ATTACHMENTS_MAX);
      }
      return;
    }
    if (!result.ok) {
      setAttachError(result.error ?? 'Couldn’t attach those files.');
      return;
    }
    add(result.files ?? []);
    ref.current?.focus();
  };
  const submit = () => {
    if (!text.trim() && !files.length) return;
    onSend(text, files);
    setText('');
    filesRef.current = [];
    setFiles([]);
    setAttachError(null);
    ref.current?.focus();
  };
  return (
    <div className="shrink-0 px-4 pb-4 pt-2">
      <div className="mx-auto w-full max-w-[760px]">
        {paused && (
          <div className="mb-1.5 flex items-center justify-center gap-2 text-[11.5px] text-[var(--text-muted)]">
            <span>{botName} is paused: messages wait until you resume it.</span>
            {onResume && (
              <button
                type="button"
                onClick={onResume}
                className="rounded-md bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300 ring-1 ring-emerald-400/25 hover:bg-emerald-500/25"
              >
                Resume
              </button>
            )}
          </div>
        )}
        <div
          className={`composer-shell bot-composer${dragging ? ' is-dragging' : ''}`}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
          }}
          onDrop={(event) => {
            setDragging(false);
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            void addFiles(event.dataTransfer.files);
          }}
        >
          {replyTo && (
            <div className="bot-reply-preview flex items-start gap-2 px-3 pb-0.5 pt-2.5">
              <Reply size={13} className="mt-[3px] shrink-0 text-sky-400/90" />
              <button
                type="button"
                onClick={() => onJumpTo?.(replyTo.seq)}
                title="Show the message you're replying to"
                className="min-w-0 flex-1 rounded-md border-l-2 border-sky-400/50 bg-white/[0.04] py-1 pl-2 pr-2 text-left transition-colors duration-75 hover:bg-white/[0.07]"
              >
                <span className="block text-[11.5px] font-medium leading-snug text-[var(--text-secondary)]">
                  Replying to {replyTo.author === 'my message' ? 'your message' : replyTo.author}
                  {replyTo.when ? <span className="font-normal text-[var(--text-muted)]"> · {replyTo.when}</span> : null}
                </span>
                <span className="line-clamp-2 block text-[12px] leading-snug text-[var(--text-muted)]">{replyTo.excerpt}</span>
              </button>
              <button
                type="button"
                aria-label="Don't reply to this message"
                title="Cancel reply (Esc)"
                onClick={() => {
                  onClearReply?.();
                  ref.current?.focus();
                }}
                className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors duration-75 hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X size={13} />
              </button>
            </div>
          )}
          {files.length > 0 && (
            <div className="composer-attachments items-end">
              {files.map((file) =>
                file.preview ? (
                  <span key={file.path} className="group relative h-16 w-16 shrink-0 overflow-hidden rounded-lg border border-[var(--border-default)]" title={`${file.name} · ${formatFileSize(file.size)}`}>
                    <img src={file.preview} alt={file.name} onClick={handleLightboxImageClick} className="h-full w-full cursor-zoom-in object-cover" />
                    <button
                      type="button"
                      aria-label={`Remove ${file.name}`}
                      onClick={() => remove(file)}
                      className="absolute right-1 top-1 inline-flex h-5 w-5 items-center justify-center rounded-full bg-black/70 text-neutral-200 opacity-0 transition-opacity hover:bg-black/90 focus-visible:opacity-100 group-hover:opacity-100"
                    >
                      <X size={11} />
                    </button>
                  </span>
                ) : (
                  <span key={file.path} className="inline-flex max-w-[240px] items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] py-1 pl-2.5 pr-1 text-[12px] text-[var(--text-primary)]">
                    <Paperclip size={12} className="shrink-0 text-[var(--text-muted)]" />
                    <span className="truncate">{file.name}</span>
                    <span className="shrink-0 text-[var(--text-muted)]">{formatFileSize(file.size)}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${file.name}`}
                      onClick={() => remove(file)}
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X size={11} />
                    </button>
                  </span>
                )
              )}
            </div>
          )}
          <textarea
            ref={ref}
            value={text}
            rows={2}
            placeholder={replyTo ? `Reply to ${replyTo.author === 'my message' ? 'your message' : replyTo.author}` : `Message ${botName}`}
            onChange={(event) => setText(event.target.value)}
            onScroll={handleScroll}
            onWheel={(event) => {
              if (event.deltaY < 0) cancelPendingPin();
            }}
            onPointerDown={cancelPendingPin}
            onPaste={(event) => {
              if (!event.clipboardData.files.length) return;
              event.preventDefault();
              void addFiles(event.clipboardData.files);
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
                cancelPendingPin();
              }
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              } else if (event.key === 'Escape' && replyTo && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                onClearReply?.();
              }
            }}
            className={`chat-input min-h-[52px]${scrolling ? ' is-scrolling' : ''}`}
          />
          <div className="composer-controls">
            {leadingControl}
            <button
              type="button"
              aria-label="Attach files"
              title="Attach files (or paste, or drop them here)"
              onClick={() => void pick()}
              className="attachment-trigger ml-auto"
            >
              <Paperclip size={15} />
            </button>
            <button
              type="button"
              aria-label="Send"
              title="Send"
              onClick={submit}
              disabled={!text.trim() && !files.length}
              className="send-button"
            >
              <ArrowUp size={16} strokeWidth={2.5} />
            </button>
          </div>
        </div>
        {attachError && <div className="mt-1 px-1 text-[11.5px] text-[var(--danger)]">{attachError}</div>}
      </div>
    </div>
  );
};
