import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
// @ts-ignore -- @types/react-dom is not installed in code/
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  Edit3,
  Eye,
  FileCode2,
  FileText,
  FolderOpen,
  Info,
  Laptop,
  Link2,
  Loader2,
  RotateCcw,
  Save,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import { SkillProviderDropdown, type SkillProviderSelection } from './SkillProviderDropdown';
import type {
  SkillDiagnostic,
  SkillEntry,
  SkillFileInfo,
  SkillProviderId,
  SkillScope,
} from '../types';

export type SkillDrawerProps = {
  skill: SkillEntry | null;
  projectDir: string | null;
  projectName: string | null;
  homeDir: string | null;
  remoteMachines: Array<{ id: string; name: string; status: string }>;
  isRemote?: boolean;
  formatBytes: (bytes: number | null | undefined) => string;
  onClose: () => void;
  onProviderChange: (skill: SkillEntry, next: SkillProviderSelection) => Promise<void> | void;
  onGlobalToggle: (skill: SkillEntry, enabled: boolean) => Promise<void> | void;
  onSaved: () => Promise<void> | void;
  onCopyToScope: (skill: SkillEntry, toScope: SkillScope, move?: boolean) => Promise<void> | void;
  onExportZip: (skill: SkillEntry) => Promise<void> | void;
  onPushToRemote: (skill: SkillEntry, machineId: string) => Promise<void> | void;
  onUpdateBundled: (skill: SkillEntry) => Promise<void> | void;
  onOpenInEditor: (skill: SkillEntry) => void;
  onReveal: (skill: SkillEntry) => Promise<void> | void;
  onDelete: (skill: SkillEntry) => Promise<void> | void;
};

type DrawerTab = 'preview' | 'edit';

type PendingDiscardAction =
  | { kind: 'close' }
  | { kind: 'tab'; tab: DrawerTab }
  | { kind: 'file'; relPath: string };

const PROVIDER_LABELS: Record<SkillProviderId, string> = {
  claude: 'Claude',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

const selectionFromSkill = (skill: SkillEntry): SkillProviderSelection => {
  const isEnabledFor = (provider: SkillProviderId) => {
    if (skill.providerStates?.[provider]) {
      return skill.providerStates[provider].enabled;
    }
    if (skill.locations?.length) {
      return skill.locations.some(
        (loc) => (loc.providers ?? [loc.provider]).includes(provider) && loc.enabled
      );
    }
    return Boolean(skill.enabled && skill.providers?.includes(provider));
  };
  return {
    claude: isEnabledFor('claude'),
    antigravity: isEnabledFor('antigravity'),
    codex: isEnabledFor('codex'),
  };
};

const shortenHome = (fullPath: string, homeDir: string | null): string => {
  if (!homeDir) return fullPath;
  const trimmedHome = homeDir.endsWith('/') ? homeDir.slice(0, -1) : homeDir;
  if (fullPath === trimmedHome) return '~';
  if (fullPath.startsWith(`${trimmedHome}/`)) {
    return `~${fullPath.slice(trimmedHome.length)}`;
  }
  return fullPath;
};

const formatLastUsed = (iso: string | null | undefined): string => {
  if (!iso) return 'recently';
  const date = new Date(iso);
  const ms = date.getTime();
  if (Number.isNaN(ms)) return 'recently';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return date.toLocaleDateString();
};

const stripFrontmatter = (raw: string): string => {
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  return match ? raw.slice(match[0].length).replace(/^\r?\n/, '') : raw;
};

const renderInlineMarkdown = (text: string): React.ReactNode[] => {
  const nodes: React.ReactNode[] = [];
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\n]+\))/g;
  let lastIndex = 0;
  let key = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={key++}
          className="rounded bg-white/[0.07] px-1 py-0.5 font-[family-name:var(--font-mono)] text-[11px] text-[var(--text-primary)]"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={key++} className="font-semibold text-[var(--text-primary)]">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={key++} className="italic">
          {token.slice(1, -1)}
        </em>
      );
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (linkMatch) {
        nodes.push(
          <span
            key={key++}
            title={linkMatch[2]}
            className="text-[var(--link)] underline decoration-[var(--link)]/40 underline-offset-2"
          >
            {linkMatch[1]}
          </span>
        );
      } else {
        nodes.push(token);
      }
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
};

type MarkdownBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'code'; lang: string; code: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'quote'; lines: string[] }
  | { type: 'hr' }
  | { type: 'p'; text: string };

const parseMarkdownBlocks = (markdown: string): MarkdownBlock[] => {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const fenceMatch = trimmed.match(/^```(.*)$/);
    if (fenceMatch) {
      const lang = fenceMatch[1].trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      blocks.push({ type: 'heading', level: headingMatch[1].length, text: headingMatch[2].trim() });
      i++;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'quote', lines: quoteLines });
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, '').trim());
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, '').trim());
        i++;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trim().startsWith('```') &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !lines[i].trim().startsWith('>') &&
      !/^([-*_])\1{2,}$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: 'p', text: paraLines.join(' ') });
    }
  }

  return blocks;
};

