import React, { useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Settings2, Sparkles } from 'lucide-react';
import type { SkillEntry, SkillProviderId } from '../types';

export type ActiveSkillsPopoverProps = {
  providerId: SkillProviderId | null;
  projectDir: string | null;
  projectName: string | null;
  skills: SkillEntry[];
  loading: boolean;
  onToggleSkill: (skill: SkillEntry, enabledForProvider: boolean) => Promise<void> | void;
  onOpenSettings: () => void;
  onDraftSkillWithAgent: () => void;
  onClose: () => void;
};

const PROVIDER_LABELS: Record<SkillProviderId, string> = {
  claude: 'Claude',
  antigravity: 'Antigravity',
  codex: 'Codex',
};

const isEnabledForProvider = (skill: SkillEntry, providerId: SkillProviderId | null): boolean => {
  if (!providerId) return false;
  if (skill.providerStates?.[providerId]) {
    return skill.providerStates[providerId].enabled;
  }
  if (skill.locations?.length) {
    return skill.locations.some(
      (loc) => (loc.providers ?? [loc.provider]).includes(providerId) && loc.enabled
    );
  }
  return Boolean(skill.enabled && skill.providers?.includes(providerId));
};

const skillRowKey = (skill: SkillEntry) => `${skill.scope}:${skill.path}:${skill.id}`;

const sortSkills = (a: SkillEntry, b: SkillEntry) => {
  if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1;
  return a.name.localeCompare(b.name);
};

