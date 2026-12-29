import type {
  BotAttachmentFile,
  BotModelChoice,
  BotProject,
  BotProjectTarget,
  DesktopBot,
  DesktopBotThread,
  DurangoBotProviderId,
} from '../bots';
import type { BotReplyTarget } from '../botReplyQuote';
import { botResolvedRequests, botSentAnswers } from '../botThreadRequests';
import type { CommandCenterProject } from '../commandCenter';

export const LIST_POLL_MS = 5_000;
export const THREAD_POLL_ACTIVE_MS = 1_200;
export const THREAD_POLL_IDLE_MS = 4_000;

export type Outgoing = {
  id: string;
  content: string;
  files?: BotAttachmentFile[];
  pendingIds?: string[];
  failed?: string;
  sent?: boolean;
};

export type BubbleFile = {
  name: string;
  size?: number;
  preview?: string;
  status?: 'uploading' | 'ready' | 'failed';
  error?: string;
  onRetry?: () => void;
};

/** Thumbnails of images you sent, by message id, so the stored message keeps them (this session only). */
const SENT_PREVIEWS_MAX = 40;
export const sentPreviews = new Map<string, { name: string; preview: string }[]>();
export const releasePreview = (preview: string | undefined) => {
  if (preview?.startsWith('blob:')) URL.revokeObjectURL(preview);
};
export const rememberSentPreviews = (messageId: string, files: BotAttachmentFile[]) => {
  const previews = files.flatMap((file) => (file.preview ? [{ name: file.name, preview: file.preview }] : []));
  if (!previews.length) return;
  // A retry sends the same files: release only thumbnails it no longer has.
  sentPreviews.get(messageId)?.forEach((item) => previews.some((next) => next.preview === item.preview) || releasePreview(item.preview));
  sentPreviews.delete(messageId);
  sentPreviews.set(messageId, previews);
  while (sentPreviews.size > SENT_PREVIEWS_MAX) {
    const [oldest] = sentPreviews.keys();
    sentPreviews.get(oldest)?.forEach((item) => releasePreview(item.preview));
    sentPreviews.delete(oldest);
  }
};
/** A stored message's files with the thumbnails sent from here, matched by name in order. */
export const withSentPreviews = (messageId: string, files: BubbleFile[] | undefined): BubbleFile[] | undefined => {
  const previews = sentPreviews.get(messageId);
  if (!files?.length || !previews?.length) return files;
  const left = [...previews];
  return files.map((file) => {
    const index = left.findIndex((item) => item.name === file.name);
    if (index < 0) return file;
    const [match] = left.splice(index, 1);
    return file.preview ? file : { ...file, preview: match.preview };
  });
};
/** What Copy puts on the clipboard: the text, then the names of the files sent with it. */
export const copyText = (content: string, files?: { name: string }[]) =>
  [content.trim(), files?.length ? `Attached: ${files.map((file) => file.name).join(', ')}` : ''].filter(Boolean).join('\n\n');

// The last data the Bots view showed, kept while the app runs: switching to
// the Code tab unmounts the view, and coming back shows this at once while a
// fresh load runs in the background (instead of "Loading bots…").
export type BotListCache = {
  /** Whose (BotsListResult.account). */
  account: string | null;
  bots: DesktopBot[];
  projectOrder: string[];
  projectKeys: Record<string, string>;
  allowed: boolean;
  mode: 'local' | 'durango' | null;
  cloudOnly: boolean;
  /** The recommended models a bot can be set to (null: an older Durango, no picker). */
  modelChoices: BotModelChoice[] | null;
  /** The full searchable catalog (recommended + cloud catalog + local Claude models). */
  modelCatalog: BotModelChoice[] | null;
  /** Whether Claude Code is available to answer bot replies on this machine. */
  claudeAvailable: boolean;
  /** Whether any enabled local harness (Claude Code, Codex, Antigravity, Grok, Muse) is available here. */
  localHarnessAvailable?: boolean;
  /** Local harnesses currently installed and available on this machine. */
  availableProviders?: DurangoBotProviderId[];
};

export const botCacheState: { list: BotListCache | null; generation: number } = {
  list: null,
  generation: 0,
};

class BoundedLruMap<K, V> extends Map<K, V> {
  private readonly maxEntries: number;
  constructor(maxEntries: number) {
    super();
    this.maxEntries = maxEntries;
  }
  override get(key: K): V | undefined {
    if (!super.has(key)) return undefined;
    const value = super.get(key) as V;
    if (this.size > 1) {
      super.delete(key);
      super.set(key, value);
    }
    return value;
  }
  override set(key: K, value: V): this {
    if (super.has(key)) super.delete(key);
    super.set(key, value);
    while (this.size > this.maxEntries) {
      const oldest = this.keys().next();
      if (oldest.done) break;
      super.delete(oldest.value);
    }
    return this;
  }
}

