import { useEffect, useState } from 'react';
import { AppWindow, AudioLines, Check, ChevronDown, ChevronLeft, EyeOff, Lightbulb, Mic, Monitor, Play, Search, Volume2 } from 'lucide-react';
import { AntigravityBrandIcon, ClaudeBrandIcon, CodexBrandIcon } from '../providerIcons';
import { companionModels, type CompanionSettings, type CompanionSource, type CompanionState } from '../shared/companion';

const brands = { claude: ClaudeBrandIcon, codex: CodexBrandIcon, antigravity: AntigravityBrandIcon };
export function ModelName({ model }: { model: CompanionSettings['model'] }) {
  const item = companionModels.find((m) => m.id === model)!;
  const Brand = brands[item.provider];
  return <><Brand size={15} />{item.label}</>;
}

export function SwitchRow({ icon: Icon, label, checked, onClick, disabled = false }: {
  icon: typeof Mic; label: string; checked: boolean; onClick: () => void; disabled?: boolean;
}) {
  return (
    <button className="switch-row" type="button" role="switch" aria-checked={checked} disabled={disabled}
      title={disabled ? 'Requires macOS 26 and on-device speech recognition' : undefined} onClick={onClick}>
      <Icon size={16} /> <span className="flex-1 text-left">{label}</span><i aria-hidden />
    </button>
  );
}

type Props = { state: CompanionState; onStart: () => void };
export function Setup({ state, onStart }: Props) {
  const [picker, setPicker] = useState<'model' | 'source' | null>(null);
  const [sources, setSources] = useState<CompanionSource[] | null>(null);
  const [search, setSearch] = useState('');
  const { settings, source, speechSupported, phase } = state;
  const paused = phase === 'paused';
  const { screen, audio, mic, proactive, hideFromCapture, model } = settings;
  const update = (value: Partial<CompanionSettings>) => window.companion.action({ type: 'settings', value });
  const modelInfo = companionModels.find((item) => item.id === model)!;
  useEffect(() => {
    const back = (event: KeyboardEvent) => {
      if (picker && event.key === 'Escape') {
        event.stopImmediatePropagation();
        setPicker(null);
      }
    };
    window.addEventListener('keydown', back, true);
    return () => window.removeEventListener('keydown', back, true);
  }, [picker]);

  if (picker) {
    const visible = sources?.filter((item) => item.name.toLowerCase().includes(search.trim().toLowerCase()));
    return (
      <section className="picker flex flex-col gap-1">
        <button onClick={() => setPicker(null)} className="flex items-center gap-1.5 self-start text-xs text-[#b8bfcb] hover:text-white">
          <ChevronLeft size={14} />{picker === 'model' ? 'Choose a model' : 'Choose a source'}
        </button>
        {picker === 'model' ? (
          <div className="mt-2 flex flex-col gap-1" role="group" aria-label="Local subscriptions">
            {companionModels.map((item) => (
              <button key={item.id} aria-pressed={item.id === model} className="choice flex items-center gap-2.5"
                onClick={() => { update({ model: item.id }); setPicker(null); }}>
                <ModelName model={item.id} />
                <span className="ml-auto text-xs text-[#aab1bf]">{item.client}</span>
                {item.id === model && <Check size={15} className="accent" />}
              </button>
            ))}
            <p className="footnote mt-2">Uses your local sign-in. Manage subscriptions in Durango Code → Settings → Providers.</p>
          </div>
        ) : (
          <>
            <div className="searchbox mt-2 flex items-center gap-2">
              <Search size={14} />
              <input autoFocus placeholder="Find a window…" aria-label="Find a window" value={search}
                onChange={(e) => setSearch(e.currentTarget.value)} />
            </div>
            <div className="mt-1 flex max-h-[215px] flex-col gap-0.5 overflow-y-auto" role="group" aria-label="Capture source">
              {visible?.map((item) => (
                <button key={item.id} aria-pressed={item.id === source.id} className="choice flex items-center gap-2.5"
                  onClick={() => { window.companion.action({ type: 'source', id: item.id }); setPicker(null); }}>
                  {item.kind === 'display' ? <Monitor size={15} /> : <AppWindow size={15} />}
                  <span className="flex-1 truncate text-left" title={item.name}>{item.name}</span>
                  {item.id === source.id && <Check size={15} className="accent" />}
                </button>
              ))}
              {!visible?.length && <p className="footnote">{sources ? 'No matching windows.' : 'Finding windows…'}</p>}
            </div>
            {sources && !sources.some((item) => item.kind === 'window') && (
              <p className="footnote mt-1">
                Missing a window? Allow Screen &amp; System Audio Recording, then quit and reopen the app.{' '}
                <button className="accent underline underline-offset-2" onClick={() => window.companion.action({ type: 'permission', name: 'screen' })}>
                  Open System Settings
                </button>
              </p>
            )}
            <p className="footnote mt-1">A display includes all system audio. A window can include other audio from that app, including other tabs.</p>
          </>
        )}
      </section>
    );
  }

  return (
    <section className="setup">
      <div className="flex items-center justify-between gap-2">
        <h2>{paused ? 'Capture settings' : 'Live session'}</h2>
        {paused ? (
          <span className="selector"><ModelName model={model} /></span>
        ) : (
          <button className="selector" onClick={() => setPicker('model')} aria-label="Choose model">
            <ModelName model={model} /><ChevronDown size={13} />
          </button>
        )}
      </div>
      {(screen || audio) && (
        <button className="source-choice" onClick={() => {
          setPicker('source');
          setSearch('');
          setSources(null);
          void window.companion.sources().then(setSources);
        }} title={source.name} aria-label="Choose capture source">
          {source.kind === 'display' ? <Monitor size={16} /> : <AppWindow size={16} />}
          <span className="min-w-0 flex-1 truncate text-left">{source.name}</span><ChevronDown size={14} />
        </button>
      )}
      <div className="mt-2">
        <SwitchRow icon={Monitor} label="Screen context" checked={screen} onClick={() => update({ screen: !screen })} />
        <SwitchRow icon={Volume2} label={source.kind === 'display' ? 'System audio' : 'App audio'} checked={audio}
          disabled={!speechSupported} onClick={() => update({ audio: !audio })} />
        <SwitchRow icon={Mic} label="My microphone" checked={mic} disabled={!speechSupported} onClick={() => update({ mic: !mic })} />
        {(audio || screen) && <SwitchRow icon={Lightbulb} label="Suggest replies" checked={proactive} onClick={() => update({ proactive: !proactive })} />}
        <SwitchRow icon={EyeOff} label="Hide from screen shares" checked={hideFromCapture} onClick={() => update({ hideFromCapture: !hideFromCapture })} />
      </div>
      {!speechSupported && <p className="footnote">Live audio requires macOS 26 or later.</p>}
      <p className="footnote mt-2">
        {(audio || mic) && 'English speech is transcribed on this Mac. '}
        {modelInfo.client} receives recent context for answers{proactive && (screen || audio) ? ' and suggestions' : ''}{screen ? ', including a screen image when you ask' : ''}.
        {audio && source.kind === 'window' && ' Other tabs may be audible.'}
        {paused ? ' Your transcript and chat stay intact when you resume.'
          : state.answers.length > 0 ? ' Starting a session clears this chat.' : ''}
      </p>
      <button className="primary" disabled={!screen && !audio && !mic} onClick={onStart}>
        {audio || mic ? <AudioLines size={17} /> : <Play size={15} />}{paused ? 'Resume live session' : 'Start live session'}
      </button>
    </section>
  );
}
