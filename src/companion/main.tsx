import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowUp, AudioLines, Captions, Check, CircleAlert, Copy, Lightbulb, MessageCircle, Mic,
  Minus, Monitor, Pause, Play, Power, Quote, SlidersHorizontal, Sparkles, Square, Trash2, Volume2, X, Zap,
} from 'lucide-react';
import '@fontsource-variable/inter';
import { Pet } from './Pet';
import { ModelName, Setup } from './Setup';
import type { CompanionCommand, CompanionAnswer, CompanionBridge, CompanionState } from '../shared/companion';
import './panel.css';

declare global { interface Window { companion: CompanionBridge } }
const bridge = window.companion;
const act = (type: CompanionCommand) => bridge.action({ type });

function IconButton({ label, icon: Icon, onClick, active, className = '' }: {
  label: string; icon: typeof X; onClick: () => void; active?: boolean; className?: string;
}) {
  return <button className={'icon-button ' + className} title={label} aria-label={label} aria-pressed={active} onClick={onClick}><Icon size={15} /></button>;
}

function useDrag() {
  const start = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  function end() {
    if (start.current) bridge.layout({ type: 'dragEnd' });
    start.current = null;
  }
  return {
    onPointerDown(event: ReactPointerEvent<HTMLElement>) {
      if (event.button !== 0) return;
      start.current = { x: event.screenX, y: event.screenY };
      moved.current = false;
      event.currentTarget.setPointerCapture(event.pointerId);
      bridge.layout({ type: 'dragStart' });
    },
    onPointerMove(event: ReactPointerEvent<HTMLElement>) {
      if (!start.current) return;
      if (Math.hypot(event.screenX - start.current.x, event.screenY - start.current.y) > 3) moved.current = true;
      if (moved.current) bridge.layout({ type: 'dragMove' });
    },
    onPointerCancel: end, onPointerUp: end, onLostPointerCapture: end,
    onClickCapture(event: React.MouseEvent) {
      if (moved.current && event.detail !== 0) event.stopPropagation();
    },
  };
}

function Timer({ state }: { state: CompanionState }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!state.startedAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [state.startedAt]);
  const seconds = Math.floor((state.elapsed + (state.startedAt ? Math.max(0, now - state.startedAt) : 0)) / 1000);
  return <time>{String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0')}</time>;
}

// Render a small text-only subset. No links, remote resources or HTML.
function replyText(text: string) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g).map((part, index) => {
    if (index % 2 === 0) return part;
    return part[0] === '`' ? <code key={index}>{part.slice(1, -1)}</code> : <strong key={index}>{part.slice(2, -2)}</strong>;
  });
}