const SkillMarkdownPreview: React.FC<{ content: string }> = React.memo(({ content }) => {
  const blocks = useMemo(() => parseMarkdownBlocks(stripFrontmatter(content)), [content]);

  if (blocks.length === 0) {
    return (
      <p className="text-[12px] italic text-[var(--text-muted)]">
        No instructions body found in SKILL.md yet.
      </p>
    );
  }

  return (
    <div className="space-y-2.5 text-[12.5px] leading-[1.6] text-[var(--text-secondary)]">
      {blocks.map((block, index) => {
        if (block.type === 'heading') {
          const sizeClass =
            block.level === 1
              ? 'text-[15px] font-semibold text-[var(--text-primary)] mt-1'
              : block.level === 2
                ? 'text-[13.5px] font-semibold text-[var(--text-primary)] mt-3'
                : 'text-[12.5px] font-semibold text-[var(--text-primary)] mt-2';
          return (
            <div key={index} className={sizeClass}>
              {renderInlineMarkdown(block.text)}
            </div>
          );
        }
        if (block.type === 'code') {
          return (
            <div
              key={index}
              className="overflow-hidden rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-base)_78%,transparent)]"
            >
              {block.lang && (
                <div className="border-b border-[var(--border-subtle)] px-2.5 py-1 font-[family-name:var(--font-mono)] text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                  {block.lang}
                </div>
              )}
              <pre className="m-0 overflow-x-auto px-3 py-2 font-[family-name:var(--font-mono)] text-[11.5px] leading-[1.5] text-[var(--text-primary)]">
                <code>{block.code}</code>
              </pre>
            </div>
          );
        }
        if (block.type === 'ul') {
          return (
            <ul key={index} className="my-1 list-disc space-y-1 pl-5">
              {block.items.map((item, idx) => (
                <li key={idx}>{renderInlineMarkdown(item)}</li>
              ))}
            </ul>
          );
        }
        if (block.type === 'ol') {
          return (
            <ol key={index} className="my-1 list-decimal space-y-1 pl-5">
              {block.items.map((item, idx) => (
                <li key={idx}>{renderInlineMarkdown(item)}</li>
              ))}
            </ol>
          );
        }
        if (block.type === 'quote') {
          return (
            <blockquote
              key={index}
              className="m-0 border-l-2 border-[var(--border-strong)] pl-3 text-[12px] italic text-[var(--text-muted)]"
            >
              {block.lines.map((line, idx) => (
                <p key={idx} className="m-0">
                  {renderInlineMarkdown(line)}
                </p>
              ))}
            </blockquote>
          );
        }
        if (block.type === 'hr') {
          return <hr key={index} className="my-3 border-0 border-t border-[var(--border-subtle)]" />;
        }
        return (
          <p key={index} className="m-0">
            {renderInlineMarkdown(block.text)}
          </p>
        );
      })}
    </div>
  );
});

