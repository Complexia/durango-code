import { app, BrowserWindow, globalShortcut, ipcMain, powerMonitor, systemPreferences, utilityProcess } from 'electron';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { dictationControls } from './dictation-controls.js';
import { openDictationKey } from './dictation-key.js';
import { showDictationPanel } from './dictation-panel.js';
import { startMacCapture } from './companion/capture.js';
import { installed, installModel, modelFile, transcribeLocal } from './dictation-local.js';

const apple = process.platform === 'darwin' && process.arch === 'arm64' && parseInt(process.getSystemVersion(), 10) >= 26;
const nano = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'].includes(process.platform + '-' + process.arch);

function failure(engine, error) {
  if (engine === 'cloud') {
    if (error?.status === 402) return 'Insufficient Durango credits.';
    if (error?.status === 403) return 'Durango dictation requires Pro or Ultra.';
    if (error?.code === 'not_signed_in') return 'Sign in to use Durango dictation.';
    return 'Durango dictation unavailable. Check your connection and account.';
  }
  if (engine === 'nano') return 'Could not load Cohere Nano. Check your connection and available disk space.';
  return 'Apple dictation unavailable. Check your language and microphone settings.';
}

// Only the owning main frame may finish or cancel its recording. Keep the
// engine and the paying account fixed from before capture until delivery.
export function registerDictation({ isMain, resolveHelper, client }) {
  let active, support;
  // Share the capability probe across windows. The helper still rechecks
  // system availability and locale when capture actually starts.
  const appleSupported = () => support ??= (async () => {
    if (!apple) return false;
    try {
      const helper = await resolveHelper();
      if (!helper) return false;
      await promisify(execFile)(helper, ['dictation-support'], { timeout: 5000 });
      return true;
    } catch { return false; }
  })();
  const file = () => modelFile(app.getPath('userData'));
  ipcMain.handle('dictation:available', async event => {
    if (isMain(event)) return { apple: await appleSupported(), nano, downloaded: nano && await installed(file()) };
  });
  ipcMain.handle('dictation:start', async (event, id, engine, userId, shortcutStart) => {
    if (!isMain(event) || typeof id !== 'string' || !id || active ||
        !(engine === 'cloud' || (engine === 'nano' && nano) || (engine === 'apple' && apple))) return false;
    const owner = event.sender;
    const win = BrowserWindow.fromWebContents(owner);
    if (!win) return false;
    const abort = new AbortController();
    const { signal } = abort;
    const send = payload => {
      if (!signal.aborted && !owner.isDestroyed()) owner.send('dictation:update', { id, ...payload });
    };
    let timer;
    const cancel = () => {
      if (signal.aborted) return;
      clearTimeout(timer);
      owner.off('destroyed', cancel);
      owner.off('render-process-gone', cancel);
      active = null;
      abort.abort();
    };
    const fail = error => { send({ phase: 'error', text: error }); cancel(); };
    const deadline = ms => {
      clearTimeout(timer);
      timer = setTimeout(() => fail('Dictation timed out.'), ms);
    };
    let prepared = false;
    const ready = () => { prepared = true; deadline(190000); send({ phase: 'recording' }); };
    const done = text => {
      if (!text.trim()) return fail('No speech detected.');
      send({ phase: 'done', text: text.trim() });
      cancel();
    };
    let capture, account;
    let finishing = false;
    const finish = async pcm => {
      if (!prepared || finishing) return;
      finishing = true;
      deadline(engine === 'apple' ? 15000 : 135000);
      try {
        if (engine === 'apple') return capture.finish();
        if (!(pcm instanceof ArrayBuffer) || pcm.byteLength < 12800 || pcm.byteLength > 5760000 || pcm.byteLength % 2) {
          return fail('Record between 0.4 seconds and 3 minutes.');
        }
        if (engine === 'cloud') return done(await client.transcribeDictation(account, pcm, signal));
        const entry = app.isPackaged
          ? path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'transcribe-cpp', 'dictation-worker.cjs')
          : path.join(app.getAppPath(), 'src', 'dictation-worker.cjs');
        done(await transcribeLocal(utilityProcess.fork, entry, file(), pcm, signal));
      } catch (error) {
        fail(failure(engine, error));
      }
    };
    active = { id, owner, cancel, finish, fail };
    owner.once('destroyed', cancel);
    owner.once('render-process-gone', cancel);
    deadline(600000);
    try {
      const controls = dictationControls({
        owner, win, powerMonitor, globalShortcut, signal, shortcutStart: shortcutStart === true,
        openKey: () => openDictationKey(app.isPackaged
          ? path.join(process.resourcesPath, 'app.asar.unpacked') : app.getAppPath()),
        showPanel: (started, stop, discard) => showDictationPanel(started, stop, discard, engine),
        finish() {
          if (finishing) return;
          deadline(10000);
          send({ phase: 'finish' });
        },
        discard(reason) {
          if (reason) return fail(reason);
          send({ phase: 'cancelled' });
          cancel();
        },
      });
      if (signal.aborted) return true;
      active.control = controls;
      if (engine === 'apple') {
        if (!await appleSupported()) return fail(failure(engine));
        let committed = '';
        capture = await startMacCapture({
          settings: { dictation: true, mic: true }, signal,
          send: data => {
            if (data.event === 'ready') ready();
            if (data.event === 'error') fail(data.message);
            if (data.event === 'preparing') send({ phase: 'preparing', text: data.message });
            if (data.event === 'speech') {
              const text = (committed + ' ' + data.text.trim()).trim();
              if (data.final) committed = text;
              send({ phase: 'partial', text });
            }
            if (data.event === 'finished') done(committed);
          },
        }, { resolveHelper, systemPreferences });
      } else {
        if (engine === 'nano') {
          await installModel(file(), signal, percent => send({ phase: 'preparing', text: 'Downloading Cohere Nano · ' + percent + '%' }));
        } else {
          account = await client.prepareDictation(signal, userId);
        }
        if (!signal.aborted) ready();
      }
    } catch (error) {
      fail(failure(engine, error));
    }
    return true;
  });
  ipcMain.on('dictation:control', (event, id, action) => {
    if (isMain(event) && active && active.id === id && active.owner === event.sender) active.control?.(action);
  });
  ipcMain.handle('dictation:end', (event, id, discard, pcm) => {
    if (!isMain(event) || !active || active.id !== id || active.owner !== event.sender) return;
    if (discard) active.cancel();
    else void active.finish(pcm);
  });
  return () => active?.fail('Dictation cancelled.');
}