function Reply({ answer, pending, peek }: { answer: CompanionAnswer; pending: boolean; peek?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const suggestion = answer.kind === 'suggestion';
  const assist = answer.kind === 'assist';
  return (
    <article className={'reply' + (suggestion || assist ? ' idea' : '')}>
      {!suggestion && !assist && <p className="question">{answer.question}</p>}
      <div className="reply-tools">
        {suggestion ? <><Quote size={15} fill="currentColor" />Suggested reply</>
          : assist ? <><Zap size={14} />Instant answer</>
          : <><Sparkles size={14} />Companion</>}
        <span className="flex-1" />
        {!pending && <IconButton label={copied ? 'Copied' : 'Copy reply'} icon={copied ? Check : Copy}
          onClick={() => { bridge.action({ type: 'copy', id: answer.id }); setCopied(true); }} />}
        {peek && <IconButton label="Dismiss suggestion" icon={X} onClick={() => act('dismiss')} />}
      </div>
      {suggestion && <p className="cue" title={answer.question}>{answer.question}</p>}
      <p className="body" aria-live={pending ? 'off' : 'polite'}>
        {answer.text ? replyText(answer.text) : <span className="typing" aria-label="Thinking"><i /><i /><i /></span>}
        {pending && answer.text && <span className="caret" />}
      </p>
    </article>
  );
}

function History({ state, captions }: { state: CompanionState; captions: boolean }) {
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [state]);
  return (
    <div className="history" ref={scroller} onScroll={(event) => {
      const el = event.currentTarget;
      following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 20;
    }}>
      {captions ? (
        <>
          <h2>Recent transcript</h2>
          {state.transcript.length === 0 && <p className="empty">Speech will appear here as it’s recognized.</p>}
          {state.transcript.map((row, index) => (
            <div className={'caption' + (row.final ? '' : ' interim')} key={row.at + '-' + index}>
              <span>{row.source === 'mic' ? 'You' : 'Call'}</span><p>{row.text}</p>
            </div>
          ))}
        </>
      ) : (
        <>
          {state.answers.map((answer) => <Reply key={answer.id} answer={answer} pending={false} />)}
          {state.pending && <Reply key={state.pending.id} answer={state.pending} pending />}
          {!state.pending && !state.answers.length && state.phase === 'live' && (
            <div className="empty">
              <h2>{state.settings.audio || state.settings.mic ? 'Listening' : 'Following your screen'}</h2>
              <p>{state.transcript.at(-1)?.text || (state.settings.proactive && (state.settings.screen || state.settings.audio)
                ? 'I’ll suggest a reply when a question or decision comes up.'
                : 'Ask about the session whenever you’re ready.')}</p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function LiveControls({ state }: { state: CompanionState }) {
  const { phase, settings } = state;
  const paused = phase === 'paused';
  return (
    <div className="live-controls">
      <div className="source" title={state.source.name}>
        {settings.screen && <Monitor size={14} aria-label={state.hasFrame ? 'Screen active' : 'Waiting for screen'} />}
        {settings.audio && <Volume2 size={14} aria-label="System audio" />}
        {settings.mic && <Mic size={14} aria-label="Microphone" />}
        <span className="truncate">{settings.screen || settings.audio ? state.source.name : 'Microphone'}</span>
      </div>
      {phase !== 'starting' &&
        <IconButton label={paused ? 'Resume session' : 'Pause session'} icon={paused ? Play : Pause}
          onClick={() => act(paused ? 'start' : 'pause')} />}
      <IconButton label="End session and clear context" icon={Square} className="stop" onClick={() => act('stop')} />
    </div>
  );
}

function Panel({ state }: { state: CompanionState }) {
  const [captions, setCaptions] = useState(false);
  const [draft, setDraft] = useState('');
  const [configure, setConfigure] = useState(true);
  const [focus, setFocus] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const petDrag = useDrag();
  const headerDrag = useDrag();
  const { collapsed, phase, settings, pending, answers, suggestion, error } = state;
  const active = phase !== 'off';
  const starting = phase === 'starting';
  const live = phase === 'live';
  const paused = phase === 'paused';
  const hasChat = Boolean(pending || answers.length);
  const showSetup = (!active && (configure || !hasChat)) || (paused && configure);
  const tip = suggestion === pending?.id ? pending : answers.find((answer) => answer.id === suggestion);
  const suggest = (settings.audio || settings.screen) && settings.proactive;
  const describe = settings.audio || settings.screen ? 'Help me answer' : 'Summarize what I said';
  useEffect(() => bridge.onFocus(() => { setCaptions(false); setFocus(true); }), []);
  useEffect(() => {
    if (!collapsed && focus && input.current) { input.current.focus(); setFocus(false); }
  }, [focus, collapsed, starting]);
  useEffect(() => {
    if (!active) setCaptions(false);
    if (live || starting) setConfigure(false);
    else if (!active && !hasChat) setConfigure(true);
  }, [active, live, starting, hasChat]);
  useEffect(() => {
    if (pending?.kind === 'assist') {
      setCaptions(false);
      setConfigure(false);
    }
  }, [pending?.id, pending?.kind]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (captions) setCaptions(false);
      else if (collapsed) act('dismiss');
      else act('collapse');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [captions, collapsed]);
  function ask(question: string) {
    if (!question.trim() || starting) return;
    setCaptions(false);
    setConfigure(false);
    bridge.action({ type: 'ask', question });
  }
  function send() {
    if (!draft.trim()) return;
    ask(draft);
    setDraft('');
  }
  const header = (
    <header>
      <div className="grip" {...headerDrag}>
        <span className={'indicator ' + phase} />
        <strong>{live ? 'Live' : phase === 'paused' ? 'Paused' : 'Companion'}</strong>
        {active && !starting && <Timer state={state} />}
      </div>
      {active && !starting && (settings.audio || settings.screen) && (
        <IconButton label={suggest ? 'Mute suggestions' : 'Enable suggestions'} icon={Lightbulb} active={suggest}
          onClick={() => bridge.action({ type: 'settings', value: { proactive: !settings.proactive } })} />
      )}
      {active && !starting && (settings.mic || settings.audio) && (
        <IconButton label={captions ? 'Show chat' : 'Show transcript'} icon={captions ? MessageCircle : Captions}
          active={captions} onClick={() => { setConfigure(false); setCaptions(!captions); }} />
      )}
      {((!active && hasChat) || paused) && (
        <IconButton label={showSetup ? 'Show chat' : 'Capture settings'} icon={showSetup ? MessageCircle : SlidersHorizontal}
          active={showSetup} onClick={() => { setCaptions(false); setConfigure(!showSetup); }} />
      )}
      {hasChat && !active && <IconButton label="Clear chat" icon={Trash2} onClick={() => act('clear')} />}
      <IconButton label="Minimize to pet" icon={Minus} onClick={() => act('collapse')} />
      <IconButton label="Turn off Companion and clear context" icon={Power} onClick={() => act('hide')} />
    </header>
  );
  return (
    <main className={collapsed ? 'mini' : 'open'}>
      {!collapsed ? (
        <div className="bubble" data-hit>
          {header}
          {active && <LiveControls state={state} />}
          {error && <div className="error" role="alert"><CircleAlert size={15} /><span>{error}
            {state.permission && <button onClick={() => bridge.action({ type: 'permission', name: state.permission! })}>Open System Settings</button>}</span></div>}
          {starting ? <div className="preparing"><AudioLines size={18} />{state.preparing}</div>
            : showSetup ? <Setup state={state} onStart={() => { setCaptions(false); setConfigure(false); act('start'); }} />
            : <History state={state} key={String(captions)} captions={captions} />}
          {!starting && active && !captions && !showSetup && (
            <div className="quick">
              <button onClick={() => (settings.audio || settings.screen ? act('assist') : ask(describe))}>
                <Sparkles size={13} />{describe}
                {(settings.audio || settings.screen) && state.assistShortcut && <kbd className="hotkey">⌥⇧↩</kbd>}
              </button>
              <button onClick={() => ask('Catch me up on the last few minutes. What matters most?')}>Catch me up</button>
            </div>
          )}
          {!starting && (
            <footer>
              <div className="composer">
                <textarea rows={1} placeholder={active ? 'Ask about this session…' : 'Ask without capture…'}
                  aria-label="Ask Companion" value={draft} ref={input} maxLength={2000} onChange={(e) => setDraft(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      send();
                    }
                  }} />
                {pending && !draft.trim() ? <IconButton label="Stop response" icon={Square} onClick={() => act('cancel')} /> :
                  <button className="send" disabled={!draft.trim()} aria-label="Send question" onClick={send}><ArrowUp size={16} /></button>}
              </div>
              {!showSetup && <div className="model-line"><ModelName model={settings.model} />
                {(state.shortcut || state.assistShortcut) && (
                  <span className="ml-auto">
                    {[state.assistShortcut && '⌥⇧↩ answer', state.shortcut && '⌥⇧Space chat'].filter(Boolean).join(' · ')}
                  </span>
                )}</div>}
            </footer>
          )}
        </div>
      ) : tip ? (
        <div className="bubble peek" data-hit>
          <Reply key={tip.id} answer={tip} peek pending={pending === tip} />
          <button className="follow" onClick={() => act('expand')}><MessageCircle size={13} />Ask a follow-up</button>
        </div>
      ) : null}
      <div className="dock">
        {collapsed && active && (
          <div className="mini-status" data-hit>
            <button className="readout" onClick={() => act('expand')} title={error || state.source.name}>
              <span className={'indicator ' + phase} />
              {error ? 'Check session' : starting ? 'Starting…' : phase === 'paused' ? 'Paused' : <Timer state={state} />}
              {settings.screen && <Monitor size={13} aria-label="Screen" />}
              {settings.audio && <Volume2 size={13} aria-label="System audio" />}
              {settings.mic && <Mic size={13} aria-label="Microphone" />}
            </button>
            {!starting && <IconButton label={live ? 'Pause session' : 'Resume session'} icon={live ? Pause : Play} onClick={() => act(live ? 'pause' : 'start')} />}
            <IconButton label="End session and clear context" icon={Square} className="stop" onClick={() => act('stop')} />
          </div>
        )}
        <button className="pet-button" data-hit {...petDrag} onClick={() => act(collapsed ? 'expand' : 'collapse')}
          title={[
            'Drag to move',
            state.assistShortcut && '⌥ ⇧ ↩ to answer',
            state.shortcut ? '⌥ ⇧ Space to chat' : 'Click to chat',
          ].filter(Boolean).join(' · ')} aria-label={collapsed ? 'Open Companion' : 'Minimize Companion'}>
          <Pet size={82} live={live} thinking={Boolean(pending) || starting} paused={phase === 'paused'} />
        </button>
      </div>
    </main>
  );
}

function Companion() {
  const root = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<CompanionState | null>(null);
  useEffect(() => {
    const unsubscribe = bridge.onState(setState);
    void bridge.get().then((initial) => setState((existing) => existing ?? initial));
    return unsubscribe;
  }, []);
  useLayoutEffect(() => {
    const el = root.current!;
    const observer = new ResizeObserver(() => {
      if (!el.offsetWidth || !el.offsetHeight) return;
      bridge.layout({ type: 'size', width: el.offsetWidth, height: el.offsetHeight });
    });
    const size = () => el.style.setProperty('--work-height', window.screen.availHeight + 'px');
    size();
    window.addEventListener('resize', size);
    observer.observe(el);
    let ignored = false;
    const move = (e: MouseEvent) => {
      if (e.buttons) return;
      const value = !(e.target instanceof Element && e.target.closest('[data-hit]'));
      if (value !== ignored) bridge.layout({ type: 'ignore', value: ignored = value });
    };
    window.addEventListener('mousemove', move);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', size);
      window.removeEventListener('mousemove', move);
    };
  }, []);
  return <div ref={root} className="shell">{state && <Panel key={state.generation} state={state} />}</div>;
}

createRoot(document.getElementById('root')!).render(<Companion />);