export const ActiveSkillsPopover: React.FC<ActiveSkillsPopoverProps> = ({
  providerId,
  projectDir,
  projectName,
  skills,
  loading,
  onToggleSkill,
  onOpenSettings,
  onDraftSkillWithAgent,
  onClose,
}) => {
  const [showInactive, setShowInactive] = useState(false);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);

  const providerLabel = providerId ? PROVIDER_LABELS[providerId] : 'Agent';

  const { activeSkills, inactiveSkills, totalTokens } = useMemo(() => {
    const eligible = skills.filter((skill) => !skill.readOnly);
    const active: SkillEntry[] = [];
    const inactive: SkillEntry[] = [];
    let tokens = 0;

    for (const skill of eligible) {
      if (isEnabledForProvider(skill, providerId)) {
        active.push(skill);
        tokens += skill.promptTokens ?? 0;
      } else {
        inactive.push(skill);
      }
    }

    active.sort(sortSkills);
    inactive.sort(sortSkills);
    return { activeSkills: active, inactiveSkills: inactive, totalTokens: tokens };
  }, [providerId, skills]);

  const handleToggle = async (skill: SkillEntry, nextEnabled: boolean) => {
    const key = skillRowKey(skill);
    if (togglingKey !== null) return;
    setTogglingKey(key);
    try {
      await onToggleSkill(skill, nextEnabled);
    } finally {
      setTogglingKey(null);
    }
  };

  const renderSkillRow = (skill: SkillEntry, enabled: boolean) => {
    const key = skillRowKey(skill);
    const busy = togglingKey === key;
    const shadowed = Boolean(
      providerId && skill.shadowedBy?.some((ref) => ref.provider === providerId)
    );
    const scopeLabel = skill.scope === 'project' ? 'Project' : 'User';
    const scopeTitle =
      skill.scope === 'project'
        ? projectName
          ? `Project skill (${projectName})`
          : projectDir
            ? `Project skill (${projectDir})`
            : 'Project skill'
        : 'User skill';

    return (
      <div
        key={key}
        className={`skills-active-row ${enabled ? 'enabled' : 'inactive'}`}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '7px 8px',
          borderRadius: 'var(--radius-sm)',
          opacity: enabled ? 1 : 0.72,
        }}
      >
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span
              className="skills-active-row-name"
              title={skill.path}
              style={{
                fontSize: 12.5,
                fontWeight: 500,
                color: 'var(--text-primary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {skill.name}
            </span>
            <span
              className="skills-provider-badge"
              title={scopeTitle}
              style={
                skill.scope === 'project'
                  ? {
                      borderColor: 'color-mix(in srgb, var(--accent) 32%, transparent)',
                      background: 'color-mix(in srgb, var(--accent) 12%, transparent)',
                      color: 'var(--accent)',
                    }
                  : undefined
              }
            >
              {scopeLabel}
            </span>
            {shadowed && (
              <span
                title={`Shadowed for ${providerLabel} by a higher-priority skill`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  color: '#fbbf24',
                  flexShrink: 0,
                }}
              >
                <AlertTriangle size={12} />
              </span>
            )}
          </div>
          {skill.description && (
            <div
              className="skills-active-row-desc"
              title={skill.description}
              style={{
                fontSize: 11.5,
                color: 'var(--text-muted)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {skill.description}
            </div>
          )}
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={`${enabled ? 'Disable' : 'Enable'} ${skill.name} for ${providerLabel}`}
          disabled={togglingKey !== null}
          onClick={() => void handleToggle(skill, !enabled)}
          className={`skills-active-switch ${enabled ? 'checked' : ''}`}
          style={{
            position: 'relative',
            width: 30,
            height: 17,
            padding: 0,
            borderRadius: 999,
            border: `1px solid ${
              enabled
                ? 'color-mix(in srgb, var(--accent) 42%, transparent)'
                : 'var(--border-default)'
            }`,
            background: enabled ? 'var(--accent-soft)' : 'color-mix(in srgb, var(--text-primary) 10%, transparent)',
            cursor: togglingKey !== null ? 'default' : 'pointer',
            opacity: busy ? 0.5 : 1,
            flexShrink: 0,
            transition: 'background 140ms ease, border-color 140ms ease',
          }}
        >
          <span
            aria-hidden="true"
            style={{
              position: 'absolute',
              top: 2,
              left: 2,
              width: 11,
              height: 11,
              borderRadius: '50%',
              background: enabled ? 'var(--accent)' : 'var(--text-muted)',
              transform: enabled ? 'translateX(13px)' : 'translateX(0)',
              transition: 'transform 140ms ease, background 140ms ease',
            }}
          />
        </button>
      </div>
    );
  };

  return (
    <div className="task-picker-popover skills-active-popover" role="dialog" aria-label={`Active skills for ${providerLabel}`}>
      <div className="task-picker-header skills-active-header">
        <Sparkles size={14} />
        <span
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          Active skills · {providerLabel}
        </span>
        <span
          className="skills-active-tokens"
          title="Approximate prompt tokens injected per turn by active skills"
          style={{
            marginLeft: 'auto',
            fontSize: 11,
            fontWeight: 500,
            color: 'var(--text-muted)',
            fontVariantNumeric: 'tabular-nums',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
        >
          ~{totalTokens.toLocaleString()} tokens
        </span>
      </div>

      <div className="task-picker-list skills-active-list">
        {loading && skills.length === 0 ? (
          <div className="task-picker-note">Loading skills…</div>
        ) : activeSkills.length === 0 ? (
          <div className="task-picker-note">
            No skills active for {providerLabel}
            {projectName ? ` in ${projectName}` : ''}.
          </div>
        ) : (
          activeSkills.map((skill) => renderSkillRow(skill, true))
        )}

        {inactiveSkills.length > 0 && (
          <div
            className="skills-active-inactive-section"
            style={{
              marginTop: activeSkills.length > 0 ? 6 : 2,
              paddingTop: activeSkills.length > 0 ? 6 : 0,
              borderTop: activeSkills.length > 0 ? '1px solid var(--border-subtle)' : 'none',
            }}
          >
            <button
              type="button"
              className="skills-active-inactive-toggle"
              onClick={() => setShowInactive((open) => !open)}
              aria-expanded={showInactive}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                width: '100%',
                padding: '5px 8px',
                border: 0,
                borderRadius: 'var(--radius-sm)',
                background: 'transparent',
                color: 'var(--text-muted)',
                fontSize: 11.5,
                fontWeight: 500,
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              {showInactive ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>
                {showInactive ? 'Hide' : 'Show'} inactive ({inactiveSkills.length})
              </span>
            </button>
            {showInactive && inactiveSkills.map((skill) => renderSkillRow(skill, false))}
          </div>
        )}
      </div>

      <div
        className="task-picker-footer skills-active-footer"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <button
          type="button"
          className="task-picker-inline-link skills-active-draft-btn"
          onClick={() => {
            onClose();
            onDraftSkillWithAgent();
          }}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            fontSize: 12,
            fontWeight: 500,
          }}
        >
          <Sparkles size={12} />
          <span>Draft skill</span>
        </button>

        <button
          type="button"
          className="task-picker-inline-link skills-active-manage-btn"
          onClick={() => {
            onClose();
            onOpenSettings();
          }}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            fontSize: 12,
            color: 'var(--text-secondary)',
          }}
        >
          <Settings2 size={12} />
          <span>Manage skills…</span>
        </button>
      </div>
    </div>
  );
};
