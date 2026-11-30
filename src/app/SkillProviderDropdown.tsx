import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, ChevronDown, Globe } from 'lucide-react';
import { AntigravityBrandIcon, ClaudeBrandIcon, CodexBrandIcon } from '../providerIcons';
import type { SkillProviderId } from '../types';

export type SkillProviderSelection = Record<SkillProviderId, boolean>;

export const ALL_PROVIDERS_SELECTION: SkillProviderSelection = {
  claude: true,
  antigravity: true,
  codex: true,
};

export const summarizeProviderSelection = (
  selection: SkillProviderSelection
): {
  label: string;
  mode: 'all' | 'claude' | 'antigravity' | 'codex' | 'custom' | 'none';
  count: number;
} => {
  const claude = Boolean(selection.claude);
  const antigravity = Boolean(selection.antigravity);
  const codex = Boolean(selection.codex);
  const count = (claude ? 1 : 0) + (antigravity ? 1 : 0) + (codex ? 1 : 0);

  if (count === 3) {
    return { label: 'All models', mode: 'all', count: 3 };
  }
  if (count === 0) {
    return { label: 'Disabled', mode: 'none', count: 0 };
  }
  if (claude && !antigravity && !codex) {
    return { label: 'Claude only', mode: 'claude', count: 1 };
  }
  if (!claude && antigravity && !codex) {
    return { label: 'Antigravity only', mode: 'antigravity', count: 1 };
  }
  if (!claude && !antigravity && codex) {
    return { label: 'Codex only', mode: 'codex', count: 1 };
  }
  if (!claude && antigravity && codex) {
    return { label: 'Antigravity + Codex', mode: 'custom', count: 2 };
  }
  if (claude && antigravity && !codex) {
    return { label: 'Claude + Antigravity', mode: 'custom', count: 2 };
  }
  return { label: 'Claude + Codex', mode: 'custom', count: 2 };
};

export type SkillProviderDropdownProps = {
  selection: SkillProviderSelection;
  onChange: (next: SkillProviderSelection) => void;
  disabled?: boolean;
  shadowedProviders?: SkillProviderId[];
  compact?: boolean;
  align?: 'left' | 'right';
  label?: string;
};

type PresetItem = {
  id: string;
  label: string;
  hint: string;
  selection: SkillProviderSelection;
  renderIcon: () => React.ReactNode;
};

const PRESETS: PresetItem[] = [
  {
    id: 'all',
    label: 'All models (Global)',
    hint: 'Claude, Antigravity & Codex',
    selection: { claude: true, antigravity: true, codex: true },
    renderIcon: () => <Globe size={13} className="shrink-0 text-emerald-400" />,
  },
  {
    id: 'claude',
    label: 'Claude only',
    hint: '.claude/skills',
    selection: { claude: true, antigravity: false, codex: false },
    renderIcon: () => <ClaudeBrandIcon size={13} className="shrink-0" />,
  },
  {
    id: 'antigravity',
    label: 'Antigravity only',
    hint: '.gemini/skills (isolated)',
    selection: { claude: false, antigravity: true, codex: false },
    renderIcon: () => <AntigravityBrandIcon size={13} className="shrink-0" />,
  },
  {
    id: 'agents',
    label: 'Antigravity + Codex',
    hint: '.agents/skills',
    selection: { claude: false, antigravity: true, codex: true },
    renderIcon: () => (
      <span className="inline-flex shrink-0 items-center gap-0.5">
        <AntigravityBrandIcon size={12} />
        <CodexBrandIcon size={12} className="text-[var(--text-primary)]" />
      </span>
    ),
  },
];

const selectionsEqual = (a: SkillProviderSelection, b: SkillProviderSelection) =>
  Boolean(a.claude) === Boolean(b.claude) &&
  Boolean(a.antigravity) === Boolean(b.antigravity) &&
  Boolean(a.codex) === Boolean(b.codex);

