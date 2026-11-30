import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownLeft,
  ExternalLink,
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  FolderOpen,
  Library,
  Loader2,
  NotebookPen,
  Paperclip,
  Plus,
  Search,
  Trash2,
  Undo2,
  Upload,
  UserRound,
  X,
} from 'lucide-react';
import { confirmDialog } from '../ConfirmDialog';
import { formatShortTime } from '../time';
import { handleLightboxImageClick } from '../imageLightbox';
import { localMediaSrc } from '../attachments';
import { useBotFileLinks } from '../BotReplyCards';
import {
  botIsWorking,
  formatFileSize,
  relativeBotTime,
  type BotProject,
  type BotProjectFile,
  type BotProjectNote,
  type BotProjectTarget,
  type DesktopBot,
} from '../bots';
import {
  botCacheState,
  botProjectCache,
  isMac,
  projectCacheKey,
  visible,
} from './botCaches';
import { BotIcon } from './BotSidebarItems';

type ProjectActionInput = Parameters<NonNullable<NonNullable<typeof window.orion>['botProjectAction']>>[0];
type ProjectActionResult = Awaited<ReturnType<NonNullable<NonNullable<typeof window.orion>['botProjectAction']>>>;

const NOTE_MAX_CHARS = 2_000;
const NOTE_MAX_COUNT = 200;
const NOTE_UNDO_MS = 5_000;
const NOTE_FILTER_FROM = 6;
/** In one column, notes past this many fold away so the files stay in reach. */
const NOTE_FOLD_AT = 4;
const NOTE_EXAMPLES = ['Use bun for scripts, never npm.', 'Ask before changing the database schema.', 'Write copy in plain US English.'];

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
/** `/Users/me/x` → `~/x`. */
const shortPath = (value: string) => value.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
/** relativeBotTime as a phrase: "just now", "2h ago", "Nov 3". */
const agoLabel = (ms: number) => {
  const value = relativeBotTime(ms);
  return value === 'now' ? 'just now' : /^\d+[mhd]$/.test(value) ? `${value} ago` : value;
};
const hasFiles = (event: React.DragEvent) => Array.from(event.dataTransfer.types).includes('Files');

const CODE_EXTENSIONS = new Set(['js', 'jsx', 'ts', 'tsx', 'mjs', 'py', 'rb', 'rs', 'go', 'swift', 'kt', 'java', 'c', 'h', 'cpp', 'cs', 'php', 'sh', 'sql', 'css', 'scss', 'html']);
const DATA_EXTENSIONS = new Set(['json', 'yaml', 'yml', 'toml', 'xml', 'env']);
const SHEET_EXTENSIONS = new Set(['csv', 'tsv', 'xls', 'xlsx', 'numbers']);
const ARCHIVE_EXTENSIONS = new Set(['zip', 'gz', 'tgz', 'tar', '7z', 'rar']);

/** A file's icon, tint and short type label, by its type and extension. */
const fileKind = (file: Pick<BotProjectFile, 'name' | 'contentType'>) => {
  const dot = file.name.lastIndexOf('.');
  const ext = dot > 0 ? file.name.slice(dot + 1).toLowerCase() : '';
  const type = file.contentType || '';
  const label = ext ? ext.toUpperCase() : type.split('/')[1]?.toUpperCase() || 'File';
  if (type.startsWith('image/')) return { icon: FileImage, tint: 'text-sky-300', label, image: true };
  if (type === 'application/pdf') return { icon: FileText, tint: 'text-rose-300', label: 'PDF', image: false };
  if (type.startsWith('video/')) return { icon: FileVideo, tint: 'text-violet-300', label, image: false };
  if (type.startsWith('audio/')) return { icon: FileAudio, tint: 'text-violet-300', label, image: false };
  if (SHEET_EXTENSIONS.has(ext)) return { icon: FileSpreadsheet, tint: 'text-emerald-300', label, image: false };
  if (ARCHIVE_EXTENSIONS.has(ext)) return { icon: FileArchive, tint: 'text-amber-300', label, image: false };
  if (DATA_EXTENSIONS.has(ext)) return { icon: FileJson, tint: 'text-amber-200', label, image: false };
  if (CODE_EXTENSIONS.has(ext)) return { icon: FileCode, tint: 'text-amber-200', label, image: false };
  if (type.startsWith('text/') || ext === 'md' || ext === 'txt') return { icon: FileText, tint: 'text-neutral-300', label, image: false };
  return { icon: File, tint: 'text-neutral-400', label, image: false };
};