const BOT_THREAD_CACHE_MAX = 30;
const BOT_THREAD_EPOCHS_MAX = 200;
const BOT_PROJECT_CACHE_MAX = 50;
const BOT_REPLY_TARGETS_MAX = 100;

export const botThreadCache: Map<string, DesktopBotThread> = new BoundedLruMap<string, DesktopBotThread>(BOT_THREAD_CACHE_MAX);
export const botThreadEpochs: Map<string, number> = new BoundedLruMap<string, number>(BOT_THREAD_EPOCHS_MAX);
export const botProjectCache: Map<string, BotProject | null> = new BoundedLruMap<string, BotProject | null>(BOT_PROJECT_CACHE_MAX);
/** The message each bot's next message replies to (Reply on a message), while the app runs. */
export const botReplyTargets: Map<string, BotReplyTarget> = new BoundedLruMap<string, BotReplyTarget>(BOT_REPLY_TARGETS_MAX);

export const bumpBotThreadEpoch = (botId: string) => {
  const next = (botThreadEpochs.get(botId) ?? 0) + 1;
  botThreadEpochs.set(botId, next);
  return next;
};

export const clearBotCaches = () => {
  botCacheState.generation += 1;
  botCacheState.list = null;
  // Answers sent from the old account's bot chats don't apply to the next one.
  botSentAnswers.clear();
  botResolvedRequests.clear();
  botThreadCache.clear();
  botThreadEpochs.clear();
  botProjectCache.clear();
};

export const projectCacheKey = (target: BotProjectTarget) => target.botId ?? `project:${target.projectId}`;

export const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent);
export const THIS_DEVICE = isMac ? 'this Mac' : 'this computer';

export const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

export type FaceBot = Pick<DesktopBot, 'emoji' | 'name' | 'role'> & {
  id?: string;
  project?: { key: string } | null;
  faceSeed?: string;
};

/** A row of the projects window: alias to CommandCenterProject. */
export type ProjectEntry = CommandCenterProject;

/** A project group in the Bots sidebar (expandable menu of bots under a project). */
export type SidebarProjectGroup = {
  /** Unique collapse key (the project key). */
  groupKey: string;
  name: string;
  /** Store project id when open on this computer, else null. */
  projectId: string | null;
  path: string | null;
  repoId: string | null;
  bots: DesktopBot[];
  latestActivityAt: number;
  earliestCreatedAt: number;
};

export type SidebarDragMeta =
  | { kind: 'project'; group: SidebarProjectGroup; expanded: boolean }
  | { kind: 'bot'; bot: DesktopBot; projectKey: string; projectPath: string | null };

/** A project option selectable inside the New Bot modal. */
export type NewBotProjectOption = {
  /** Store project id when open on this computer, else null. */
  projectId: string | null;
  key: string | null;
  name: string;
  path: string | null;
  repoId: string | null;
  existingNames: string[];
};

/** State for opening the Bot modal in create mode (pre-associated with a project, or projectless) or edit mode. */
export type BotModalState =
  | { mode: 'create'; project: NewBotProjectOption | null }
  | { mode: 'edit'; bot: DesktopBot; projectPath: string | null; isSoleProjectBot: boolean };

/** Curated icon choices for the bot icon picker (1–2 code points each so every client renders them identically). */
export const BOT_ICON_OPTIONS = [
  '🤖',
  '🧭',
  '💼',
  '📬',
  '📈',
  '🔎',
  '🗞️',
  '🛠️',
  '🎯',
  '🧠',
  '⚡',
  '🚀',
  '🎨',
  '📝',
  '🔒',
  '🧪',
  '📣',
  '💡',
  '🌐',
] as const;

export const suggestProjectBotName = (projectName: string, existingNames: readonly string[]): string => {
  const base = projectName.replace(/\s+/g, ' ').trim().slice(0, 40) || 'Project';
  const taken = new Set(existingNames.map((name) => name.replace(/\s+/g, ' ').trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let index = 2; index < 1_000; index += 1) {
    const suffix = ` ${index}`;
    const candidate = `${base.slice(0, Math.max(1, 40 - suffix.length)).trimEnd()}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return base;
};

export const projectOptionId = (project: NewBotProjectOption): string =>
  project.projectId ? `local:${project.projectId}` : `remote:${project.key ?? project.repoId ?? project.name}`;

/**
 * Selector matching open popovers/menus/dialogs in the thread view, so Esc
 * closes them first instead of jumping back to the project page.
 */
export const THREAD_VIEW_OPEN_MENUS = [
  '[role="dialog"]',
  '[aria-modal="true"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[aria-haspopup][aria-expanded="true"]',
  '[class*="popover"]',
  '.model-trigger-chevron.open',
  '.shell-branch-picker',
  '.thread-menu',
  '.shell-openwith-menu',
  '[class*="composer-menu"]',
].join(', ');
