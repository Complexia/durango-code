import {
  app, BrowserWindow, clipboard, desktopCapturer, globalShortcut, ipcMain, powerMonitor, screen, systemPreferences,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../atomic-write.js';
import { sendToAllWindows } from '../events.js';
import { companionSettings } from '../../shared/companion.ts';
import { startMacCapture } from './capture.js';
import { CompanionSession } from './session.ts';

const shortcut = 'Alt+Shift+Space';
const assistShortcut = 'Alt+Shift+Return';
const supported = process.platform === 'darwin';
const preferences = () => path.join(app.getPath('userData'), 'companion.json');
const clamp = (n, min, max) => Math.round(Math.max(min, Math.min(max, n)));
const displaySource = (display) => ({
  kind: 'display', id: 'display:' + display.id, name: display.label || 'Display ' + (screen.getAllDisplays().findIndex((item) => item.id === display.id) + 1),
});
const readSettings = () => {
  try { return JSON.parse(fs.readFileSync(preferences(), 'utf8')); } catch { return {}; }
};

export const registerCompanion = ({ resolveHelper, runTurn, isMain, isQuitting, openPrivacySettings }) => {
  let panel = null;
  let session = null;
  let collapsed = false;
  let opening = false;
  let quitting = false;
  let registered = false;
  let assistRegistered = false;
  let anchor = null;
  let drag = null;
  let ignore = false;
  let lastStatus;
  let choices = [];
  let preferencesQueue = Promise.resolve();
  let savedSettings = companionSettings();
  let publishTimer;
  let hiddenCheck;
  const speechSupported = supported && Number(process.getSystemVersion().split('.')[0]) >= 26;
  const status = () => ({
    visible: Boolean(panel),
    shortcut: registered,
    assistShortcut: assistRegistered,
    phase: session?.phase ?? 'off',
    hideFromCapture: (session?.settings ?? savedSettings).hideFromCapture,
  });
  const state = () => ({ ...session.state(), ...status(), collapsed, speechSupported });
  const own = (event) => panel && event.sender === panel.webContents && event.senderFrame === event.sender.mainFrame;
  const applyContentProtection = () => {
    if (!panel || panel.isDestroyed()) return;
    panel.setContentProtection(Boolean((session?.settings ?? savedSettings).hideFromCapture));
  };

  const save = () => {
    // Explicit allowlist. No source names, prompts, observations or responses.
    const data = JSON.stringify({ visible: Boolean(panel), anchor, settings: savedSettings });
    preferencesQueue = preferencesQueue
      .then(() => writeFileAtomic(preferences(), data, { mode: 0o600 }))
      .catch(() => console.warn('Could not save Companion preferences.'));
  };
  const stopIfHidden = () => {
    if (app.isHidden() || !panel?.isVisible()) session?.stop();
  };
  const publishStatus = () => {
    const next = status();
    if (JSON.stringify(next) === lastStatus) return;
    lastStatus = JSON.stringify(next);
    sendToAllWindows('companion:status', next);
    clearInterval(hiddenCheck);
    if (next.phase === 'live' || next.phase === 'starting') {
      stopIfHidden();
      // Privacy fail-safe only while actively capturing (zero cost when idle):
      // Electron's `app` has no 'hide' event, and ⌘H hides floating NSPanels
      // via AppKit without reliably emitting BrowserWindow 'hide'.
      hiddenCheck = setInterval(stopIfHidden, 2000);
      hiddenCheck.unref();
    }
  };
  const changed = () => {
    if (publishTimer) return;
    // Coalesce partial speech and token bursts into one renderer update.
    publishTimer = setTimeout(() => {
      publishTimer = null;
      publishStatus();
      if (panel && !panel.isDestroyed()) panel.webContents.send('companion:state', state());
    }, 24);
  };

  // Pin the bottom-right corner (the pet) across bubble resizes. Clamp the
  // bubble rather than moving the saved pet position when revealing a reply.
  function position(width, height) {
    if (!panel) return;
    const area = screen.getDisplayNearestPoint(anchor).workArea;
    width = clamp(width, 76, Math.min(430, area.width));
    height = clamp(height, 76, Math.min(730, area.height));
    panel.setBounds({
      x: clamp(anchor.x - width + 46, area.x, area.x + area.width - width),
      y: clamp(anchor.y - height + 46, area.y, area.y + area.height - height),
      width, height,
    });
  }

  const displaysChanged = () => {
    if (!panel) return;
    const { width, height } = panel.getBounds();
    position(width, height);
    if (session.source.kind === 'display' && !screen.getAllDisplays().some((d) => displaySource(d).id === session.source.id)) {
      session.stop();
      session.selectSource(displaySource(screen.getDisplayNearestPoint(anchor)));
    }
  };
  const collapse = (value, focus = false) => {
    if (!panel) return;
    collapsed = value;
    if (value) {
      // Minimize keeps listening, including a reply that is still arriving.
      const { suggestion, pending } = session.state();
      if (suggestion && !pending) session.dismiss();
      if (panel.isFocused()) panel.blur();
    }
    changed();
    if (focus) {
      // Ignore activation caused by this focus transfer only. A subsequent
      // click on the Dock should still reopen a project window.
      opening = true;
      try {
        panel.show();
        panel.focus();
      } finally {
        setImmediate(() => { opening = false; });
      }
      panel.webContents.send('companion:focus');
    }
  };
  const reset = () => {
    session?.stop();
    if (panel) {
      session.selectSource(displaySource(screen.getDisplayNearestPoint(anchor)));
      collapsed = true;
      choices = [];
    }
    changed();
  };
  const close = (persist = true) => {
    const current = panel;
    if (!current) return;
    panel = null;
    session.stop();
    session = null;
    drag = null;
    choices = [];
    if (registered) globalShortcut.unregister(shortcut);
    if (assistRegistered) globalShortcut.unregister(assistShortcut);
    registered = false;
    assistRegistered = false;
    if (!current.isDestroyed()) current.destroy();
    if (persist) save();
    publishStatus();
  };

  function show(mini = false) {
    if (!supported || isQuitting()) return;
    if (panel) {
      collapse(false, true);
      return;
    }
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const area = display.workArea;
    if (!anchor || !screen.getAllDisplays().some(({ bounds: b }) => anchor.x >= b.x && anchor.y >= b.y &&
        anchor.x < b.x + b.width && anchor.y < b.y + b.height)) {
      anchor = { x: area.x + area.width - 83, y: area.y + area.height - 72 };
    }
    collapsed = mini;
    ignore = false;
    const win = new BrowserWindow({
      title: 'Durango Companion', type: 'panel', width: 96, height: 96, show: false,
      frame: false, transparent: true, hasShadow: false, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
      acceptFirstMouse: true, backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'companion-preload.cjs'),
        sandbox: true, nodeIntegration: false, contextIsolation: true,
        partition: 'companion', spellcheck: false,
      },
    });
    panel = win;
    session = new CompanionSession({
      source: displaySource(screen.getDisplayNearestPoint(anchor)), settings: savedSettings, runTurn, changed,
      startCapture: (options) => startMacCapture(options, {
        resolveHelper, systemPreferences, excludeId: win.getMediaSourceId().split(':')[1],
      }),
    });
    win.setAlwaysOnTop(true, 'floating');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    applyContentProtection();
    position(96, 96);
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    wc.session.setPermissionCheckHandler(() => false);
    wc.on('will-navigate', (event) => event.preventDefault());
    wc.on('will-attach-webview', (event) => event.preventDefault());
    wc.on('did-start-loading', () => { if (panel === win && win.isVisible()) reset(); });
    wc.on('render-process-gone', () => { if (panel === win) close(); });
    win.on('closed', () => { if (panel === win) close(!quitting && !isQuitting()); });
    win.on('hide', () => { if (panel === win) reset(); });
    win.on('unresponsive', () => { if (panel === win) reset(); });
    win.once('ready-to-show', () => {
      if (panel !== win) return;
      win.showInactive();
      changed();
    });
    registered = globalShortcut.register(shortcut, () => {
      if (!panel) return;
      if (collapsed || !panel.isFocused()) collapse(false, true);
      else collapse(true);
    });
    assistRegistered = globalShortcut.register(assistShortcut, () => {
      if (!panel || !session) return;
      if (session.phase === 'live' || session.phase === 'paused') {
        if (!panel.isVisible()) panel.showInactive();
        session.assist();
      } else if (session.phase === 'off') {
        collapse(false, true);
      }
    });
    const loading = MAIN_WINDOW_VITE_DEV_SERVER_URL
      ? win.loadURL(new URL('companion.html', MAIN_WINDOW_VITE_DEV_SERVER_URL).href)
      : win.loadFile(path.join(__dirname, '../renderer', MAIN_WINDOW_VITE_NAME, 'companion.html'));
    void loading.catch(() => { if (panel === win) close(); });
    publishStatus();
  }

  ipcMain.handle('companion:getStatus', (event) => isMain(event) ? status() : null);
  ipcMain.handle('companion:setVisible', (event, visible) => {
    if (!isMain(event) || !supported) return null;
    if (visible === true) { show(); save(); }
    else if (visible === false) close();
    return status();
  });
  ipcMain.handle('companion:setHideFromCapture', (event, hidden) => {
    if (!isMain(event) || !supported || typeof hidden !== 'boolean') return null;
    savedSettings = companionSettings({ ...savedSettings, hideFromCapture: hidden });
    if (session) {
      session.configure({ hideFromCapture: hidden });
      savedSettings = session.settings;
    }
    applyContentProtection();
    save();
    publishStatus();
    return status();
  });
  ipcMain.handle('companion:get', (event) => own(event) ? state() : null);
  ipcMain.handle('companion:sources', async (event) => {
    if (!own(event) || (session.phase !== 'off' && session.phase !== 'paused')) return [];
    const current = panel;
    const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } }).catch(() => []);
    if (panel !== current || (session.phase !== 'off' && session.phase !== 'paused')) return [];
    const self = panel.getMediaSourceId().split(':')[1];
    choices = [
      ...screen.getAllDisplays().map(displaySource),
      ...sources.filter((item) => item.name && /^window:\d+:/.test(item.id) && item.id.split(':')[1] !== self)
        .map((item) => ({ kind: 'window', id: item.id.split(':').slice(0, 2).join(':'), name: item.name.slice(0, 120) })),
    ];
    return choices;
  });
  ipcMain.on('companion:action', (event, action) => {
    if (!own(event) || !action || isQuitting()) return;
    switch (action.type) {
      case 'start':
        if (panel.isVisible() && !app.isHidden()) session.start();
        break;
      case 'pause': session.pause(); break;
      case 'stop': session.stop(); break;
      case 'settings':
        if (action.value && typeof action.value === 'object') {
          session.configure(action.value);
          savedSettings = session.settings;
          applyContentProtection();
          save();
          publishStatus();
        }
        break;
      case 'source': {
        const choice = choices.find((item) => item.id === action.id);
        if (choice) session.selectSource(choice);
        break;
      }
      case 'ask': session.ask(action.question); break;
      case 'assist': session.assist(); break;
      case 'cancel': session.cancel(); break;
      case 'clear': session.clear(); break;
      case 'dismiss': session.dismiss(); break;
      case 'collapse': collapse(true); break;
      case 'expand': collapse(false, true); break;
      case 'copy': {
        const answer = session.state().answers.find((item) => item.id === action.id);
        if (answer) clipboard.writeText(answer.text);
        break;
      }
      case 'permission': {
        if (action.name === 'screen' || action.name === 'microphone') {
          void openPrivacySettings(action.name === 'microphone' ? 'microphone' : 'screen-recording').catch(() => {});
        }
        break;
      }
      case 'hide': close(); break;
    }
  });

  ipcMain.on('companion:layout', (event, input) => {
    if (!own(event) || !input) return;
    if (input.type === 'size' && Number.isFinite(input.width) && Number.isFinite(input.height)) {
      position(input.width, input.height);
    } else if (input.type === 'ignore' && !drag && ignore !== input.value) {
      ignore = input.value === true;
      panel.setIgnoreMouseEvents(ignore, { forward: true });
    } else if (input.type === 'dragStart') {
      drag = { cursor: screen.getCursorScreenPoint(), bounds: panel.getBounds(), moved: false };
    } else if (drag && input.type === 'dragMove') {
      drag.moved = true;
      const cursor = screen.getCursorScreenPoint();
      const { x, y, width, height } = drag.bounds;
      anchor = { x: x + width - 46 + cursor.x - drag.cursor.x, y: y + height - 46 + cursor.y - drag.cursor.y };
      position(width, height);
    } else if (input.type === 'dragEnd' && drag) {
      const moved = drag.moved;
      drag = null;
      if (!moved) return;
      const bounds = panel.getBounds();
      anchor = { x: bounds.x + bounds.width - 46, y: bounds.y + bounds.height - 46 };
      save();
    }
  });

  return {
    start() {
      if (!supported) return;
      const saved = readSettings();
      savedSettings = companionSettings(saved?.settings);
      if (!speechSupported) savedSettings = { ...savedSettings, screen: true, audio: false, mic: false };
      if (Number.isFinite(saved?.anchor?.x) && Number.isFinite(saved?.anchor?.y)) anchor = saved.anchor;
      app.on('before-quit', () => { quitting = true; });
      app.on('did-resign-active', () => {
        setTimeout(stopIfHidden, 50).unref?.();
      });
      for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, displaysChanged);
      for (const event of ['lock-screen', 'suspend', 'user-did-resign-active']) powerMonitor.on(event, reset);
      if (saved?.visible === true) show(true);
    },
    toggle() {
      if (panel) close();
      else { show(); save(); }
    },
    providerChanged(ids) {
      if (session && ids.includes(session.model.provider)) reset();
    },
    reset,
    isVisible: () => Boolean(panel),
    isOpening: () => opening,
    dispose: () => close(false),
  };
};