/** A small icon button, as the library's rows and cards use them. */
const LibraryIconButton: React.FC<{ label: string; onClick: () => void; children: React.ReactNode; danger?: boolean; disabled?: boolean }> = ({
  label,
  onClick,
  children,
  danger,
  disabled,
}) => (
  <button
    type="button"
    aria-label={label}
    title={label}
    disabled={disabled}
    onClick={(event) => {
      event.stopPropagation();
      onClick();
    }}
    className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-500 transition-colors duration-75 hover:bg-white/[0.08] disabled:opacity-40 ${
      danger ? 'hover:text-red-300' : 'hover:text-neutral-100'
    }`}
  >
    {children}
  </button>
);

/** A panel of the library: icon, title, count, a line on what it's for, and its contents. */
const LibraryPanel: React.FC<{
  icon: React.ReactNode;
  title: string;
  count?: number;
  description: React.ReactNode;
  actions?: React.ReactNode;
  overlay?: React.ReactNode;
  children: React.ReactNode;
}> = ({ icon, title, count, description, actions, overlay, children }) => (
  <section className="relative flex min-w-0 flex-col rounded-xl bg-white/[0.02] ring-1 ring-white/[0.06]">
    <header className="flex h-7 items-center gap-2.5 px-4 mt-3.5">
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white/[0.05] text-neutral-300 ring-1 ring-white/[0.07]">{icon}</span>
      <h3 className="flex min-w-0 flex-1 items-center gap-2 text-[13.5px] font-semibold text-neutral-100">
        {title}
        {count !== undefined && count > 0 && (
          <span className="rounded-full bg-white/[0.07] px-1.5 text-[10.5px] font-medium tabular-nums leading-4 text-neutral-400">{count}</span>
        )}
      </h3>
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </header>
    <p className="mt-1 px-4 text-[12px] leading-snug text-neutral-500">{description}</p>
    <div className="px-3 pb-3 pt-3">{children}</div>
    {overlay}
  </section>
);

/** The strip above the panels: where the project lives, and who checks its library on demand. */
const LibraryAbout: React.FC<{ path: string | null; bots: DesktopBot[]; onOpenBot: (botId: string) => void }> = ({ path, bots, onOpenBot }) => {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const primaryProjectBot = bots[0] ?? null;
  const anyWorking = bots.some((item) => botIsWorking(item));
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl bg-white/[0.02] px-2 py-1.5 ring-1 ring-white/[0.06]">
      <div className="flex min-w-0 flex-1 basis-[280px] items-center gap-2.5">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-white/[0.04] text-neutral-400 ring-1 ring-white/[0.07]">
          <Folder size={13} />
        </span>
        {path ? (
          <>
            <span className="min-w-0 truncate font-mono text-[12px] text-neutral-300" title={path}>
              {shortPath(path)}
            </span>
            <span className="flex shrink-0 items-center">
              <LibraryIconButton label={isMac ? 'Open in Finder' : 'Open folder'} onClick={() => void window.orion?.openProjectWith?.({ appId: 'finder', projectPath: path })}>
                <FolderOpen size={13} />
              </LibraryIconButton>
              <LibraryIconButton label={copied ? 'Copied' : 'Copy path'} onClick={() => void navigator.clipboard?.writeText(path).then(() => setCopied(true))}>
                {copied ? <Check size={13} className="text-emerald-300" /> : <Copy size={13} />}
              </LibraryIconButton>
            </span>
          </>
        ) : (
          <span className="min-w-0 truncate text-[12px] text-neutral-400">On another machine: its folder and threads are there.</span>
        )}
      </div>
      {primaryProjectBot ? (
        <button
          type="button"
          onClick={() => onOpenBot(primaryProjectBot.id)}
          title={`Open ${primaryProjectBot.name}`}
          className="flex min-w-0 items-center gap-2 rounded-lg py-1 pl-1.5 pr-2.5 text-[12px] text-neutral-400 transition-colors duration-75 hover:bg-white/[0.05] hover:text-neutral-200"
        >
          <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center text-[13px]" aria-hidden>
            <BotIcon bot={primaryProjectBot} px={18} projectPath={path} />
          </span>
          <span className="truncate">
            {bots.length === 1 ? (
              <>
                Checked on demand by <span className="font-medium text-neutral-200">{primaryProjectBot.name}</span> and project threads
              </>
            ) : (
              <>
                Checked on demand by <span className="font-medium text-neutral-200">{bots.length} bots</span> and project threads
              </>
            )}
          </span>
          {anyWorking && <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-sky-400" />}
        </button>
      ) : (
        <span className="flex min-w-0 items-center gap-2 px-2.5 py-1 text-[12px] text-neutral-500">
          <Bot size={14} className="shrink-0" />
          <span className="truncate">No bots yet. Project threads can check this library on demand.</span>
        </span>
      )}
    </div>
  );
};

const NoteAuthor: React.FC<{ author: string; bots: DesktopBot[]; projectPath?: string | null }> = ({
  author,
  bots,
  projectPath,
}) => {
  const matched = bots.find((candidate) => candidate.name === author) ?? null;
  return matched ? (
    <span className="flex h-3.5 w-3.5 items-center justify-center text-[10px]" aria-hidden>
      <BotIcon bot={matched} px={14} projectPath={bots.length === 1 ? projectPath : null} />
    </span>
  ) : (
    <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full bg-white/[0.08] text-neutral-400" aria-hidden>
      <UserRound size={9} />
    </span>
  );
};

const NoteCard: React.FC<{ note: BotProjectNote; bots: DesktopBot[]; projectPath?: string | null; onDelete: () => void }> = ({
  note,
  bots,
  projectPath,
  onDelete,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const long = note.content.length > 360 || note.content.split('\n').length > 6;
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <li className="group rounded-lg bg-white/[0.03] px-3 pb-1.5 pt-2.5 ring-1 ring-white/[0.05] transition-colors duration-75 hover:bg-white/[0.04] hover:ring-white/[0.08]">
      <div
        className={`whitespace-pre-wrap break-words text-[13px] leading-[1.55] text-neutral-200 ${
          long && !expanded ? 'max-h-[9.3em] overflow-hidden [mask-image:linear-gradient(to_bottom,black_60%,transparent)]' : ''
        }`}
      >
        {note.content}
      </div>
      <div className="mt-1.5 flex h-6 items-center gap-1.5 text-[11px] text-neutral-500">
        <NoteAuthor author={note.author} bots={bots} projectPath={projectPath} />
        <span className="truncate">{note.author}</span>
        <span className="text-neutral-700">·</span>
        <span className="shrink-0" title={new Date(note.createdAt).toLocaleString()}>
          {agoLabel(note.createdAt)}
        </span>
        {long && (
          <button type="button" onClick={() => setExpanded((value) => !value)} className="ml-1 shrink-0 text-neutral-400 hover:text-neutral-100">
            {expanded ? 'Show less' : 'Show more'}
          </button>
        )}
        <span className="ml-auto flex items-center opacity-0 transition-opacity duration-75 focus-within:opacity-100 group-hover:opacity-100">
          <LibraryIconButton label={copied ? 'Copied' : 'Copy note'} onClick={() => void navigator.clipboard?.writeText(note.content).then(() => setCopied(true))}>
            {copied ? <Check size={12} className="text-emerald-300" /> : <Copy size={12} />}
          </LibraryIconButton>
          <LibraryIconButton label="Delete note" danger onClick={onDelete}>
            <Trash2 size={12} />
          </LibraryIconButton>
        </span>
      </div>
    </li>
  );
};

/** The quick add: one line that grows, Enter adds, Shift+Enter starts a new line. */
const NoteComposer: React.FC<{ full: boolean; onAdd: (content: string) => Promise<boolean>; seed: { text: string; at: number } | null }> = ({ full, onAdd, seed }) => {
  const [draft, setDraft] = useState('');
  const [adding, setAdding] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = '0px';
    element.style.height = `${Math.min(element.scrollHeight, 240)}px`;
  }, [draft]);
  useEffect(() => {
    if (!seed) return;
    setDraft(seed.text);
    ref.current?.focus();
  }, [seed]);
  const submit = async () => {
    const content = draft.trim();
    if (!content || adding) return;
    setAdding(true);
    const ok = await onAdd(content);
    setAdding(false);
    if (ok) setDraft('');
    ref.current?.focus();
  };
  if (full) {
    return (
      <div className="rounded-lg bg-white/[0.02] px-3 py-2 text-[12px] text-neutral-500 ring-1 ring-white/[0.05]">
        This project has {NOTE_MAX_COUNT} notes, the most it keeps. Delete one to add another.
      </div>
    );
  }
  const length = draft.length;
  return (
    <div className="rounded-lg bg-white/[0.03] ring-1 ring-white/[0.07] transition-colors duration-75 focus-within:bg-white/[0.045] focus-within:ring-white/[0.16]">
      <div className="flex items-start gap-2 px-3 py-2">
        <Plus size={14} className="mt-[3px] shrink-0 text-neutral-500" />
        <textarea
          ref={ref}
          value={draft}
          rows={1}
          aria-label="New note"
          placeholder="Add a note for the bots…"
          onChange={(event) => setDraft(event.target.value.slice(0, NOTE_MAX_CHARS))}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit();
            } else if (event.key === 'Escape' && draft) {
              event.preventDefault();
              setDraft('');
            }
          }}
          className="max-h-[240px] min-h-[20px] flex-1 resize-none bg-transparent text-[13px] leading-5 text-neutral-100 outline-none placeholder:text-neutral-500"
        />
      </div>
      {draft.trim() && (
        <div className="flex items-center gap-3 border-t border-white/[0.05] px-3 py-1.5 text-[11px] text-neutral-500">
          <span className={`tabular-nums ${length > NOTE_MAX_CHARS * 0.9 ? 'text-amber-300' : ''}`}>
            {length.toLocaleString()} / {NOTE_MAX_CHARS.toLocaleString()}
          </span>
          <span className="ml-auto hidden sm:inline">Shift ↵ for a new line</span>
          <button
            type="button"
            disabled={adding}
            onClick={() => void submit()}
            className="flex h-6 items-center gap-1.5 rounded-md bg-neutral-100 px-2 text-[11.5px] font-medium text-neutral-900 transition-opacity hover:bg-white disabled:opacity-50"
          >
            {adding ? <Loader2 size={11} className="animate-spin" /> : <CornerDownLeft size={11} />} Add note
          </button>
        </div>
      )}
    </div>
  );
};

/** Context: project notes that bots and threads check on demand. Deleting waits a moment, so it can be undone. */
const ContextPanel: React.FC<{
  notes: BotProjectNote[] | null;
  bots: DesktopBot[];
  projectPath?: string | null;
  onAdd: (content: string) => Promise<boolean>;
  onDelete: (noteId: string) => void;
  /** One column: fold long lists. */
  fold: boolean;
}> = ({ notes, bots, projectPath, onAdd, onDelete, fold }) => {
  const [removed, setRemoved] = useState<Map<string, 'undo' | 'gone'>>(new Map());
  const timers = useRef(new Map<string, number>());
  const onDeleteRef = useRef(onDelete);
  onDeleteRef.current = onDelete;
  const [query, setQuery] = useState('');
  const [seed, setSeed] = useState<{ text: string; at: number } | null>(null);
  const [showAll, setShowAll] = useState(false);

  const mark = (noteId: string, state: 'undo' | 'gone' | null) =>
    setRemoved((current) => {
      const next = new Map(current);
      if (state) next.set(noteId, state);
      else next.delete(noteId);
      return next;
    });
  const remove = (noteId: string) => {
    mark(noteId, 'undo');
    timers.current.set(
      noteId,
      window.setTimeout(() => {
        timers.current.delete(noteId);
        mark(noteId, 'gone');
        onDeleteRef.current(noteId);
      }, NOTE_UNDO_MS)
    );
  };
  const undo = (noteId: string) => {
    window.clearTimeout(timers.current.get(noteId));
    timers.current.delete(noteId);
    mark(noteId, null);
  };
  // Leaving the page deletes the notes still waiting.
  useEffect(
    () => () => {
      for (const [noteId, timer] of timers.current) {
        window.clearTimeout(timer);
        onDeleteRef.current(noteId);
      }
      timers.current.clear();
    },
    []
  );

  const kept = (notes ?? []).filter((note) => removed.get(note.id) !== 'gone');
  const count = kept.filter((note) => !removed.has(note.id)).length;
  const needle = query.trim().toLowerCase();
  const shown = needle ? kept.filter((note) => note.content.toLowerCase().includes(needle) || note.author.toLowerCase().includes(needle)) : kept;
  const filterable = count >= NOTE_FILTER_FROM || needle !== '';
  const folded = fold && !showAll && !needle && shown.length > NOTE_FOLD_AT + 1;
  const visibleNotes = folded ? shown.slice(0, NOTE_FOLD_AT) : shown;

  return (
    <LibraryPanel
      icon={<NotebookPen size={14} />}
      title="Context"
      count={count}
      description="Facts, rules and decisions bots and threads pull when relevant."
      actions={
        filterable ? (
          <label className="flex h-7 w-40 items-center gap-1.5 rounded-md bg-white/[0.03] px-2 text-neutral-500 ring-1 ring-white/[0.07] focus-within:ring-white/[0.16]">
            <Search size={12} className="shrink-0" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setQuery('');
              }}
              placeholder="Filter notes"
              className="min-w-0 flex-1 bg-transparent text-[12px] text-neutral-100 outline-none placeholder:text-neutral-500"
            />
            {query && (
              <button type="button" aria-label="Clear filter" onClick={() => setQuery('')} className="text-neutral-500 hover:text-neutral-200">
                <X size={11} />
              </button>
            )}
          </label>
        ) : undefined
      }
    >
      <NoteComposer full={count >= NOTE_MAX_COUNT} onAdd={onAdd} seed={seed} />
      {notes === null ? (
        <div className="mt-2.5 space-y-2" aria-hidden>
          {[0, 1].map((index) => (
            <div key={index} className="h-[68px] animate-pulse rounded-lg bg-white/[0.025]" />
          ))}
        </div>
      ) : kept.length === 0 ? (
        <div className="mt-2.5 rounded-lg border border-dashed border-white/[0.08] px-4 py-4">
          <div className="text-[12.5px] text-neutral-300">No context yet</div>
          <p className="mt-0.5 text-[12px] leading-relaxed text-neutral-500">
            Short facts bots and threads on this project can pull when relevant: goals, conventions, people to ask, things to avoid. For example:
          </p>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {NOTE_EXAMPLES.map((example) => (
              <button
                key={example}
                type="button"
                onClick={() => setSeed({ text: example, at: Date.now() })}
                className="rounded-full bg-white/[0.04] px-2.5 py-1 text-[11.5px] text-neutral-400 ring-1 ring-white/[0.07] transition-colors duration-75 hover:bg-white/[0.08] hover:text-neutral-100"
              >
                {example}
              </button>
            ))}
          </div>
        </div>
      ) : shown.length === 0 ? (
        <p className="mt-3 px-1 text-[12px] text-neutral-500">No notes match “{query.trim()}”.</p>
      ) : (
        <ul className="mt-2.5 space-y-2">
          {visibleNotes.map((note) =>
            removed.get(note.id) === 'undo' ? (
              <li key={note.id} className="flex h-9 items-center gap-2 rounded-lg bg-white/[0.015] px-3 text-[12px] text-neutral-500 ring-1 ring-white/[0.05]">
                <Trash2 size={12} className="shrink-0 text-neutral-600" />
                <span className="min-w-0 flex-1 truncate">
                  Deleted <span className="text-neutral-600">“{note.content.split('\n')[0]}”</span>
                </span>
                <button
                  type="button"
                  onClick={() => undo(note.id)}
                  className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-neutral-200 hover:bg-white/[0.08]"
                >
                  <Undo2 size={12} /> Undo
                </button>
              </li>
            ) : (
              <NoteCard key={note.id} note={note} bots={bots} projectPath={projectPath} onDelete={() => remove(note.id)} />
            )
          )}
        </ul>
      )}
      {folded && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="mt-2 flex h-8 w-full items-center justify-center gap-1 rounded-lg text-[12px] text-neutral-400 ring-1 ring-white/[0.06] transition-colors duration-75 hover:bg-white/[0.04] hover:text-neutral-100"
        >
          Show all {shown.length} notes
        </button>
      )}
    </LibraryPanel>
  );
};

const FileThumb: React.FC<{ file: BotProjectFile; previewUrl?: string | null }> = ({ file, previewUrl }) => {
  const kind = fileKind(file);
  const [broken, setBroken] = useState(false);
  const Icon = kind.icon;
  useEffect(() => setBroken(false), [previewUrl]);
  return (
    <span className="relative flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/[0.04] ring-1 ring-white/[0.07]">
      {kind.image && previewUrl && !broken ? (
        <img src={previewUrl} alt="" draggable={false} loading="lazy" onError={() => setBroken(true)} className="h-full w-full object-cover" />
      ) : (
        <Icon size={16} strokeWidth={1.75} className={kind.tint} />
      )}
    </span>
  );
};

const FileRow: React.FC<{
  file: BotProjectFile;
  previewUrl?: string | null;
  bot: DesktopBot | null;
  onOpen: () => void;
  onDelete: () => Promise<void>;
}> = ({ file, previewUrl, bot, onOpen, onDelete }) => {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const kind = fileKind(file);
  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(false), 4_000);
    return () => window.clearTimeout(timer);
  }, [confirming]);
  return (
    <li
      className={`group flex items-center gap-1 rounded-lg pr-1.5 transition-colors duration-75 hover:bg-white/[0.04] ${deleting ? 'opacity-40' : ''}`}
      onMouseLeave={() => setConfirming(false)}
    >
      <button type="button" onClick={onOpen} title={`Open ${file.name} in Durango`} className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-1.5 py-1.5 text-left">
        <FileThumb file={file} previewUrl={previewUrl} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] leading-5 text-neutral-200">{file.name}</span>
          <span className="flex items-center gap-1 truncate text-[11px] leading-4 text-neutral-500">
            <span className="shrink-0">{kind.label}</span>
            <span className="text-neutral-700">·</span>
            <span className="shrink-0 tabular-nums">{formatFileSize(file.size)}</span>
            <span className="text-neutral-700">·</span>
            <span className="truncate" title={new Date(file.updatedAt).toLocaleString()}>
              {bot && file.author === bot.name ? `${file.author}, ` : file.author ? `${file.author}, ` : ''}
              {agoLabel(file.updatedAt)}
            </span>
          </span>
        </span>
      </button>
      {deleting ? (
        <Loader2 size={13} className="mr-1.5 animate-spin text-neutral-500" />
      ) : confirming ? (
        <button
          type="button"
          autoFocus
          onBlur={() => setConfirming(false)}
          onClick={() => {
            setDeleting(true);
            void onDelete().finally(() => setDeleting(false));
          }}
          className="h-6 shrink-0 rounded-md bg-red-500/15 px-2 outline-none text-[11.5px] font-medium text-red-300 ring-1 ring-red-400/25 hover:bg-red-500/25"
        >
          Delete file
        </button>
      ) : (
        <span className="flex shrink-0 items-center opacity-0 transition-opacity duration-75 focus-within:opacity-100 group-hover:opacity-100">
          <LibraryIconButton label="Open" onClick={onOpen}>
            <ExternalLink size={12} />
          </LibraryIconButton>
          <LibraryIconButton label="Delete file" danger onClick={() => setConfirming(true)}>
            <Trash2 size={12} />
          </LibraryIconButton>
        </span>
      )}
    </li>
  );
};

/** Files: documents the bots can read. Drop files anywhere on the library to add them. */
const FilesPanel: React.FC<{
  files: BotProjectFile[] | null;
  bot: DesktopBot | null;
  projectName: string;
  uploading: boolean;
  dragging: boolean;
  onBrowse: () => void;
  onOpen: (file: BotProjectFile) => void;
  onDelete: (file: BotProjectFile) => Promise<void>;
}> = ({ files, bot, projectName, uploading, dragging, onBrowse, onOpen, onDelete }) => {
  const imageAssetIds = useMemo(
    () =>
      [...new Set((files ?? []).filter((file) => fileKind(file).image && file.assetId).map((file) => file.assetId as string))].sort(),
    [files]
  );
  const fileLinks = useBotFileLinks(imageAssetIds);

  return (
  <LibraryPanel
    icon={<Paperclip size={14} />}
    title="Files"
    count={files?.length}
    description="Docs and images the bots can read."
    actions={
      <button
        type="button"
        disabled={uploading}
        onClick={onBrowse}
        className="flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] text-neutral-300 ring-1 ring-white/[0.08] transition-colors duration-75 hover:bg-white/[0.06] hover:text-neutral-100 disabled:opacity-50"
      >
        {uploading ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />} {uploading ? 'Adding…' : 'Add files'}
      </button>
    }
    overlay={
      dragging ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-xl bg-[#111214]/95 ring-2 ring-inset ring-sky-400/60 backdrop-blur-[2px]">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-sky-400/15 text-sky-300">
            <Upload size={17} />
          </span>
          <span className="text-[13px] font-medium text-neutral-100">Drop to add to {projectName}</span>
          <span className="text-[11.5px] text-neutral-500">Up to 10 MB each</span>
        </div>
      ) : null
    }
  >
    {files === null ? (
      <div className="space-y-1.5" aria-hidden>
        {[0, 1].map((index) => (
          <div key={index} className="h-12 animate-pulse rounded-lg bg-white/[0.025]" />
        ))}
      </div>
    ) : files.length === 0 && !uploading ? (
      <button
        type="button"
        onClick={onBrowse}
        className="flex w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-white/[0.1] px-4 py-8 text-center transition-colors duration-75 hover:border-white/[0.18] hover:bg-white/[0.02]"
      >
        <span className="flex h-9 w-9 items-center justify-center rounded-full bg-white/[0.05] text-neutral-400 ring-1 ring-white/[0.08]">
          <Upload size={15} />
        </span>
        <span className="text-[12.5px] text-neutral-300">
          Drop files here or <span className="text-neutral-100 underline decoration-white/30 underline-offset-2">browse</span>
        </span>
        <span className="text-[11.5px] text-neutral-500">Up to 10 MB each</span>
      </button>
    ) : (
      <>
        <ul className="space-y-0.5">
          {uploading && (
            <li className="flex items-center gap-3 rounded-lg px-1.5 py-1.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/[0.04] ring-1 ring-white/[0.07]">
                <Loader2 size={15} className="animate-spin text-neutral-400" />
              </span>
              <span className="text-[12.5px] text-neutral-400">Uploading…</span>
            </li>
          )}
          {files.map((file) => (
            <FileRow
              key={file.id}
              file={file}
              previewUrl={file.assetId ? fileLinks.get(file.assetId)?.url ?? null : null}
              bot={bot}
              onOpen={() => onOpen(file)}
              onDelete={() => onDelete(file)}
            />
          ))}
        </ul>
        <p className="mt-2 flex items-center gap-1.5 px-1.5 text-[11px] text-neutral-600">
          <Upload size={11} /> Drop files here to add more, up to 10 MB each.
        </p>
      </>
    )}
  </LibraryPanel>
  );
};

/**
 * A project's library: its context notes and files, kept with the project
 * for every bot and thread in it, and where the project lives. Two columns
 * when there's room; files dropped anywhere on it are uploaded.
 */
export const ProjectLibrary: React.FC<{
  target: BotProjectTarget;
  name: string;
  path: string | null;
  bots: DesktopBot[];
  onOpenBot: (botId: string) => void;
}> = ({ target, name, path, bots, onOpenBot }) => {
  const targetKey = projectCacheKey(target);
  const [project, setProject] = useState<BotProject | null>(() => botProjectCache.get(targetKey) ?? null);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [wide, setWide] = useState(true);
  const dragDepth = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const measure = () => setWide(element.clientWidth >= 780);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const load = useCallback(async () => {
    const generation = botCacheState.generation;
    const result = await window.orion?.getBotProject?.(target);
    if (!result || generation !== botCacheState.generation) return;
    if (!result.ok) {
      setError(result.error ?? 'Couldn’t load the project.');
      return;
    }
    botProjectCache.set(targetKey, result.project ?? null);
    setProject(result.project ?? null);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the target by its key
  }, [targetKey]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (visible()) void load();
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const act = useCallback(
    async (input: ProjectActionInput): Promise<ProjectActionResult | undefined> => {
      setError(null);
      const result = await window.orion?.botProjectAction?.(input);
      if (result && !result.ok) setError(result.error ?? 'That didn’t work.');
      else if (result?.duplicate) setError('That’s already a note.');
      void load();
      return result;
    },
    [load]
  );

  const upload = async (input: { action: 'add_files' } | { action: 'add_file_paths'; paths: string[] }) => {
    setUploading(true);
    await act({ ...target, ...input });
    setUploading(false);
  };

  // Drops here are the library's, not the app's "drop to attach".
  const dropProps = {
    onDragEnter: (event: React.DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepth.current += 1;
      setDragging(true);
    },
    onDragOver: (event: React.DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (event: React.DragEvent) => {
      if (!hasFiles(event)) return;
      event.stopPropagation();
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    },
    onDrop: (event: React.DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepth.current = 0;
      setDragging(false);
      const paths = Array.from(event.dataTransfer.files)
        .map((file) => window.orion?.getPathForFile?.(file) ?? '')
        .filter(Boolean);
      if (!paths.length) {
        setError('Couldn’t read those files.');
        return;
      }
      void upload({ action: 'add_file_paths', paths });
    },
  };

  const addNote = async (content: string) => {
    const result = await act({ ...target, action: 'add_note', content });
    return Boolean(result?.ok && !result.duplicate);
  };

  return (
    <div ref={rootRef} className="min-h-full w-full max-w-[1120px] px-5 py-5" {...dropProps}>
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg bg-red-500/10 px-3 py-2 text-[12.5px] text-red-300 ring-1 ring-red-400/15">
          <span className="min-w-0 flex-1">{error}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setError(null)} className="mt-0.5 shrink-0 text-red-300/70 hover:text-red-200">
            <X size={13} />
          </button>
        </div>
      )}
      <LibraryAbout path={path} bots={bots} onOpenBot={onOpenBot} />
      <div className={`mt-3 ${wide ? 'grid grid-cols-[minmax(0,7fr)_minmax(0,5fr)] items-start gap-3' : 'flex flex-col gap-3'}`}>
        <ContextPanel
          notes={project?.notes ?? (error ? [] : null)}
          bots={bots}
          projectPath={path}
          onAdd={addNote}
          onDelete={(noteId) => void act({ ...target, action: 'delete_note', noteId })}
          fold={!wide}
        />
        <FilesPanel
          files={project?.files ?? (error ? [] : null)}
          bot={bots[0] ?? null}
          projectName={name}
          uploading={uploading}
          dragging={dragging}
          onBrowse={() => void upload({ action: 'add_files' })}
          onOpen={(file) => void act({ ...target, action: 'open_file', name: file.name, url: file.url })}
          onDelete={async (file) => {
            await act({ ...target, action: 'delete_file', fileId: file.id, name: file.name });
          }}
        />
      </div>
    </div>
  );
};