export const SkillDrawer: React.FC<SkillDrawerProps> = ({
  skill,
  projectDir,
  projectName,
  homeDir,
  remoteMachines,
  isRemote = false,
  formatBytes,
  onClose,
  onProviderChange,
  onGlobalToggle,
  onSaved,
  onCopyToScope,
  onExportZip,
  onPushToRemote,
  onUpdateBundled,
  onOpenInEditor,
  onReveal,
  onDelete,
}) => {
  const [tab, setTab] = useState<DrawerTab>('preview');
  const [loadingContent, setLoadingContent] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const [skillMdContent, setSkillMdContent] = useState<string>('');
  const [truncated, setTruncated] = useState(false);
  const [files, setFiles] = useState<SkillFileInfo[]>([]);
  const [loadedDiagnostics, setLoadedDiagnostics] = useState<SkillDiagnostic[] | null>(null);
  const [loadedPromptTokens, setLoadedPromptTokens] = useState<number | null>(null);
  const [locationsOpen, setLocationsOpen] = useState(true);

  // Edit tab state
  const [activeFile, setActiveFile] = useState<string>('SKILL.md');
  const [loadingFile, setLoadingFile] = useState(false);
  const [activeFileTruncated, setActiveFileTruncated] = useState(false);
  const [savedText, setSavedText] = useState<string>('');
  const [draftText, setDraftText] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscardAction | null>(null);

  // Action states
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [pushMenuOpen, setPushMenuOpen] = useState(false);
  const pushMenuRef = useRef<HTMLDivElement | null>(null);
  const reqSeqRef = useRef(0);
  const fileSeqRef = useRef(0);
  const lastIdentityRef = useRef<string | null>(null);
  const activeFileRef = useRef(activeFile);
  const savedTextRef = useRef(savedText);
  const draftTextRef = useRef(draftText);
  activeFileRef.current = activeFile;
  savedTextRef.current = savedText;
  draftTextRef.current = draftText;

  const skillIdentity = skill ? `${skill.scope}:${skill.projectDir ?? ''}:${skill.id}` : null;
  const isReadOnly = Boolean(skill?.readOnly);
  const canEdit = Boolean(skill && !isRemote && !isReadOnly);
  const isDirty = canEdit && !activeFileTruncated && draftText !== savedText;

  const effectiveProjectDir = skill ? skill.projectDir ?? projectDir : projectDir;

  // Reset UI state when switching to a different skill.
  useEffect(() => {
    if (lastIdentityRef.current !== skillIdentity) {
      lastIdentityRef.current = skillIdentity;
      setTab('preview');
      setActiveFile('SKILL.md');
      setSkillMdContent('');
      setSavedText('');
      setDraftText('');
      setTruncated(false);
      setActiveFileTruncated(false);
      setFiles([]);
      setLoadedDiagnostics(null);
      setLoadedPromptTokens(null);
      setContentError(null);
      setSaveError(null);
      setSaveNotice(null);
      setPendingDiscard(null);
      setPushMenuOpen(false);
      setLocationsOpen((skill?.locations?.length ?? 0) <= 4);
    }
  }, [skillIdentity, skill?.locations?.length]);

  // Fetch full content when local, readable skill opens or updates.
  useEffect(() => {
    if (!skill || isRemote || skill.readOnly) {
      setLoadingContent(false);
      return;
    }
    if (!window.orion?.readSkillContent) return;

    const seq = ++reqSeqRef.current;
    setLoadingContent(true);
    setContentError(null);

    void window.orion
      .readSkillContent({
        id: skill.id,
        path: skill.path,
        enabled: skill.enabled,
        scope: skill.scope,
        projectDir: skill.projectDir ?? projectDir,
      })
      .then((result) => {
        if (seq !== reqSeqRef.current) return;
        setLoadingContent(false);
        if (!result?.ok) {
          setContentError(result?.error || 'Could not read skill content.');
          return;
        }
        const nextContent = result.content ?? '';
        const isTrunc = Boolean(result.truncated);
        setSkillMdContent(nextContent);
        setTruncated(isTrunc);
        setFiles(result.files ?? []);
        if (result.diagnostics) setLoadedDiagnostics(result.diagnostics);
        if (typeof result.promptTokens === 'number') setLoadedPromptTokens(result.promptTokens);
        // Only sync editor buffer if currently looking at SKILL.md and not dirty.
        if (activeFileRef.current === 'SKILL.md' && draftTextRef.current === savedTextRef.current) {
          setSavedText(nextContent);
          setDraftText(nextContent);
          setActiveFileTruncated(isTrunc);
        }
      })
      .catch((caught) => {
        if (seq !== reqSeqRef.current) return;
        setLoadingContent(false);
        setContentError(caught instanceof Error ? caught.message : 'Failed to load skill content.');
      });
    // Intentionally scoped to skill identity/path/enabled/remote changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skillIdentity, skill?.path, skill?.enabled, skill?.readOnly, isRemote, projectDir]);

  const loadFileIntoEditor = useCallback(
    async (relPath: string) => {
      if (!skill || isRemote || skill.readOnly) return;
      setActiveFile(relPath);
      setSaveError(null);
      setSaveNotice(null);

      if (relPath === 'SKILL.md' && !truncated && skillMdContent) {
        setSavedText(skillMdContent);
        setDraftText(skillMdContent);
        setActiveFileTruncated(false);
        return;
      }
      if (!window.orion?.readSkillFile) {
        setSaveError('This build does not support reading individual skill files.');
        return;
      }
      const seq = ++fileSeqRef.current;
      setLoadingFile(true);
      try {
        const result = await window.orion.readSkillFile({
          id: skill.id,
          path: skill.path,
          enabled: skill.enabled,
          relPath,
          scope: skill.scope,
          projectDir: effectiveProjectDir,
        });
        if (seq !== fileSeqRef.current) return;
        setLoadingFile(false);
        if (!result?.ok) {
          setSaveError(result?.error || `Could not read ${relPath}.`);
          return;
        }
        const content = result.content ?? '';
        setSavedText(content);
        setDraftText(content);
        setActiveFileTruncated(Boolean(result.truncated));
      } catch (caught) {
        if (seq !== fileSeqRef.current) return;
        setLoadingFile(false);
        setSaveError(caught instanceof Error ? caught.message : `Could not read ${relPath}.`);
      }
    },
    [skill, isRemote, truncated, skillMdContent, effectiveProjectDir]
  );

  const handleSave = useCallback(async () => {
    if (!skill || !canEdit || saving || !isDirty) return;
    if (!window.orion?.saveSkillFile) {
      setSaveError('This build does not support saving skill files directly.');
      return;
    }
    setSaving(true);
    setSaveError(null);
    setSaveNotice(null);
    try {
      const result = await window.orion.saveSkillFile({
        id: skill.id,
        path: skill.path,
        enabled: skill.enabled,
        relPath: activeFile,
        content: draftText,
        scope: skill.scope,
        projectDir: effectiveProjectDir,
      });
      if (!result?.ok) {
        setSaveError(result?.error || 'Could not save file.');
        return;
      }
      setSavedText(draftText);
      if (activeFile === 'SKILL.md') {
        setSkillMdContent(draftText);
        setTruncated(false);
      }
      if (result.diagnostics) setLoadedDiagnostics(result.diagnostics);
      if (typeof result.promptTokens === 'number') setLoadedPromptTokens(result.promptTokens);
      setSaveNotice(`Saved ${activeFile}`);
      setPendingDiscard(null);
      await onSaved();
    } catch (caught) {
      setSaveError(caught instanceof Error ? caught.message : 'Failed to save file.');
    } finally {
      setSaving(false);
    }
  }, [skill, canEdit, saving, isDirty, activeFile, draftText, effectiveProjectDir, onSaved]);

  const requestClose = useCallback(() => {
    if (isDirty) {
      setPendingDiscard({ kind: 'close' });
      return;
    }
    onClose();
  }, [isDirty, onClose]);

  const requestTabChange = useCallback(
    (nextTab: DrawerTab) => {
      if (nextTab === tab) return;
      if (nextTab === 'edit' && !canEdit) return;
      if (tab === 'edit' && isDirty) {
        setPendingDiscard({ kind: 'tab', tab: nextTab });
        return;
      }
      setPendingDiscard(null);
      setTab(nextTab);
      if (nextTab === 'edit') {
        if (activeFile === 'SKILL.md' && truncated) {
          void loadFileIntoEditor('SKILL.md');
        } else if (savedText === '' && skillMdContent) {
          setSavedText(skillMdContent);
          setDraftText(skillMdContent);
        }
      }
    },
    [tab, canEdit, isDirty, activeFile, truncated, savedText, skillMdContent, loadFileIntoEditor]
  );

  const requestSelectFile = useCallback(
    (relPath: string, switchToEdit = false) => {
      if (!canEdit) return;
      if (isDirty && relPath !== activeFile) {
        setPendingDiscard({ kind: 'file', relPath });
        return;
      }
      setPendingDiscard(null);
      if (switchToEdit) setTab('edit');
      void loadFileIntoEditor(relPath);
    },
    [canEdit, isDirty, activeFile, loadFileIntoEditor]
  );

  const confirmDiscard = useCallback(() => {
    const action = pendingDiscard;
    setPendingDiscard(null);
    setDraftText(savedText);
    setSaveError(null);
    if (!action) return;
    if (action.kind === 'close') {
      onClose();
    } else if (action.kind === 'tab') {
      setTab(action.tab);
    } else if (action.kind === 'file') {
      setTab('edit');
      void loadFileIntoEditor(action.relPath);
    }
  }, [pendingDiscard, savedText, onClose, loadFileIntoEditor]);

  // Close on Escape and handle Cmd/Ctrl+S in Edit tab.
  useEffect(() => {
    if (!skill) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (pushMenuOpen) {
          setPushMenuOpen(false);
          return;
        }
        requestClose();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's' && tab === 'edit' && canEdit) {
        event.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [skill, pushMenuOpen, requestClose, tab, canEdit, handleSave]);

  // Close push-to-machine menu on outside click.
  useEffect(() => {
    if (!pushMenuOpen) return undefined;
    const handleMouseDown = (event: MouseEvent) => {
      if (!pushMenuRef.current?.contains(event.target as Node)) {
        setPushMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [pushMenuOpen]);

  const runAction = useCallback(async (actionKey: string, fn: () => Promise<void> | void) => {
    setBusyAction(actionKey);
    try {
      await fn();
    } finally {
      setBusyAction((current) => (current === actionKey ? null : current));
    }
  }, []);

  if (!skill) return null;

  const providerSelection = selectionFromSkill(skill);
  const shadowedProviders = [...new Set((skill.shadowedBy ?? []).map((ref) => ref.provider))];
  const diagnostics = loadedDiagnostics ?? skill.diagnostics ?? [];
  const promptTokens = loadedPromptTokens ?? skill.promptTokens ?? 0;
  const editableFiles = files.filter((f) => f.editable);
  const locations = skill.locations ?? [];
  const canOpenInEditor = Boolean(skill.skillFile && !isRemote && !isReadOnly);

  const drawer = (
    <div
      className="skills-drawer-backdrop fixed inset-0 z-[1100] flex justify-end bg-[rgb(8_8_10_/_0.52)] backdrop-blur-[2px] [-webkit-app-region:no-drag]"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`Skill details: ${skill.name}`}
        className="skills-drawer flex h-full w-full max-w-[600px] flex-col border-l border-[var(--border-default)] bg-[var(--bg-raised)] text-[var(--text-primary)] shadow-[var(--shadow-lg)]"
      >
        {/* Header */}
        <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_55%,var(--bg-raised))] px-5 pb-3.5 pt-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 className="m-0 truncate text-[15.5px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                  {skill.name}
                </h2>
                {skill.version && <span className="provider-version">v{skill.version}</span>}
                <span className="inline-flex h-[18px] items-center rounded-full border border-[var(--border-subtle)] bg-white/[0.04] px-2 text-[10.5px] font-medium text-[var(--text-secondary)]">
                  {skill.scope === 'project' ? `Project · ${projectName || 'project'}` : 'User'}
                </span>
                {skill.isBundled && (
                  <span className="inline-flex h-[18px] items-center rounded-full border border-[color-mix(in_srgb,var(--accent)_35%,transparent)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] px-2 text-[10.5px] font-medium text-[var(--accent)]">
                    Bundled
                  </span>
                )}
                {isReadOnly && (
                  <span className="provider-status-chip" title={skill.readOnlyReason}>
                    Read-only
                  </span>
                )}
                {isRemote && <span className="provider-status-chip">Remote</span>}
              </div>

              {skill.bundledUpdateAvailable && !isRemote && (
                <div className="mt-2">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void runAction('update-bundled', () => onUpdateBundled(skill))}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[color-mix(in_srgb,var(--accent)_45%,transparent)] bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_24%,transparent)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {busyAction === 'update-bundled' ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <ArrowUpCircle size={12} className="text-[var(--accent)]" />
                    )}
                    <span>Update to latest</span>
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={requestClose}
              aria-label="Close skill drawer"
              title="Close (Esc)"
              className="settings-item-action"
            >
              <X size={15} />
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <SkillProviderDropdown
                selection={providerSelection}
                onChange={(next) => void runAction('providers', () => onProviderChange(skill, next))}
                disabled={busyAction !== null || isReadOnly}
                shadowedProviders={shadowedProviders}
                compact
                align="left"
                label={`Models for ${skill.name}`}
              />
              <span className="font-[family-name:var(--font-mono)] text-[11px] text-[var(--text-muted)]">
                {skill.id}
              </span>
            </div>

            <label
              className="provider-toggle"
              title={
                isReadOnly
                  ? skill.readOnlyReason || 'Read-only skill cannot be modified'
                  : skill.enabled
                    ? 'Disable skill across all models'
                    : 'Enable skill'
              }
            >
              <input
                type="checkbox"
                checked={skill.enabled}
                disabled={busyAction !== null || isReadOnly}
                onChange={(event) => void runAction('toggle', () => onGlobalToggle(skill, event.target.checked))}
              />
              <span />
            </label>
          </div>
        </div>

        {/* Unsaved changes discard prompt */}
        {pendingDiscard && (
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/[0.11] px-5 py-2 text-[12px] text-amber-200">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <AlertTriangle size={13} className="shrink-0 text-amber-400" />
              Discard unsaved changes to {activeFile}?
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setPendingDiscard(null)}
                className="cursor-pointer rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                Keep editing
              </button>
              <button
                type="button"
                onClick={confirmDiscard}
                className="cursor-pointer rounded-[var(--radius-sm)] border-0 bg-amber-500 px-2.5 py-1 text-[11.5px] font-semibold text-black hover:bg-amber-400"
              >
                Discard
              </button>
            </div>
          </div>
        )}

        {/* Diagnostics banner */}
        {(diagnostics.length > 0 || (isReadOnly && skill.readOnlyReason)) && (
          <div className="shrink-0 flex flex-wrap gap-1.5 border-b border-[var(--border-subtle)] bg-white/[0.02] px-5 py-2.5">
            {isReadOnly && skill.readOnlyReason && (
              <div className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200">
                <AlertTriangle size={12} className="shrink-0 text-amber-400" />
                <span>{skill.readOnlyReason}</span>
              </div>
            )}
            {diagnostics.map((diag, index) => {
              const tone =
                diag.level === 'error'
                  ? 'border-red-500/35 bg-red-500/10 text-red-200'
                  : diag.level === 'warning'
                    ? 'border-amber-500/35 bg-amber-500/10 text-amber-200'
                    : 'border-[color-mix(in_srgb,var(--accent)_35%,transparent)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] text-[var(--text-secondary)]';
              return (
                <div
                  key={`${diag.code}-${index}`}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] leading-snug ${tone}`}
                >
                  {diag.level === 'error' ? (
                    <AlertCircle size={12} className="shrink-0 text-red-400" />
                  ) : diag.level === 'warning' ? (
                    <AlertTriangle size={12} className="shrink-0 text-amber-400" />
                  ) : (
                    <Info size={12} className="shrink-0 text-[var(--accent)]" />
                  )}
                  <span>{diag.message}</span>
                </div>
              );
            })}
          </div>
        )}

        {/* Tabs */}
        <div className="shrink-0 flex items-center justify-between border-b border-[var(--border-subtle)] px-5">
          <div className="flex items-center gap-1" role="tablist" aria-label="Skill view mode">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'preview'}
              onClick={() => requestTabChange('preview')}
              className={`relative inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent px-3 py-2.5 text-[12px] font-medium transition-colors ${
                tab === 'preview'
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
              }`}
            >
              <Eye size={13} />
              <span>Preview</span>
              {tab === 'preview' && (
                <span className="absolute inset-x-1 bottom-0 h-[2px] rounded-full bg-[var(--accent)]" />
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'edit'}
              disabled={!canEdit}
              title={
                isRemote
                  ? 'Editing remote skills is not supported directly'
                  : isReadOnly
                    ? skill.readOnlyReason || 'This skill is read-only'
                    : 'Edit skill files'
              }
              onClick={() => requestTabChange('edit')}
              className={`relative inline-flex items-center gap-1.5 border-0 bg-transparent px-3 py-2.5 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                tab === 'edit'
                  ? 'cursor-pointer text-[var(--text-primary)]'
                  : 'cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-secondary)]'
              }`}
            >
              <Edit3 size={13} />
              <span>Edit</span>
              {isDirty && <span className="h-1.5 w-1.5 rounded-full bg-amber-400" aria-label="Unsaved changes" />}
              {tab === 'edit' && (
                <span className="absolute inset-x-1 bottom-0 h-[2px] rounded-full bg-[var(--accent)]" />
              )}
            </button>
          </div>

          {tab === 'edit' && isDirty && (
            <span className="text-[11px] font-medium text-amber-300">Unsaved changes</span>
          )}
        </div>

        {/* Body */}
        {tab === 'preview' ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
            {/* Metadata cards */}
            <div className="grid grid-cols-3 gap-2.5">
              <div className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-white/[0.025] px-3 py-2">
                <div className="text-[10.5px] font-medium text-[var(--text-muted)]">Prompt footprint</div>
                <div className="mt-0.5 text-[13px] font-semibold tabular-nums text-[var(--text-primary)]">
                  ~{promptTokens} tokens
                </div>
              </div>
              <div className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-white/[0.025] px-3 py-2">
                <div className="text-[10.5px] font-medium text-[var(--text-muted)]">Size</div>
                <div className="mt-0.5 text-[13px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {skill.files} file{skill.files === 1 ? '' : 's'} · {formatBytes(skill.bytes)}
                </div>
              </div>
              <div className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-white/[0.025] px-3 py-2">
                <div className="text-[10.5px] font-medium text-[var(--text-muted)]">Usage</div>
                <div className="mt-0.5 truncate text-[12px] font-semibold text-[var(--text-primary)]">
                  {(skill.usageCount ?? 0) > 0
                    ? `Used ${skill.usageCount}× · ${formatLastUsed(skill.lastUsedAt)}`
                    : 'Not recorded yet'}
                </div>
              </div>
            </div>

            {/* Description summary */}
            {skill.description && (
              <div className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-white/[0.02] px-3.5 py-2.5">
                <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-[0.04em] text-[var(--text-muted)]">
                  Description
                </div>
                <p className="m-0 text-[12.5px] leading-[1.5] text-[var(--text-primary)]">{skill.description}</p>
              </div>
            )}

            {/* SKILL.md rendered body */}
            <div className="rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-base)_48%,transparent)] p-4">
              <div className="mb-2.5 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
                <span className="inline-flex items-center gap-1.5 font-[family-name:var(--font-mono)] text-[11px] font-medium text-[var(--text-secondary)]">
                  <FileText size={12} className="text-[var(--text-muted)]" />
                  SKILL.md
                </span>
                {canEdit && (
                  <button
                    type="button"
                    onClick={() => requestSelectFile('SKILL.md', true)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-white/[0.06] hover:text-[var(--text-primary)]"
                  >
                    <Edit3 size={11} />
                    Edit
                  </button>
                )}
              </div>

              {isRemote ? (
                <p className="m-0 text-[12px] leading-relaxed text-[var(--text-muted)]">
                  Full <code className="font-[family-name:var(--font-mono)]">SKILL.md</code> preview and inline editing
                  are available for local skills.
                </p>
              ) : isReadOnly ? (
                <p className="m-0 text-[12px] leading-relaxed text-[var(--text-muted)]">
                  {skill.readOnlyReason || 'This skill cannot be read from disk.'}
                </p>
              ) : loadingContent ? (
                <div className="flex items-center gap-2 py-4 text-[12px] text-[var(--text-muted)]">
                  <Loader2 size={13} className="animate-spin" />
                  Loading SKILL.md…
                </div>
              ) : contentError ? (
                <div className="rounded bg-red-500/10 px-3 py-2 text-[12px] text-red-300">{contentError}</div>
              ) : (
                <>
                  {truncated && (
                    <div className="mb-2.5 rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                      Preview truncated because this file is large. Open in the Code tab to view the full file.
                    </div>
                  )}
                  <SkillMarkdownPreview content={skillMdContent} />
                </>
              )}
            </div>

            {/* Locations & symlinks */}
            {locations.length > 0 && (
              <div className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-white/[0.02]">
                <button
                  type="button"
                  onClick={() => setLocationsOpen((open) => !open)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[11.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <span className="inline-flex items-center gap-1.5">
                    {locationsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>Locations &amp; symlinks</span>
                    <span className="rounded-full bg-white/[0.07] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--text-muted)]">
                      {locations.length}
                    </span>
                  </span>
                </button>
                {locationsOpen && (
                  <div className="border-t border-[var(--border-subtle)] px-3 py-2 space-y-1.5">
                    {locations.map((loc, idx) => {
                      const providersList = (loc.providers ?? [loc.provider])
                        .map((p) => PROVIDER_LABELS[p])
                        .join(' + ');
                      return (
                        <div
                          key={`${loc.root}-${loc.path}-${idx}`}
                          className="flex flex-wrap items-center justify-between gap-2 text-[11px]"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                loc.enabled ? 'bg-emerald-400' : 'bg-white/25'
                              }`}
                            />
                            <span
                              className="truncate font-[family-name:var(--font-mono)] text-[var(--text-secondary)]"
                              title={loc.path}
                            >
                              {shortenHome(loc.path, homeDir)}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {loc.isSymlink && (
                              <span className="inline-flex items-center gap-1 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                <Link2 size={10} />
                                symlink
                              </span>
                            )}
                            <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                              {providersList}
                            </span>
                            {!loc.enabled && (
                              <span className="rounded bg-white/[0.04] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                inactive
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {skill.isExternalSymlink && skill.canonicalPath && (
                      <div className="pt-1 text-[10.5px] text-[var(--text-muted)]">
                        Target:{' '}
                        <span className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]">
                          {shortenHome(skill.canonicalPath, homeDir)}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Files in skill */}
            {!isRemote && files.length > 0 && (
              <div className="rounded-[var(--radius-sm)] border border-[var(--border-subtle)] bg-white/[0.02]">
                <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11.5px] font-medium text-[var(--text-secondary)]">
                  Files in skill ({files.length})
                </div>
                <div className="divide-y divide-[var(--border-subtle)]">
                  {files.map((file) => {
                    const clickable = file.editable && canEdit;
                    return (
                      <button
                        key={file.relPath}
                        type="button"
                        disabled={!clickable}
                        onClick={() => {
                          if (clickable) requestSelectFile(file.relPath, true);
                        }}
                        className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[11.5px] transition-colors ${
                          clickable
                            ? 'cursor-pointer hover:bg-white/[0.04] text-[var(--text-primary)]'
                            : 'cursor-default text-[var(--text-muted)]'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <FileCode2 size={12} className="shrink-0 text-[var(--text-muted)]" />
                          <span className="truncate font-[family-name:var(--font-mono)]">{file.relPath}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-2 text-[10.5px] tabular-nums text-[var(--text-muted)]">
                          <span>{formatBytes(file.size)}</span>
                          {clickable && <span className="text-[var(--accent)]">Edit</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        ) : (
          /* Edit tab */
          <div className="flex min-h-0 flex-1 flex-col px-5 py-3.5">
            {/* File selector bar */}
            {editableFiles.length > 1 && (
              <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
                {editableFiles.map((file) => {
                  const selected = file.relPath === activeFile;
                  return (
                    <button
                      key={file.relPath}
                      type="button"
                      onClick={() => requestSelectFile(file.relPath)}
                      className={`cursor-pointer rounded-[var(--radius-sm)] border px-2 py-1 font-[family-name:var(--font-mono)] text-[11px] transition-colors ${
                        selected
                          ? 'border-[color-mix(in_srgb,var(--accent)_50%,transparent)] bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-white/[0.025] text-[var(--text-muted)] hover:border-[var(--border-default)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {file.relPath}
                    </button>
                  );
                })}
              </div>
            )}

            {saveError && (
              <div className="mb-2.5 rounded-[var(--radius-sm)] border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11.5px] text-red-200">
                {saveError}
              </div>
            )}
            {saveNotice && !saveError && !isDirty && (
              <div className="mb-2.5 flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-[11.5px] text-emerald-200">
                <Check size={12} />
                <span>{saveNotice}</span>
              </div>
            )}

            {activeFileTruncated && (
              <div className="mb-2.5 rounded-[var(--radius-sm)] border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-200">
                This file is too large for inline editing and was truncated. Open it in the Code tab to edit safely.
              </div>
            )}

            <div className="relative min-h-0 flex-1">
              {loadingFile ? (
                <div className="flex h-full items-center justify-center gap-2 text-[12px] text-[var(--text-muted)]">
                  <Loader2 size={14} className="animate-spin" />
                  Loading {activeFile}…
                </div>
              ) : (
                <textarea
                  value={draftText}
                  readOnly={activeFileTruncated}
                  onChange={(event) => {
                    if (activeFileTruncated) return;
                    setDraftText(event.target.value);
                    if (saveNotice) setSaveNotice(null);
                  }}
                  spellCheck={false}
                  aria-label={`Edit ${activeFile}`}
                  className="h-full w-full resize-none rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-base)] p-3 font-[family-name:var(--font-mono)] text-[12px] leading-[1.55] text-[var(--text-primary)] outline-none focus:border-[color-mix(in_srgb,var(--accent)_55%,transparent)]"
                />
              )}
            </div>

            <div className="mt-3 flex items-center justify-between gap-2">
              <span className="font-[family-name:var(--font-mono)] text-[11px] text-[var(--text-muted)]">
                {activeFile} · ⌘S to save
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!isDirty || saving}
                  onClick={() => {
                    setDraftText(savedText);
                    setSaveError(null);
                    setPendingDiscard(null);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-transparent px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-white/[0.06] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <RotateCcw size={12} />
                  Revert
                </button>
                <button
                  type="button"
                  disabled={!isDirty || saving}
                  onClick={() => void handleSave()}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border-0 bg-[linear-gradient(135deg,var(--accent-strong),var(--accent-deep))] px-3 py-1.5 text-[11.5px] font-medium text-[var(--on-accent)] transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
                  Save
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Footer action bar */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-surface)_55%,var(--bg-raised))] px-5 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {!isRemote && !isReadOnly && skill.scope === 'user' && projectDir && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void runAction('copy-scope', () => onCopyToScope(skill, 'project', false))}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-white/[0.03] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-white/[0.07] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Copy size={12} />
                <span className="max-w-[140px] truncate">Copy to {projectName || 'project'}</span>
              </button>
            )}
            {!isRemote && !isReadOnly && skill.scope === 'project' && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void runAction('copy-scope', () => onCopyToScope(skill, 'user', false))}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-white/[0.03] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-white/[0.07] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Copy size={12} />
                <span>Copy to User</span>
              </button>
            )}

            {!isRemote && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void runAction('export', () => onExportZip(skill))}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-white/[0.03] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-white/[0.07] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Download size={12} />
                <span>Export .zip</span>
              </button>
            )}

            {remoteMachines.length > 0 && !isRemote && skill.scope === 'user' && (
              <div className="relative" ref={pushMenuRef}>
                <button
                  type="button"
                  disabled={busyAction !== null}
                  aria-haspopup="menu"
                  aria-expanded={pushMenuOpen}
                  onClick={() => setPushMenuOpen((open) => !open)}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-white/[0.03] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-white/[0.07] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <Send size={11} />
                  <span>Push to machine</span>
                  <ChevronDown size={11} className="opacity-65" />
                </button>
                {pushMenuOpen && (
                  <div
                    role="menu"
                    className="absolute bottom-[calc(100%+6px)] left-0 z-[160] min-w-[200px] rounded-[var(--radius-md)] border border-[var(--border-strong)] bg-[var(--bg-surface)] py-1 shadow-[var(--shadow-lg)]"
                  >
                    {remoteMachines.map((machine) => {
                      const online = machine.status === 'online' || machine.status === 'connected';
                      return (
                        <button
                          key={machine.id}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setPushMenuOpen(false);
                            void runAction(`push-${machine.id}`, () => onPushToRemote(skill, machine.id));
                          }}
                          className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left text-[12px] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Laptop size={12} className="shrink-0 text-[var(--text-muted)]" />
                            <span className="truncate">{machine.name}</span>
                          </span>
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                              online ? 'bg-emerald-400' : 'bg-white/25'
                            }`}
                            title={machine.status}
                          />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1">
            {!isRemote && (
              <button
                type="button"
                disabled={!canOpenInEditor}
                title={
                  canOpenInEditor
                    ? 'Open SKILL.md in Code tab'
                    : skill.readOnlyReason || 'Cannot open SKILL.md in editor'
                }
                onClick={() => onOpenInEditor(skill)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-sm)] border-0 bg-transparent px-2 py-1.5 text-[11.5px] font-medium text-[var(--text-muted)] transition-colors hover:bg-white/[0.07] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <Code2 size={13} />
                <span>Open in Code tab</span>
              </button>
            )}
            {!isRemote && (
              <button
                type="button"
                disabled={busyAction !== null}
                title="Reveal in file manager"
                onClick={() => void runAction('reveal', () => onReveal(skill))}
                className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-sm)] border-0 bg-transparent px-2 py-1.5 text-[11.5px] font-medium text-[var(--text-muted)] transition-colors hover:bg-white/[0.07] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <FolderOpen size={13} />
                <span>Reveal</span>
              </button>
            )}
            {!isReadOnly && (
              <button
                type="button"
                disabled={busyAction !== null}
                title="Delete skill"
                onClick={() => void runAction('delete', () => onDelete(skill))}
                className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-sm)] border-0 bg-transparent px-2 py-1.5 text-[11.5px] font-medium text-[var(--text-muted)] transition-colors hover:bg-red-500/15 hover:text-[var(--danger)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <Trash2 size={13} />
                <span>Delete</span>
              </button>
            )}
          </div>
        </div>
      </aside>
    </div>
  );

  return createPortal(drawer, document.body);
};