export const SkillProviderDropdown: React.FC<SkillProviderDropdownProps> = ({
  selection,
  onChange,
  disabled = false,
  shadowedProviders,
  compact = false,
  align = 'left',
  label = 'Model availability',
}) => {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; ready: boolean }>({
    top: 0,
    left: 0,
    ready: false,
  });
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const normalized: SkillProviderSelection = {
    claude: Boolean(selection.claude),
    antigravity: Boolean(selection.antigravity),
    codex: Boolean(selection.codex),
  };

  const summary = summarizeProviderSelection(normalized);
  const shadowedSet = new Set(shadowedProviders ?? []);
  const activeShadowed = (['claude', 'antigravity', 'codex'] as SkillProviderId[]).filter(
    (p) => normalized[p] && shadowedSet.has(p)
  );
  const hasShadowed = activeShadowed.length > 0;

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!anchorRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      setMenuPos((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return undefined;
    }
    const updatePosition = () => {
      const anchor = anchorRef.current;
      const menu = menuRef.current;
      if (!anchor || !menu) return;
      const anchorRect = anchor.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const gap = 6;
      const margin = 8;
      const menuWidth = menuRect.width || 256;
      const menuHeight = menuRect.height || 300;
      const fitsBelow = anchorRect.bottom + gap + menuHeight <= window.innerHeight - margin;
      const fitsAbove = anchorRect.top - gap - menuHeight >= margin;
      let top =
        fitsBelow || !fitsAbove
          ? Math.min(anchorRect.bottom + gap, window.innerHeight - menuHeight - margin)
          : anchorRect.top - gap - menuHeight;
      top = Math.max(margin, top);
      let left = align === 'right' ? anchorRect.right - menuWidth : anchorRect.left;
      left = Math.max(margin, Math.min(left, window.innerWidth - menuWidth - margin));
      setMenuPos({ top, left, ready: true });
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, align]);

  const handleToggleProvider = (provider: SkillProviderId) => {
    if (provider === 'claude') {
      onChange({ ...normalized, claude: !normalized.claude });
      return;
    }
    if (provider === 'antigravity') {
      const nextAntigravity = !normalized.antigravity;
      onChange({
        ...normalized,
        antigravity: nextAntigravity,
        codex: nextAntigravity ? normalized.codex : false,
      });
      return;
    }
    const nextCodex = !normalized.codex;
    onChange({
      ...normalized,
      codex: nextCodex,
      antigravity: nextCodex ? true : normalized.antigravity,
    });
  };

  const renderTriggerIcons = () => {
    if (summary.mode === 'all') {
      return <Globe size={12} className="shrink-0 text-emerald-400" />;
    }
    if (summary.mode === 'none') {
      return null;
    }
    return (
      <span className="inline-flex shrink-0 items-center gap-1">
        {normalized.claude && <ClaudeBrandIcon size={12} className="shrink-0" />}
        {normalized.antigravity && <AntigravityBrandIcon size={12} className="shrink-0" />}
        {normalized.codex && <CodexBrandIcon size={12} className="shrink-0 text-[var(--text-primary)]" />}
      </span>
    );
  };

  const triggerToneClass = hasShadowed
    ? 'border-amber-500/40 bg-amber-500/10 text-amber-200 hover:border-amber-400/55 hover:bg-amber-500/15'
    : summary.mode === 'all'
      ? 'border-emerald-500/35 bg-emerald-500/[0.09] text-[var(--text-primary)] hover:border-emerald-400/50 hover:bg-emerald-500/[0.14]'
      : summary.mode === 'none'
        ? 'border-[var(--border-subtle)] bg-white/[0.025] text-[var(--text-muted)] hover:border-[var(--border-default)] hover:bg-white/[0.05] hover:text-[var(--text-secondary)]'
        : 'border-[color-mix(in_srgb,var(--accent)_35%,transparent)] bg-[color-mix(in_srgb,var(--accent)_9%,transparent)] text-[var(--text-primary)] hover:border-[color-mix(in_srgb,var(--accent)_52%,transparent)] hover:bg-[color-mix(in_srgb,var(--accent)_14%,transparent)]';

  const triggerSizeClass = compact
    ? 'h-[24px] gap-1.5 px-2 text-[11px]'
    : 'h-[28px] gap-1.5 px-2.5 text-[11.5px]';

  const triggerTitle = hasShadowed
    ? `${label}: ${summary.label} (shadowed for ${activeShadowed.join(', ')})`
    : `${label}: ${summary.label}`;

  return (
    <div className="relative inline-flex shrink-0" ref={anchorRef}>
      <button
        type="button"
        title={triggerTitle}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((current) => !current);
        }}
        className={`inline-flex cursor-pointer items-center rounded-full border font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${triggerSizeClass} ${triggerToneClass}`}
      >
        {renderTriggerIcons()}
        <span className="truncate">{summary.label}</span>
        {hasShadowed && (
          <AlertTriangle size={11} className="shrink-0 text-amber-400" aria-label="Shadowed on an enabled provider" />
        )}
        <ChevronDown
          size={11}
          className={`shrink-0 opacity-65 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={label}
            onClick={(event) => event.stopPropagation()}
            style={{
              position: 'fixed',
              top: menuPos.top,
              left: menuPos.left,
              visibility: menuPos.ready ? 'visible' : 'hidden',
            }}
            className="skills-provider-menu z-[1250] max-h-[calc(100vh-16px)] w-[256px] overflow-y-auto rounded-[var(--radius-md)] border border-[var(--border-strong)] bg-[var(--bg-surface)] py-1.5 text-[var(--text-primary)] shadow-[var(--shadow-lg)]"
          >
          <div className="px-2.5 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-[0.05em] text-[var(--text-muted)]">
            Quick presets
          </div>
          <div className="flex flex-col">
            {PRESETS.map((preset) => {
              const active = selectionsEqual(normalized, preset.selection);
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  onClick={() => {
                    onChange({ ...preset.selection });
                    setOpen(false);
                  }}
                  className={`flex w-full cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)] ${
                    active ? 'bg-white/[0.045] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
                  }`}
                >
                  <span className="flex h-5 w-6 shrink-0 items-center justify-center">{preset.renderIcon()}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12px] font-medium leading-tight text-[var(--text-primary)]">
                      {preset.label}
                    </span>
                    <span className="block truncate text-[10.5px] leading-tight text-[var(--text-muted)]">
                      {preset.hint}
                    </span>
                  </span>
                  {active && <Check size={13} className="shrink-0 text-[var(--accent)]" />}
                </button>
              );
            })}
          </div>

          <div className="my-1.5 h-px bg-[var(--border-subtle)]" />

          <div className="px-2.5 pb-1 pt-0.5 text-[10px] font-semibold uppercase tracking-[0.05em] text-[var(--text-muted)]">
            Custom models
          </div>
          <div className="flex flex-col">
            {(
              [
                {
                  id: 'claude' as SkillProviderId,
                  name: 'Claude',
                  sublabel: null,
                  icon: <ClaudeBrandIcon size={13} className="shrink-0" />,
                },
                {
                  id: 'antigravity' as SkillProviderId,
                  name: 'Antigravity',
                  sublabel: null,
                  icon: <AntigravityBrandIcon size={13} className="shrink-0" />,
                },
                {
                  id: 'codex' as SkillProviderId,
                  name: 'Codex',
                  sublabel: 'Shares .agents/skills with Antigravity',
                  icon: <CodexBrandIcon size={13} className="shrink-0 text-[var(--text-primary)]" />,
                },
              ] as const
            ).map((item) => {
              const checked = normalized[item.id];
              const isShadowed = checked && shadowedSet.has(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={checked}
                  onClick={() => handleToggleProvider(item.id)}
                  className="flex w-full cursor-pointer items-start gap-2.5 px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <span
                    className={`mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-colors ${
                      checked
                        ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]'
                        : 'border-[var(--border-strong)] bg-transparent'
                    }`}
                  >
                    {checked && <Check size={10} strokeWidth={2.8} />}
                  </span>
                  <span className="mt-0.5 shrink-0">{item.icon}</span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5 text-[12px] font-medium leading-tight text-[var(--text-primary)]">
                      <span className="truncate">{item.name}</span>
                      {isShadowed && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[9.5px] font-medium text-amber-300">
                          <AlertTriangle size={9} />
                          Shadowed
                        </span>
                      )}
                    </span>
                    {item.sublabel && (
                      <span className="mt-0.5 block text-[10px] leading-snug text-[var(--text-muted)]">
                        {item.sublabel}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
