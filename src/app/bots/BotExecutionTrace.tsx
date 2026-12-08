import React, { useState } from 'react';
import { Check, ChevronDown, ChevronRight, Cloud, Cpu, Laptop, Loader2, Wrench } from 'lucide-react';
import {
  LOCAL_BOT_PLACE,
  type BotReplyTrace,
  type DesktopBotLive,
  type DesktopBotMessage,
} from '../bots';
import { THIS_DEVICE } from './botCaches';
import { formatBotProviderLabel } from './botLiveStore';

const formatDuration = (ms: number | null | undefined): string => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1_000);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
};

const shortModelName = (model: string | null | undefined): string => {
  if (!model) return '';
  const tail = model.split('/').pop() ?? model;
  return tail.replace(/^(anthropic|openai|google|xai|antigravity):/i, '');
};

const placeDisplay = (place: string | null | undefined, via?: string | null): { label: string; isCloud: boolean } => {
  if (place === LOCAL_BOT_PLACE || place === 'machine') return { label: THIS_DEVICE, isCloud: false };
  if (place === 'cloud') return { label: 'Cloud', isCloud: true };
  if (place && place.startsWith('machine:')) return { label: via?.replace(/^via\s+/i, '') || 'Machine', isCloud: false };
  if (via) return { label: via.replace(/^via\s+/i, ''), isCloud: /cloud/i.test(via) };
  return { label: 'Cloud', isCloud: true };
};

/** Derives an execution trace from a stored message's metadata, captured local IPC trace, or `via` label. */
export function resolveMessageTrace(
  message: Pick<DesktopBotMessage, 'authorLabel' | 'trace'>,
  capturedTrace?: BotReplyTrace | null
): BotReplyTrace | null {
  const base = message.trace ?? capturedTrace ?? null;
  const via = message.authorLabel?.startsWith('via ') ? message.authorLabel : null;
  if (!base && !via) return null;
  if (!base) {
    return {
      place: /cloud/i.test(via!) ? 'cloud' : `machine:${via!.slice(4)}`,
      harness: null,
      model: null,
      durationMs: null,
      toolCalls: [],
    };
  }
  return base;
}

/** Expandable glass-box execution trace pill rendered on completed bot replies. */
export const BotExecutionTracePill: React.FC<{
  trace: BotReplyTrace;
  viaLabel?: string | null;
}> = ({ trace, viaLabel }) => {
  const [open, setOpen] = useState(false);
  const { label: placeLabel, isCloud } = placeDisplay(trace.place, viaLabel);
  const harnessLabel = formatBotProviderLabel(trace.harness);
  const modelLabel = shortModelName(trace.model);
  const tools = trace.toolCalls ?? [];
  const durationLabel = formatDuration(trace.durationMs);

  const summaryBits = [
    placeLabel,
    harnessLabel,
    modelLabel,
    tools.length > 0 ? `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}` : '',
    durationLabel,
  ].filter(Boolean);

  return (
    <div className="mt-1.5">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-white/[0.04] px-2 py-0.5 text-[11px] text-neutral-400 ring-1 ring-white/[0.07] transition-colors hover:bg-white/[0.08] hover:text-neutral-200"
      >
        {isCloud ? <Cloud size={10} className="shrink-0 text-sky-400/80" /> : <Laptop size={10} className="shrink-0 text-emerald-400/85" />}
        <span className="truncate">{summaryBits.join(' · ')}</span>
        {open ? <ChevronDown size={10} className="shrink-0 opacity-70" /> : <ChevronRight size={10} className="shrink-0 opacity-70" />}
      </button>

      {open && (
        <div className="mt-1.5 rounded-xl border border-white/[0.08] bg-white/[0.025] px-3 py-2 text-[11.5px] text-neutral-300">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-neutral-400">
            <span className="inline-flex items-center gap-1">
              {isCloud ? <Cloud size={11} className="text-sky-400/80" /> : <Laptop size={11} className="text-emerald-400/80" />}
              <span className="text-neutral-200">{placeLabel}</span>
            </span>
            {harnessLabel && (
              <span className="inline-flex items-center gap-1">
                <Cpu size={11} className="text-neutral-500" />
                <span>{harnessLabel}</span>
              </span>
            )}
            {modelLabel && <span className="font-mono text-[10.5px] text-neutral-300">{modelLabel}</span>}
            {durationLabel && <span className="tabular-nums text-neutral-400">{durationLabel}</span>}
          </div>

          {tools.length > 0 ? (
            <ul className="mt-2 space-y-1 border-t border-white/[0.06] pt-1.5">
              {tools.map((step, index) => (
                <li key={step.id ?? `${step.name}-${index}`} className="flex items-center gap-1.5 text-[11px]">
                  <Check size={10} className="shrink-0 text-emerald-400/85" />
                  <span className="min-w-0 flex-1 truncate text-neutral-200">{step.label || step.name}</span>
                  {typeof step.durationMs === 'number' && (
                    <span className="shrink-0 tabular-nums text-[10.5px] text-neutral-500">
                      {formatDuration(step.durationMs)}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <div className="mt-1.5 border-t border-white/[0.06] pt-1.5 text-[11px] text-neutral-500">
              No tool calls recorded for this reply.
            </div>
          )}
        </div>
      )}
    </div>
  );
};

/** Live streaming glass-box trace pill for an in-flight bot reply. */
export const BotLiveTracePill: React.FC<{
  reply: DesktopBotLive;
}> = ({ reply }) => {
  const [open, setOpen] = useState(false);
  const { label: placeLabel, isCloud } = placeDisplay(reply.place);
  const harnessLabel = formatBotProviderLabel(reply.harness);
  const modelLabel = shortModelName(reply.modelId);
  const steps = reply.toolTimeline ?? [];

  if (!harnessLabel && !modelLabel && steps.length === 0) return null;

  const bits = [
    placeLabel,
    harnessLabel,
    modelLabel,
    steps.length > 0 ? `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}` : '',
  ].filter(Boolean);

  return (
    <div className="mt-1">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-white/[0.04] px-2 py-0.5 text-[10.5px] text-neutral-400 ring-1 ring-white/[0.07] transition-colors hover:bg-white/[0.08] hover:text-neutral-200"
      >
        {isCloud ? <Cloud size={10} className="shrink-0 text-sky-400/80" /> : <Laptop size={10} className="shrink-0 text-emerald-400/85" />}
        <Wrench size={9} className="shrink-0 text-neutral-500" />
        <span className="truncate">{bits.join(' · ')}</span>
        {open ? <ChevronDown size={10} className="shrink-0 opacity-70" /> : <ChevronRight size={10} className="shrink-0 opacity-70" />}
      </button>

      {open && steps.length > 0 && (
        <ul className="mt-1.5 space-y-1 rounded-xl border border-white/[0.08] bg-white/[0.025] px-3 py-2 text-[11px]">
          {steps.map((step) => {
            const elapsed = step.endedAt ? Math.max(0, step.endedAt - step.startedAt) : null;
            return (
              <li key={step.id} className="flex items-center gap-1.5">
                {step.status === 'running' ? (
                  <Loader2 size={10} className="shrink-0 animate-spin text-sky-400" />
                ) : (
                  <Check size={10} className="shrink-0 text-emerald-400/85" />
                )}
                <span className="min-w-0 flex-1 truncate text-neutral-200">{step.label || step.name}</span>
                {elapsed !== null && (
                  <span className="shrink-0 tabular-nums text-[10.5px] text-neutral-500">{formatDuration(elapsed)}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};
