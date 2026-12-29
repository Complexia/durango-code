import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { dictationControls } from '../src/main/dictation-controls.js';
import { createComposerDraftController } from '../src/app/composerDraft';
import { enginePreference, preferenceKey, sameDictationDraft, selectedEngine, insertTranscript, formatTerms } from '../src/app/dictationAudio';
import { captureArguments } from '../src/main/companion/capture.js';
import { createDurangoClient } from '../src/main/durango-client.js';

const mac = { apple: true, nano: true, downloaded: false };
assert.equal(selectedEngine(null, mac), 'apple');
assert.equal(selectedEngine('off', mac), 'off');
assert.equal(selectedEngine('nano', mac), 'nano');
assert.equal(selectedEngine('apple', { ...mac, apple: false }), null);
assert.equal(selectedEngine(null, { ...mac, apple: false }), null);
assert.equal(selectedEngine('cloud', mac), 'cloud');
assert.deepEqual(captureArguments({ settings: { dictation: true, mic: true } }), ['companion', '--mic', '--dictation']);
assert.deepEqual(insertTranscript('Run this now', 4, 8, 'tests'), { text: 'Run tests now', caret: 9 });
assert.equal(insertTranscript('abc!', 3, 3, 'again').text, 'abc again!');
assert.equal(formatTerms('check type script in the blue bird repo', 'blue-bird'), 'check TypeScript in the blue-bird repo');
assert.equal(formatTerms('githubish and pnpm-lock'), 'githubish and pnpm-lock');

let user = 'one';
let posts = 0;
const client = createDurangoClient({
  credentials: { get: async () => ({ key: 'test', baseUrl: 'https://example.test' }) },
  readSession: async () => ({ user: { id: user }, token: 'test' }),
  fetchImpl: async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname, '/api/v1/audio/transcriptions');
    assert.equal(init.redirect, 'error');
    if (url.searchParams.get('dictation') === 'check') {
      assert.equal(init.body, undefined);
      return Response.json({ ok: true, account: 'workspace' });
    }
    posts++;
    assert.equal(new Headers(init.headers).get('x-durango-account'), 'workspace');
    assert.equal((init.body as Uint8Array).byteLength, 32000);
    return Response.json({ ok: true, text: 'hello' });
  },
});
await assert.rejects(client.prepareDictation(undefined, 'two'));
await assert.rejects(client.prepareDictation(undefined, undefined));
const session = await client.prepareDictation(undefined, 'one');
assert.equal(await client.transcribeDictation(session, new ArrayBuffer(32000)), 'hello');
user = 'two';
await assert.rejects(client.transcribeDictation(session, new ArrayBuffer(32000)), /account changed/);
assert.equal(posts, 1);

const prefs = new Map([[preferenceKey(), 'cloud'], [preferenceKey('one'), 'cloud']]);
const storage = { getItem: (key: string) => prefs.get(key) ?? null };
assert.equal(selectedEngine(enginePreference(storage), mac), 'apple');
assert.equal(selectedEngine(enginePreference(storage, 'two'), mac), 'apple');
assert.equal(selectedEngine(enginePreference(storage, 'one'), mac), 'cloud');
prefs.set(preferenceKey(), 'off');
assert.equal(selectedEngine(enginePreference(storage, 'two'), mac), 'off');

const drafts = createComposerDraftController({ load: () => undefined, save: () => {} });
drafts.switchTo('a');
drafts.setStarting('a', true);
drafts.switchTo('b');
const before = drafts.getSnapshot();
drafts.setStarting('a', false);
assert.ok(sameDictationDraft(before, drafts.getSnapshot()));
drafts.setText('typed');
assert.ok(!sameDictationDraft(before, drafts.getSnapshot()));
drafts.switchTo('c');
assert.ok(!sameDictationDraft(before, drafts.getSnapshot()));

function fixture(shortcutStart = false, trackable = true) {
  const owner = new EventEmitter();
  const powerMonitor = new EventEmitter();
  const win = Object.assign(new EventEmitter(), { isFocused: () => focused });
  const abort = new AbortController();
  let focused = true, down = true;
  const state = { finishes: 0, discards: 0, panels: 0, shortcut: undefined as undefined | (() => void) };
  const control = dictationControls({
    owner, win, powerMonitor, shortcutStart, signal: abort.signal,
    openKey: () => trackable ? { down: () => down } : null,
    globalShortcut: {
      register: (_: string, callback: () => void) => { state.shortcut = callback; return true; },
      unregister: () => { state.shortcut = undefined; },
    },
    showPanel: () => {
      state.panels++;
      return { destroy: () => state.panels-- };
    },
    finish: () => { state.finishes++; abort.abort(); },
    discard: () => { state.discards++; abort.abort(); },
  });
  control('listening');
  return { state, owner, powerMonitor, control,
    blur: () => { focused = false; win.emit('blur'); },
    focus: () => { focused = true; win.emit('focus'); },
    release: () => { down = false; },
  };
}

const tap = fixture(true);
tap.release();
tap.control('released');
tap.blur();
assert.equal(tap.state.panels, 1);
tap.owner.emit('did-start-loading');
tap.owner.emit('did-start-navigation', { isMainFrame: false });
tap.owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
assert.equal(tap.state.discards, 0);
tap.focus();
assert.equal(tap.state.panels, 0);
assert.ok(!tap.state.shortcut);
tap.blur();
tap.state.shortcut?.();
assert.equal(tap.state.finishes, 1);
assert.equal(tap.state.panels, 0);
assert.equal(tap.powerMonitor.listenerCount('suspend'), 0);

const hold = fixture(true);
hold.blur();
assert.equal(hold.state.panels, 1);
await new Promise(resolve => setTimeout(resolve, 470));
assert.equal(hold.state.finishes, 0);
hold.release(); // No renderer keyup while a different app has focus.
await new Promise(resolve => setTimeout(resolve, 80));
assert.equal(hold.state.finishes, 1);
assert.equal(hold.state.panels, 0);
assert.equal(hold.state.discards, 0);

const untracked = fixture(true, false);
untracked.blur();
assert.equal(untracked.state.discards, 1);
assert.equal(untracked.state.finishes, 0);
const reload = fixture();
reload.owner.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
assert.equal(reload.state.discards, 1);
for (const event of ['lock-screen', 'suspend', 'user-did-resign-active']) {
  const recording = fixture();
  recording.blur();
  recording.powerMonitor.emit(event);
  assert.equal(recording.state.panels, 0);
  assert.equal(recording.state.finishes, 0);
  assert.equal(recording.state.discards, 1);
}
console.log('Dictation controls, draft isolation, preferences and account binding passed');
