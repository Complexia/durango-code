import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';
import {
  AlertCircle,
  Brain,
  Check,
  Loader2,
  Minimize2,
  Plus,
  RefreshCw,
  SquarePen,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react';
import {
  compactBotContext,
  getBotContext,
  postBotContextAction,
  updateBotContext,
  type BotContextProjectNote,
  type BotContextSnapshot,
} from './botApiClient';

const formatTokens = (n: number | undefined): string => {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '0';
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(n));
};

type SectionKey = 'summary' | 'earlier' | 'workingMemory' | 'notes';

export const BotContextModal: React.FC<{
  botId: string;
  botName: string;
  onClose: () => void;
}> = ({ botId, botName, onClose }) => {
  const [snapshot, setSnapshot] = useState<BotContextSnapshot | null>(null);
  const [fallbackNotes, setFallbackNotes] = useState<BotContextProjectNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<SectionKey>('summary');

  // Inline editor state for <summary>, <earlier>, workingMemory
  const [editingField, setEditingField] = useState<'summary' | 'earlier' | 'workingMemory' | null>(null);
  const [editValue, setEditValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [compacting, setCompacting] = useState(false);

  // New project note input
  const [newNote, setNewNote] = useState('');
  const [addingNote, setAddingNote] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [ctxRes, projectRes] = await Promise.all([
      getBotContext(botId),
      window.orion?.getBotProject?.({ botId }).catch(() => null),
    ]);
    setLoading(false);
    if (projectRes?.ok && projectRes.project?.notes) {
      setFallbackNotes(
        projectRes.project.notes.map((n) => ({
          id: n.id,
          content: n.content,
          author: n.author,
          createdAt: n.createdAt,
        }))
      );
    }
    if (!ctxRes.ok) {
      setUnavailable(ctxRes.unavailable === true);
      setError(ctxRes.error);
      return;
    }
    setUnavailable(false);
    setSnapshot(ctxRes.context);
  }, [botId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving && !compacting) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [compacting, onClose, saving]);

  const startEdit = (field: 'summary' | 'earlier' | 'workingMemory') => {
    setEditingField(field);
    setEditValue(snapshot?.[field] ?? '');
  };

  const saveEdit = async () => {
    if (!editingField) return;
    setSaving(true);
    const res = await updateBotContext(botId, { [editingField]: editValue });
    setSaving(false);
    if (!res.ok) {
      toast.error(res.error);
      return;
    }
    if (res.context) {
      setSnapshot(res.context);
    } else {
      setSnapshot((prev) => (prev ? { ...prev, [editingField]: editValue } : prev));
    }
    setEditingField(null);
    toast.success('Context updated');
  };

  const handleCompact = async () => {
    setCompacting(true);
    const res = await compactBotContext(botId);
    setCompacting(false);
    if (!res.ok) {
      toast.error(res.error);
      return;
    }
    toast.success(res.message || 'Context compaction triggered');
    void load();
  };

  const handleAddNote = async () => {
    const content = newNote.trim();
    if (!content) return;
    setAddingNote(true);
    let ok = false;
    if (!unavailable) {
      const res = await postBotContextAction(botId, { action: 'add_note', content });
      if (res.ok) {
        ok = true;
        if (res.context) setSnapshot(res.context);
      }
    }
    if (!ok) {
      const fallback = await window.orion?.botProjectAction?.({ botId, action: 'add_note', content });
      if (fallback?.ok) ok = true;
      else toast.error(fallback?.error ?? 'Could not add note.');
    }
    setAddingNote(false);
    if (ok) {
      setNewNote('');
      toast.success('Project note added');
      void load();
    }
  };

  const handleDeleteNote = async (noteId: string) => {
    let ok = false;
    if (!unavailable) {
      const res = await postBotContextAction(botId, { action: 'delete_note', noteId });
      if (res.ok) {
        ok = true;
        if (res.context) setSnapshot(res.context);
      }
    }
    if (!ok) {
      const fallback = await window.orion?.botProjectAction?.({ botId, action: 'delete_note', noteId });
      if (fallback?.ok) ok = true;
      else toast.error(fallback?.error ?? 'Could not delete note.');
    }
    if (ok) void load();
  };

  const budget = snapshot?.tokenBudget;
  const pct = budget && budget.maxTokens > 0 ? Math.min(100, Math.round((budget.usedTokens / budget.maxTokens) * 100)) : 0;
  const notes = snapshot?.projectNotes?.length ? snapshot.projectNotes : fallbackNotes;

  const renderEditableSection = (
    field: 'summary' | 'earlier' | 'workingMemory',
    label: string,
    description: string
  ) => {
    const value = snapshot?.[field] ?? '';
    const isEditing = editingField === field;
    return (
      <div className="space-y-2.5">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="font-mono text-[12.5px] font-medium text-neutral-100">{label}</div>
            <div className="text-[11.5px] text-neutral-500">{description}</div>
          </div>
          {!isEditing && !unavailable && (
            <button
              type="button"
              onClick={() => startEdit(field)}
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg bg-white/[0.06] px-2.5 text-[11.5px] text-neutral-200 hover:bg-white/[0.12]"
            >
              <SquarePen size={11} />
              Edit
            </button>
          )}
        </div>
        {isEditing ? (
          <div className="space-y-2">
            <textarea
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              rows={10}
              className="w-full resize-y rounded-xl bg-white/[0.04] p-3 font-mono text-[12px] leading-relaxed text-neutral-100 ring-1 ring-white/15 outline-none focus:ring-white/30"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => setEditingField(null)}
                className="h-7 rounded-lg px-2.5 text-[12px] text-neutral-400 hover:bg-white/[0.06] hover:text-neutral-100"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void saveEdit()}
                className="inline-flex h-7 items-center gap-1 rounded-lg bg-neutral-100 px-3 text-[12px] font-medium text-neutral-900 hover:bg-white disabled:opacity-45"
              >
                {saving ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />}
                Save
              </button>
            </div>
          </div>
        ) : value.trim() ? (
          <pre className="max-h-[340px] overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-white/[0.07] bg-white/[0.025] p-3 font-mono text-[12px] leading-relaxed text-neutral-200">
            {value}
          </pre>
        ) : (
          <div className="rounded-xl border border-dashed border-white/[0.08] px-4 py-6 text-center text-[12px] text-neutral-500">
            Empty — nothing stored in {label} yet.
          </div>
        )}
      </div>
    );
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px] bots-font"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving && !compacting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Context and memory for ${botName}`}
        className="relative flex max-h-[84vh] w-full max-w-[740px] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#18181b] text-neutral-100 shadow-[0_24px_64px_rgb(0_0_0_/_0.65)]"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-white/[0.06] text-emerald-300 ring-1 ring-white/10">
              <Brain size={16} />
            </span>
            <div className="min-w-0">
              <h2 className="truncate text-[15px] font-semibold text-neutral-100">Context &amp; Memory · {botName}</h2>
              <p className="truncate text-[11.5px] text-neutral-400">
                Inspect token budget, edit rolling summaries, and compact conversation history
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={compacting || unavailable}
              onClick={() => void handleCompact()}
              title={
                budget && !budget.canCompact
                  ? 'Compact conversation context (currently below automatic threshold)'
                  : 'Compact conversation history now'
              }
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-white/[0.08] px-2.5 text-[12px] font-medium text-neutral-100 hover:bg-white/[0.14] disabled:opacity-40"
            >
              {compacting ? <Loader2 size={12} className="animate-spin" /> : <Minimize2 size={12} />}
              Compact
            </button>
            <button
              type="button"
              onClick={() => void load()}
              title="Refresh"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-neutral-400 hover:bg-white/[0.07] hover:text-neutral-100"
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
            </button>
            <button
              type="button"
              aria-label="Close"
              onClick={onClose}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-neutral-400 hover:bg-white/[0.07] hover:text-neutral-100"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* Token budget meter */}
        {budget && (
          <div className="shrink-0 border-b border-white/[0.06] bg-white/[0.02] px-5 py-3">
            <div className="flex items-center justify-between text-[12px]">
              <span className="font-medium text-neutral-200">Token budget</span>
              <span className="tabular-nums text-neutral-400">
                <strong className="text-neutral-100">{formatTokens(budget.usedTokens)}</strong> /{' '}
                {formatTokens(budget.maxTokens)} ({pct}%)
              </span>
            </div>
            <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-white/[0.07]">
              <div
                className={`h-full rounded-full transition-all ${
                  pct >= 85 ? 'bg-red-400' : pct >= 65 ? 'bg-amber-400' : 'bg-emerald-400'
                }`}
                style={{ width: `${pct}%` }}
              />
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-neutral-500">
              {typeof budget.earlierTokens === 'number' && <span>&lt;earlier&gt;: {formatTokens(budget.earlierTokens)}</span>}
              {typeof budget.summaryTokens === 'number' && <span>&lt;summary&gt;: {formatTokens(budget.summaryTokens)}</span>}
              {typeof budget.workingMemoryTokens === 'number' && (
                <span>workingMemory: {formatTokens(budget.workingMemoryTokens)}</span>
              )}
              {typeof budget.recentTokens === 'number' && <span>recent: {formatTokens(budget.recentTokens)}</span>}
              {typeof budget.projectNotesTokens === 'number' && (
                <span>notes: {formatTokens(budget.projectNotesTokens)}</span>
              )}
            </div>
          </div>
        )}

        {/* Tabs */}
        <div className="flex shrink-0 items-center gap-1 border-b border-white/[0.06] px-5 py-2">
          {(
            [
              { key: 'summary', label: '<summary>' },
              { key: 'earlier', label: '<earlier>' },
              { key: 'workingMemory', label: 'Working memory' },
              { key: 'notes', label: `Project notes (${notes.length})` },
            ] as const
          ).map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => {
                setActiveTab(item.key);
                setEditingField(null);
              }}
              className={`rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors ${
                activeTab === item.key ? 'bg-white/[0.12] text-white' : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {error && (
            <div className="mb-3 flex items-start gap-2 rounded-xl bg-amber-500/10 px-3 py-2 text-[12px] text-amber-200 ring-1 ring-amber-400/25">
              <AlertCircle size={14} className="mt-0.5 shrink-0 text-amber-300" />
              <div className="min-w-0 flex-1">
                <div>{error}</div>
                {unavailable && (
                  <div className="mt-0.5 text-[11px] text-neutral-400">
                    Token budget and server compaction require the signed-in Durango server API. Project notes remain
                    available below.
                  </div>
                )}
              </div>
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center py-12 text-[13px] text-neutral-500">
              <Loader2 size={15} className="mr-2 animate-spin" /> Loading context…
            </div>
          ) : activeTab === 'summary' ? (
            renderEditableSection('summary', '<summary>', 'Rolling summary of recent conversation turns and decisions.')
          ) : activeTab === 'earlier' ? (
            renderEditableSection('earlier', '<earlier>', 'Compressed long-horizon context compacted from earlier exchanges.')
          ) : activeTab === 'workingMemory' ? (
            renderEditableSection('workingMemory', 'workingMemory', 'Active facts, goals, and scratchpad notes kept hot across turns.')
          ) : (
            <div className="space-y-3">
              <div className="flex gap-2">
                <input
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleAddNote();
                    }
                  }}
                  placeholder="Add a durable project note…"
                  className="h-8 min-w-0 flex-1 rounded-lg bg-white/[0.04] px-3 text-[12.5px] text-neutral-100 ring-1 ring-white/10 outline-none placeholder:text-neutral-500 focus:ring-white/25"
                />
                <button
                  type="button"
                  disabled={addingNote || !newNote.trim()}
                  onClick={() => void handleAddNote()}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-neutral-100 px-3 text-[12px] font-medium text-neutral-900 hover:bg-white disabled:opacity-45"
                >
                  {addingNote ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
                  Add
                </button>
              </div>
              {notes.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-white/[0.08] py-8 text-center">
                  <StickyNote size={18} className="text-neutral-500" />
                  <div className="mt-1.5 text-[12.5px] text-neutral-400">No project notes yet</div>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {notes.map((note) => (
                    <div
                      key={note.id}
                      className="flex items-start gap-2 rounded-xl border border-white/[0.07] bg-white/[0.025] px-3 py-2 text-[12.5px] text-neutral-200"
                    >
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed">
                        {note.content}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleDeleteNote(note.id)}
                        title="Delete note"
                        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-neutral-500 hover:bg-red-500/15 hover:text-red-300"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
