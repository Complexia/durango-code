import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';
import {
  AlertCircle,
  CalendarClock,
  Check,
  Clock,
  FlaskConical,
  History,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  SquarePen,
  Trash2,
  X,
} from 'lucide-react';
import { relativeBotTime } from '../bots';
import {
  createBotRoutine,
  deleteBotRoutine,
  formatRoutineSchedule,
  formatUpcomingCountdown,
  listBotRoutineRuns,
  listBotRoutines,
  runBotRoutine,
  updateBotRoutine,
  type BotRoutine,
  type BotRoutineInput,
  type BotRoutineRun,
  type BotRoutineSchedule,
} from './botApiClient';
import { formatBotProviderLabel } from './botLiveStore';

const WEEKDAYS: ReadonlyArray<{ day: number; label: string }> = [
  { day: 1, label: 'Mon' },
  { day: 2, label: 'Tue' },
  { day: 3, label: 'Wed' },
  { day: 4, label: 'Thu' },
  { day: 5, label: 'Fri' },
  { day: 6, label: 'Sat' },
  { day: 0, label: 'Sun' },
];

const localTimeZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};

const toDatetimeLocal = (ms: number): string => {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

const formatRunDuration = (ms: number | null | undefined): string => {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1_000)}s`;
};

const outcomeBadgeClass = (outcome: string): string => {
  switch (outcome) {
    case 'replied':
      return 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/25';
    case 'silent':
      return 'bg-white/[0.06] text-neutral-300 ring-1 ring-white/10';
    case 'dry_run':
      return 'bg-violet-500/15 text-violet-300 ring-1 ring-violet-400/25';
    case 'failed':
      return 'bg-red-500/15 text-red-300 ring-1 ring-red-400/25';
    case 'running':
      return 'bg-sky-500/15 text-sky-300 ring-1 ring-sky-400/25';
    default:
      return 'bg-white/[0.06] text-neutral-400 ring-1 ring-white/10';
  }
};

type RoutineFormDraft = {
  title: string;
  instructions: string;
  scheduleKind: 'daily' | 'interval' | 'once';
  localTime: string;
  days: number[];
  everyMinutes: number;
  onceAt: string;
  useMainModel: boolean;
};

const emptyDraft = (): RoutineFormDraft => ({
  title: '',
  instructions: '',
  scheduleKind: 'daily',
  localTime: '09:00',
  days: [1, 2, 3, 4, 5],
  everyMinutes: 60,
  onceAt: toDatetimeLocal(Date.now() + 60 * 60_000),
  useMainModel: false,
});

const draftFromRoutine = (routine: BotRoutine): RoutineFormDraft => {
  const base = emptyDraft();
  base.title = routine.title;
  base.instructions = routine.instructions;
  base.useMainModel = routine.useMainModel === true;
  if (routine.schedule.kind === 'daily') {
    base.scheduleKind = 'daily';
    base.localTime = routine.schedule.localTime || '09:00';
    base.days = routine.schedule.days.length ? routine.schedule.days : [1, 2, 3, 4, 5];
  } else if (routine.schedule.kind === 'interval') {
    base.scheduleKind = 'interval';
    base.everyMinutes = Math.max(15, routine.schedule.everyMinutes || 60);
  } else {
    base.scheduleKind = 'once';
    base.onceAt = toDatetimeLocal(routine.schedule.at || Date.now() + 60 * 60_000);
  }
  return base;
};

const buildScheduleFromDraft = (draft: RoutineFormDraft): BotRoutineSchedule | null => {
  if (draft.scheduleKind === 'interval') {
    const mins = Math.max(15, Math.min(10_080, Math.round(Number(draft.everyMinutes) || 60)));
    return { kind: 'interval', everyMinutes: mins };
  }
  if (draft.scheduleKind === 'once') {
    const at = Date.parse(draft.onceAt);
    if (!Number.isFinite(at)) return null;
    return { kind: 'once', at };
  }
  const days = draft.days.length ? [...new Set(draft.days)].sort((a, b) => a - b) : [0, 1, 2, 3, 4, 5, 6];
  return {
    kind: 'daily',
    localTime: /^\d{2}:\d{2}$/.test(draft.localTime) ? draft.localTime : '09:00',
    days,
    timeZone: localTimeZone(),
  };
};

export const BotRoutinesModal: React.FC<{
  botId: string;
  botName: string;
  onClose: () => void;
  onTriggered?: () => void;
}> = ({ botId, botName, onClose, onTriggered }) => {
  const [tab, setTab] = useState<'routines' | 'runs'>('routines');
  const [routines, setRoutines] = useState<BotRoutine[]>([]);
  const [runs, setRuns] = useState<BotRoutineRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [runsLoading, setRunsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [filterRoutineId, setFilterRoutineId] = useState<string>('');
  const [editingId, setEditingId] = useState<string | 'new' | null>(null);
  const [draft, setDraft] = useState<RoutineFormDraft>(emptyDraft);
  const [saving, setSaving] = useState(false);
  const [busyRoutineId, setBusyRoutineId] = useState<string | null>(null);

  const loadRoutines = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await listBotRoutines(botId);
    setLoading(false);
    if (!res.ok) {
      setUnavailable(res.unavailable === true);
      setError(res.error);
      return;
    }
    setUnavailable(false);
    setRoutines(res.routines);
  }, [botId]);

  const loadRuns = useCallback(
    async (routineId?: string) => {
      setRunsLoading(true);
      const res = await listBotRoutineRuns(botId, {
        ...(routineId ? { routineId } : {}),
        limit: 40,
      });
      setRunsLoading(false);
      if (res.ok) {
        setRuns(res.runs);
      } else if (!unavailable) {
        setError(res.error);
      }
    },
    [botId, unavailable]
  );

  useEffect(() => {
    void loadRoutines();
  }, [loadRoutines]);

  useEffect(() => {
    if (tab === 'runs') {
      void loadRuns(filterRoutineId || undefined);
    }
  }, [tab, filterRoutineId, loadRuns]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  const routineTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of routines) map.set(r.id, r.title);
    return map;
  }, [routines]);

  const openCreate = () => {
    setEditingId('new');
    setDraft(emptyDraft());
    setError(null);
  };

  const openEdit = (routine: BotRoutine) => {
    setEditingId(routine.id);
    setDraft(draftFromRoutine(routine));
    setError(null);
  };

  const handleSave = async () => {
    const title = draft.title.trim();
    const instructions = draft.instructions.trim();
    if (!title) {
      setError('Enter a title for this routine.');
      return;
    }
    if (!instructions) {
      setError('Enter instructions for what the bot should do when this routine fires.');
      return;
    }
    const schedule = buildScheduleFromDraft(draft);
    if (!schedule) {
      setError('Pick a valid schedule date and time.');
      return;
    }
    const payload: BotRoutineInput = {
      title: title.slice(0, 120),
      instructions: instructions.slice(0, 8_000),
      schedule,
      useMainModel: draft.useMainModel,
    };
    setSaving(true);
    setError(null);
    const res =
      editingId === 'new'
        ? await createBotRoutine(botId, { ...payload, enabled: true })
        : await updateBotRoutine(botId, editingId!, payload);
    setSaving(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    toast.success(editingId === 'new' ? 'Routine created' : 'Routine updated');
    setEditingId(null);
    await loadRoutines();
  };

  const handleToggleEnabled = async (routine: BotRoutine) => {
    setBusyRoutineId(routine.id);
    const res = await updateBotRoutine(botId, routine.id, { enabled: !routine.enabled });
    setBusyRoutineId(null);
    if (!res.ok) {
      toast.error(res.error);
      return;
    }
    setRoutines((prev) => prev.map((r) => (r.id === routine.id ? { ...r, enabled: !routine.enabled } : r)));
  };

  const handleDelete = async (routine: BotRoutine) => {
    setBusyRoutineId(routine.id);
    const res = await deleteBotRoutine(botId, routine.id);
    setBusyRoutineId(null);
    if (!res.ok) {
      toast.error(res.error);
      return;
    }
    toast.success(`Deleted "${routine.title}"`);
    setRoutines((prev) => prev.filter((r) => r.id !== routine.id));
  };

  const handleRun = async (routine: BotRoutine, dryRun: boolean) => {
    setBusyRoutineId(routine.id);
    const res = await runBotRoutine(botId, routine.id, { dryRun });
    setBusyRoutineId(null);
    if (!res.ok) {
      toast.error(res.error);
      return;
    }
    toast.success(dryRun ? `Dry run started for "${routine.title}"` : `Running "${routine.title}" now`);
    onTriggered?.();
    if (tab === 'runs') void loadRuns(filterRoutineId || undefined);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px] bots-font"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Routines for ${botName}`}
        className="relative flex max-h-[84vh] w-full max-w-[740px] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#18181b] text-neutral-100 shadow-[0_24px_64px_rgb(0_0_0_/_0.65)]"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-white/[0.06] text-sky-300 ring-1 ring-white/10">
              <CalendarClock size={16} />
            </span>
            <div className="min-w-0">
              <h2 className="truncate text-[15px] font-semibold text-neutral-100">Routines · {botName}</h2>
              <p className="truncate text-[11.5px] text-neutral-400">
                Schedules, one-click test runs, and execution history
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => (tab === 'routines' ? void loadRoutines() : void loadRuns(filterRoutineId || undefined))}
              title="Refresh"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-neutral-400 hover:bg-white/[0.07] hover:text-neutral-100"
            >
              <RefreshCw size={13} className={loading || runsLoading ? 'animate-spin' : ''} />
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

        {/* Sub-tabs + New Routine button */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/[0.06] px-5 py-2">
          <div className="inline-flex rounded-lg bg-white/[0.04] p-0.5 ring-1 ring-white/[0.07]">
            <button
              type="button"
              onClick={() => setTab('routines')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition-colors ${
                tab === 'routines' ? 'bg-white/[0.12] text-white' : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <Clock size={12} />
              Schedules ({routines.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('runs')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition-colors ${
                tab === 'runs' ? 'bg-white/[0.12] text-white' : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <History size={12} />
              Run History
            </button>
          </div>

          {tab === 'routines' && !editingId && !unavailable && (
            <button
              type="button"
              onClick={openCreate}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-neutral-100 px-2.5 text-[12px] font-medium text-neutral-900 hover:bg-white"
            >
              <Plus size={13} />
              New routine
            </button>
          )}

          {tab === 'runs' && routines.length > 0 && (
            <select
              aria-label="Filter runs by routine"
              value={filterRoutineId}
              onChange={(e) => setFilterRoutineId(e.target.value)}
              className="h-7 rounded-lg border border-white/10 bg-[#202024] px-2 text-[11.5px] text-neutral-200 outline-none focus:border-white/25"
            >
              <option value="">All routines</option>
              {routines.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.title}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {error && (
            <div className="mb-3 flex items-start gap-2 rounded-xl bg-amber-500/10 px-3 py-2.5 text-[12px] text-amber-200 ring-1 ring-amber-400/25">
              <AlertCircle size={14} className="mt-0.5 shrink-0 text-amber-300" />
              <div className="min-w-0 flex-1">
                <div>{error}</div>
                {unavailable && (
                  <div className="mt-1 text-[11px] text-neutral-400">
                    Routine schedules and run history require the signed-in Durango server API to be reachable.
                  </div>
                )}
              </div>
            </div>
          )}

          {editingId ? (
            <div className="space-y-3 rounded-xl border border-white/10 bg-white/[0.025] p-4">
              <div className="flex items-center justify-between">
                <h3 className="text-[13.5px] font-semibold text-neutral-100">
                  {editingId === 'new' ? 'Create routine' : 'Edit routine'}
                </h3>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setEditingId(null)}
                  className="text-[12px] text-neutral-400 hover:text-neutral-200"
                >
                  Cancel
                </button>
              </div>

              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-neutral-400" htmlFor="routine-title">
                  Title
                </label>
                <input
                  id="routine-title"
                  value={draft.title}
                  onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
                  placeholder="e.g. Morning PR & CI digest"
                  maxLength={120}
                  className="h-9 w-full rounded-lg bg-white/[0.04] px-3 text-[13px] text-neutral-100 ring-1 ring-white/10 outline-none placeholder:text-neutral-500 focus:ring-white/25"
                />
              </div>

              <div>
                <span className="mb-1 block text-[11.5px] font-medium text-neutral-400">Schedule</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {(['daily', 'interval', 'once'] as const).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      onClick={() => setDraft((prev) => ({ ...prev, scheduleKind: kind }))}
                      className={`rounded-lg px-2.5 py-1 text-[12px] font-medium transition-colors ${
                        draft.scheduleKind === kind
                          ? 'bg-white/[0.14] text-white ring-1 ring-white/25'
                          : 'bg-white/[0.04] text-neutral-400 hover:bg-white/[0.08] hover:text-neutral-200'
                      }`}
                    >
                      {kind === 'daily' ? 'Daily / Weekly' : kind === 'interval' ? 'Repeating interval' : 'One-time'}
                    </button>
                  ))}
                </div>

                {draft.scheduleKind === 'daily' && (
                  <div className="mt-2.5 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="flex items-center gap-1.5 text-[12px] text-neutral-300">
                        <span className="text-neutral-500">Time</span>
                        <input
                          type="time"
                          value={draft.localTime}
                          onChange={(e) => setDraft((prev) => ({ ...prev, localTime: e.target.value }))}
                          className="rounded-md border border-white/10 bg-white/[0.05] px-2 py-1 text-[12px] text-neutral-100 outline-none focus:border-white/25"
                        />
                      </label>
                      <span className="text-[11px] text-neutral-500">{localTimeZone()}</span>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {WEEKDAYS.map(({ day, label }) => {
                        const active = draft.days.includes(day);
                        return (
                          <button
                            key={day}
                            type="button"
                            onClick={() =>
                              setDraft((prev) => ({
                                ...prev,
                                days: active ? prev.days.filter((d) => d !== day) : [...prev.days, day],
                              }))
                            }
                            className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                              active
                                ? 'bg-sky-500/20 text-sky-200 ring-1 ring-sky-400/35'
                                : 'bg-white/[0.04] text-neutral-500 hover:text-neutral-300'
                            }`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {draft.scheduleKind === 'interval' && (
                  <div className="mt-2.5 flex items-center gap-2 text-[12px] text-neutral-300">
                    <span className="text-neutral-500">Every</span>
                    <input
                      type="number"
                      min={15}
                      max={10080}
                      value={draft.everyMinutes}
                      onChange={(e) => setDraft((prev) => ({ ...prev, everyMinutes: Number(e.target.value) }))}
                      className="h-8 w-24 rounded-md border border-white/10 bg-white/[0.05] px-2 text-[12.5px] text-neutral-100 outline-none focus:border-white/25"
                    />
                    <span className="text-neutral-400">minutes (min 15)</span>
                  </div>
                )}

                {draft.scheduleKind === 'once' && (
                  <div className="mt-2.5 flex items-center gap-2 text-[12px] text-neutral-300">
                    <span className="text-neutral-500">Run at</span>
                    <input
                      type="datetime-local"
                      value={draft.onceAt}
                      onChange={(e) => setDraft((prev) => ({ ...prev, onceAt: e.target.value }))}
                      className="rounded-md border border-white/10 bg-white/[0.05] px-2 py-1 text-[12px] text-neutral-100 outline-none focus:border-white/25"
                    />
                  </div>
                )}
              </div>

              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-neutral-400" htmlFor="routine-instructions">
                  Instructions
                </label>
                <textarea
                  id="routine-instructions"
                  value={draft.instructions}
                  onChange={(e) => setDraft((prev) => ({ ...prev, instructions: e.target.value }))}
                  rows={4}
                  maxLength={8_000}
                  placeholder="What should the bot check, summarize, or execute when this routine runs?"
                  className="w-full resize-none rounded-lg bg-white/[0.04] px-3 py-2 text-[12.5px] leading-relaxed text-neutral-100 ring-1 ring-white/10 outline-none placeholder:text-neutral-500 focus:ring-white/25"
                />
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-[12px] text-neutral-300">
                <input
                  type="checkbox"
                  checked={draft.useMainModel}
                  onChange={(e) => setDraft((prev) => ({ ...prev, useMainModel: e.target.checked }))}
                  className="rounded border-white/20 bg-white/5"
                />
                <span>Use bot&apos;s main model (instead of the faster routine model)</span>
              </label>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setEditingId(null)}
                  className="h-8 rounded-lg px-3 text-[12.5px] text-neutral-400 hover:bg-white/[0.06] hover:text-neutral-100"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-neutral-100 px-3.5 text-[12.5px] font-medium text-neutral-900 hover:bg-white disabled:opacity-45"
                >
                  {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                  {editingId === 'new' ? 'Create routine' : 'Save routine'}
                </button>
              </div>
            </div>
          ) : tab === 'routines' ? (
            loading ? (
              <div className="flex items-center justify-center py-12 text-[13px] text-neutral-500">
                <Loader2 size={15} className="mr-2 animate-spin" /> Loading routines…
              </div>
            ) : routines.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-white/10 py-10 text-center">
                <CalendarClock size={22} className="text-neutral-500" />
                <div className="mt-2 text-[13px] font-medium text-neutral-200">No routines scheduled</div>
                <p className="mt-1 max-w-[360px] text-[12px] text-neutral-500">
                  Schedule recurring checks, morning briefings, or one-off reminders for {botName}.
                </p>
                {!unavailable && (
                  <button
                    type="button"
                    onClick={openCreate}
                    className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-lg bg-white/[0.08] px-3 text-[12px] font-medium text-neutral-100 hover:bg-white/[0.14]"
                  >
                    <Plus size={13} /> New routine
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                {routines.map((routine) => {
                  const busy = busyRoutineId === routine.id;
                  return (
                    <div
                      key={routine.id}
                      className={`rounded-xl border p-3.5 transition-colors ${
                        routine.enabled
                          ? 'border-white/[0.09] bg-white/[0.03]'
                          : 'border-white/[0.05] bg-white/[0.015] opacity-75'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[13.5px] font-medium text-neutral-100">{routine.title}</span>
                            <span
                              className={`rounded-full px-1.5 py-px text-[10px] font-medium ${
                                routine.enabled
                                  ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/25'
                                  : 'bg-white/[0.06] text-neutral-400 ring-1 ring-white/10'
                              }`}
                            >
                              {routine.enabled ? 'Active' : 'Paused'}
                            </span>
                            {routine.useMainModel && (
                              <span className="rounded-full bg-sky-500/12 px-1.5 py-px text-[10px] text-sky-300">
                                Main model
                              </span>
                            )}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px] text-neutral-400">
                            <span>{formatRoutineSchedule(routine.schedule)}</span>
                            {routine.enabled && routine.nextRunAt && (
                              <span className="text-sky-300/90">Next {formatUpcomingCountdown(routine.nextRunAt)}</span>
                            )}
                            {routine.lastRunAt && <span>Last {relativeBotTime(routine.lastRunAt)}</span>}
                            {typeof routine.runCount === 'number' && routine.runCount > 0 && (
                              <span>{routine.runCount} runs</span>
                            )}
                          </div>
                          {routine.instructions && (
                            <p className="mt-1.5 line-clamp-2 text-[12px] leading-snug text-neutral-400">
                              {routine.instructions}
                            </p>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRun(routine, false)}
                            title="Run now"
                            className="inline-flex h-7 items-center gap-1 rounded-lg bg-white/[0.08] px-2 text-[11.5px] font-medium text-neutral-100 hover:bg-white/[0.15] disabled:opacity-45"
                          >
                            {busy ? <Loader2 size={11} className="animate-spin" /> : <Play size={11} />}
                            Run now
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRun(routine, true)}
                            title="Dry run (test without side effects)"
                            className="inline-flex h-7 items-center gap-1 rounded-lg bg-white/[0.04] px-2 text-[11.5px] text-neutral-300 ring-1 ring-white/[0.08] hover:bg-white/[0.09] disabled:opacity-45"
                          >
                            <FlaskConical size={11} />
                            Dry run
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleToggleEnabled(routine)}
                            title={routine.enabled ? 'Pause routine' : 'Resume routine'}
                            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-neutral-400 hover:bg-white/[0.07] hover:text-neutral-100 disabled:opacity-45"
                          >
                            {routine.enabled ? <Pause size={12} /> : <Play size={12} />}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => openEdit(routine)}
                            title="Edit routine"
                            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-neutral-400 hover:bg-white/[0.07] hover:text-neutral-100 disabled:opacity-45"
                          >
                            <SquarePen size={12} />
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDelete(routine)}
                            title="Delete routine"
                            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-neutral-400 hover:bg-red-500/15 hover:text-red-300 disabled:opacity-45"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : runsLoading ? (
            <div className="flex items-center justify-center py-12 text-[13px] text-neutral-500">
              <Loader2 size={15} className="mr-2 animate-spin" /> Loading run history…
            </div>
          ) : runs.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-white/10 py-10 text-center">
              <History size={22} className="text-neutral-500" />
              <div className="mt-2 text-[13px] font-medium text-neutral-200">No routine runs yet</div>
              <p className="mt-1 text-[12px] text-neutral-500">
                Completed, silent, dry-run, and failed executions will appear here with timing and model metadata.
              </p>
            </div>
          ) : (
            <div className="space-y-1.5">
              {runs.map((run) => (
                <div
                  key={run.id}
                  className="rounded-xl border border-white/[0.07] bg-white/[0.025] px-3.5 py-2.5 text-[12px]"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${outcomeBadgeClass(run.outcome)}`}>
                      {run.dryRun ? 'dry run' : run.outcome}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium text-neutral-200">
                      {run.routineTitle || routineTitleMap.get(run.routineId) || 'Routine'}
                    </span>
                    <span className="shrink-0 tabular-nums text-[11px] text-neutral-400">
                      {formatRunDuration(run.durationMs)}
                    </span>
                    <span className="shrink-0 text-[11px] text-neutral-500">{relativeBotTime(run.startedAt)}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-neutral-400">
                    {run.place && <span>{run.place === 'cloud' ? 'Cloud' : run.place}</span>}
                    {run.harness && <span>{formatBotProviderLabel(run.harness)}</span>}
                    {run.model && <span className="font-mono text-[10.5px] text-neutral-300">{run.model}</span>}
                  </div>
                  {run.errorSnippet && (
                    <div className="mt-1.5 rounded-lg bg-red-500/10 px-2.5 py-1.5 font-mono text-[11px] text-red-300 ring-1 ring-red-400/20">
                      {run.errorSnippet}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
