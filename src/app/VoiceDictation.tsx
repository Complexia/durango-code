import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Cloud, HardDriveDownload, Mic, Square, X } from 'lucide-react';
import type { ComposerDraftController } from './composerDraft';
import { formatShortcut, isMacPlatform } from './keyboardShortcuts';
import { enginePreference, preferenceKey, sameDictationDraft, formatTerms, insertTranscript, recordMic, selectedEngine, type Engine, type Engines } from './dictationAudio';

const changed = 'durango-dictation-change';
const label = { apple: 'Apple Speech', nano: 'Cohere Nano', cloud: 'Durango' };
const shortcut = () => formatShortcut('D', { shift: true });

function useEngine(userId?: string) {
  const [available, setAvailable] = useState<Engines>();
  const [revision, refreshPreference] = useState(0);
  const preference = useMemo(() => enginePreference(localStorage, userId), [userId, revision]);
  useEffect(() => {
    const refresh = () => refreshPreference(n => n + 1);
    void window.orion?.dictation?.available().then(setAvailable);
    window.addEventListener(changed, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(changed, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);
  return { available, engine: available ? selectedEngine(preference, available) : null };
}

export function DictationSettings({ close, userId }: { close?: () => void; userId?: string }) {
  const { available, engine } = useEngine(userId);
  const option = (id: Engine | 'off', description: string) => (
    <button type="button" className="dictation-option" disabled={id === 'cloud' && !userId} aria-pressed={engine === id} onClick={() => {
      localStorage.setItem(preferenceKey(userId), id);
      window.dispatchEvent(new Event(changed));
      close?.();
    }}>
      {id === 'cloud' ? <Cloud size={16} /> : id === 'nano' ? <HardDriveDownload size={16} /> : <Mic size={16} />}
      <span><strong>{id === 'off' ? 'Off' : label[id]}</strong><small>{description}</small></span>
      {engine === id && <Check size={16} />}
    </button>
  );
  if (!available) return null;
  return <>
    <div className="settings-group-label">Voice dictation · {shortcut()}</div>
    <div className="settings-group">
      {available.apple && option('apple', 'On this Mac · Free · Uses the system language')}
      {available.nano && option('nano', available.downloaded ? 'On this device · Free' : 'Free · Downloads 528 MB on first use, then works offline')}
      {option('cloud', !userId ? 'Sign in to choose paid dictation' : 'Pro or Ultra · Sends audio to Microsoft via Durango · About 0.21 credits/min')}
      {option('off', 'Hide the microphone and disable the shortcut')}
    </div>
  </>;
}

type Session = {
  id: string; abort: AbortController; started?: number; timer?: number;
  finish?: () => Promise<ArrayBuffer>; stopping?: boolean;
  snapshot: ReturnType<ComposerDraftController['getSnapshot']>;
  start: number; end: number;
};

export function Dictation({ controller, setText, projectName, userId }: { userId?: string; projectName?: string; controller: ComposerDraftController; setText: (text: string) => void }) {
  const { available, engine } = useEngine(userId);
  const current = useRef<Session | null>(null);
  const [message, setMessage] = useState('');
  const [seconds, setSeconds] = useState(0);
  const [menu, setMenu] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const [recording, setRecording] = useState(false);

  function clear(reason = '') {
    const session = current.current;
    current.current = null;
    if (session) {
      session.abort.abort();
      window.clearInterval(session.timer);
      void window.orion.dictation.end(session.id, true);
    }
    setMessage(reason);
    setRecording(false);
    setSeconds(0);
  }

  async function stop() {
    const session = current.current;
    if (!session?.started || session.stopping) return;
    session.stopping = true;
    window.orion.dictation.control(session.id, 'stopping');
    window.clearInterval(session.timer);
    setRecording(false);
    setMessage('Transcribing…');
    try {
      const pcm = await session.finish?.();
      if (current.current === session) await window.orion.dictation.end(session.id, false, pcm);
    } catch (error) {
      if (current.current === session) clear(error instanceof Error && error.message === 'No speech detected.' ? error.message : 'Could not process the recording.');
    }
  }

  function toggle(shortcutStart = false) {
    if (current.current) return void stop();
    setMenu(false);
    if (!engine || engine === 'off') return setMenu(true);
    const el = controller.getInput();
    if (!el || el.disabled) return;
    const session: Session = {
      id: crypto.randomUUID(), abort: new AbortController(), snapshot: controller.getSnapshot(),
      start: el.selectionStart, end: el.selectionEnd,
    };
    current.current = session;
    setMessage(engine === 'cloud' ? 'Checking plan…' : 'Preparing microphone…');
    void window.orion.dictation.start(session.id, engine, userId, shortcutStart).then(ok => {
      if (!ok && current.current === session) clear('Another recording is active.');
    }).catch(() => {
      if (current.current === session) clear('Could not start dictation.');
    });
  }

  useLayoutEffect(() => {
    const unsubscribe = controller.subscribe(() => {
      const session = current.current;
      if (session && !sameDictationDraft(session.snapshot, controller.getSnapshot())) clear();
    });
    return () => { unsubscribe(); clear(); };
  }, [controller, engine, userId]);

  useEffect(() => {
    if (!engine || engine === 'off') return;
    const off = window.orion.dictation.onUpdate(async data => {
      const session = current.current;
      if (!session || session.id !== data.id) return;
      if (data.phase === 'cancelled') return clear();
      if (data.phase === 'finish') return session.started ? stop() : clear();
      if (data.phase === 'error') return clear(data.text || 'Dictation failed.');
      if (data.phase === 'done') {
        const { snapshot, start, end } = session;
        clear();
        if (!sameDictationDraft(snapshot, controller.getSnapshot()) || !data.text) return;
        const next = insertTranscript(snapshot.text, start, end, formatTerms(data.text, projectName));
        setText(next.text);
        requestAnimationFrame(() => { if (controller.getSnapshot().key === snapshot.key) controller.focus(next.caret); });
        return;
      }
      if (session.stopping) return;
      if (data.phase === 'recording') {
        if (engine !== 'apple') {
          const failed = () => {
            if (current.current === session) clear('Check microphone access and try again.');
          };
          try { session.finish = await recordMic(session.abort.signal, failed); }
          catch { failed(); return; }
        }
        if (session !== current.current) return;
        session.started = Date.now();
        window.orion.dictation.control(session.id, 'listening');
        session.timer = window.setInterval(() => {
          const elapsed = Math.floor((Date.now() - session.started!) / 1000);
          setSeconds(elapsed);
        }, 250);
        setRecording(true);
        setMessage('Listening…');
      } else if (data.text) setMessage(data.text);
    });
    const down = (e: KeyboardEvent) => {
      if (current.current && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        clear();
      } else if ((current.current || e.target === controller.getInput()) && e.shiftKey && !e.altKey &&
          (isMacPlatform() ? e.metaKey : e.ctrlKey) && e.code === 'KeyD') {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) toggle(true);
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === 'KeyD' && current.current) window.orion.dictation.control(current.current.id, 'released');
    };
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    return () => {
      off();
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
    };
  }, [controller, engine, setText, projectName, userId]);

  useEffect(() => {
    if (!menu) return;
    const outside = (e: Event) => { if (!panel.current?.contains(e.target as Node)) setMenu(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(false); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [menu]);

  if (!available || engine === 'off') return null;
  const title = recording ? 'Finish dictation' : engine ? 'Dictate with ' + label[engine] + ' (' + shortcut() + ')' : 'Choose dictation engine';
  return <>
    <button type="button" title={title} aria-label={title} aria-pressed={recording}
      className="dictation-trigger" onMouseDown={e => e.preventDefault()}
      onContextMenu={e => { e.preventDefault(); if (!current.current) setMenu(true); }}
      onClick={() => toggle()} disabled={!!current.current && !recording}>
      {recording ? <Square size={13} fill="currentColor" /> : <Mic size={17} />}
      {!recording && engine === 'cloud' && <Cloud className="dictation-cloud" size={11} />}
    </button>
    {menu && <div className="dictation-menu" ref={panel}><DictationSettings userId={userId} close={() => setMenu(false)} /></div>}
    {message && <div className="dictation-status" role="status">
      {recording && <b>{engine && label[engine]} · {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</b>}
      <span>{message}</span>
      <button type="button" aria-label="Dismiss dictation" title="Dismiss (Esc)" onClick={() => clear()}><X size={14} /></button>
    </div>}
  </>;
}
