import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Play } from 'lucide-react';
import type { AgentModel, AgentProvider, AgentProviderId } from '../agentCatalog';
import { useOrionStore } from '../store';
import { ModelPickerPopover } from './ModelPickerPopover';
import { isInsideModelInfoTooltip } from './modelInfoTooltip';
import { reasoningOptionsForModel } from './modelReasoning';
import { SelectMenu } from './SelectMenu';

// Settings → Durango: "Write summaries on this computer"
// (main: src/main/local-thread-summaries.js).
export const WorkSummarySetting = ({
  models,
  providers,
  defaultModel,
  sharing,
  error,
}: {
  /** Models that may run a hidden read-only turn, and their enabled providers. */
  models: AgentModel[];
  providers: AgentProvider[];
  /** The text generation model: what the switch starts on. */
  defaultModel: AgentModel | null;
  /** Signed in, with work sharing on. */
  sharing: boolean;
  error: string | null;
}) => {
  const settings = useOrionStore((state) => state.workSummarySettings);
  const setSettings = useOrionStore((state) => state.setWorkSummarySettings);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [tab, setTab] = useState<AgentProviderId>('codex');
  const anchorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (isInsideModelInfoTooltip(event.target)) return;
      if (!anchorRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const on = sharing && settings.onDevice;
  const model = models.find((candidate) => candidate.id === settings.modelId) ?? null;
  const provider = providers.find((candidate) => candidate.id === model?.providerId);
  const ProviderIcon = provider?.icon ?? Play;
  const efforts = reasoningOptionsForModel(model);
  // An unset effort, or one this model doesn't offer, is the cheapest tier.
  const effort = efforts.find((option) => option.value === settings.reasoningEffort) ?? efforts[0];

  const pick = (next: AgentModel | null) => ({
    modelId: next?.id ?? null,
    reasoningEffort: reasoningOptionsForModel(next)[0]?.value ?? null,
  });

  return (
    <>
      <div className="setting-row">
        <div className="setting-label">
          <div className="setting-label-title">Write summaries on this computer</div>
          <div className="setting-label-desc">
            Off by default. Durango Chat finds your past work through short summaries of your threads. When on, a model
            on this computer writes them about 10 minutes after a thread goes quiet, using your own plan’s limits. If
            this computer can’t finish one, Durango handles that thread instead. Durango only writes AI summaries for
            paid accounts, up to 50 a day; this option works on any account and has no daily cap.
          </div>
        </div>
        <label
          className="provider-toggle"
          title={sharing ? 'Write thread summaries on this computer' : 'Turn on “Share coding work with Durango” first'}
        >
          <input
            type="checkbox"
            checked={on}
            disabled={!sharing}
            onChange={(event) =>
              setSettings({
                onDevice: event.target.checked,
                ...(event.target.checked && !model ? pick(defaultModel) : {}),
              })
            }
          />
          <span />
        </label>
      </div>

      {on && (
        <div className="setting-row">
          <div className="setting-label">
            <div className="setting-label-title">Summary model</div>
            <div className="setting-label-desc">
              {!model
                ? 'Choose an installed model. Until then, Durango handles summaries.'
                : provider
                  ? error
                    ? `The last summary failed: ${error}`
                    : 'Writes one short summary each time a thread goes quiet. A small, fast model is enough.'
                  : 'This model’s provider is turned off. Choose another model or turn the provider back on.'}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <div className="model-picker-anchor" ref={anchorRef}>
              <button
                type="button"
                className="model-trigger"
                aria-label="Summary model"
                aria-expanded={open}
                onClick={() => {
                  setSearch('');
                  setTab(provider?.id ?? providers[0]?.id ?? 'codex');
                  setOpen(!open);
                }}
              >
                {model && <ProviderIcon size={15} />}
                <span>{model?.label ?? 'Choose a model'}</span>
                <ChevronDown size={14} className={`model-trigger-chevron ${open ? 'open' : ''}`} />
              </button>
              {open && (
                <ModelPickerPopover
                  placement="below"
                  className="compact"
                  providers={providers}
                  models={models}
                  activeProviderId={tab}
                  onActiveProviderChange={setTab}
                  search={search}
                  onSearchChange={setSearch}
                  selectedModelId={model?.id ?? null}
                  onSelect={(next) => {
                    setSettings(pick(next));
                    setOpen(false);
                  }}
                />
              )}
            </div>
            {effort && (
              <SelectMenu
                label="Reasoning effort"
                value={effort.value}
                options={efforts}
                onChange={(value) => setSettings({ reasoningEffort: value })}
              />
            )}
          </div>
        </div>
      )}
    </>
  );
};
