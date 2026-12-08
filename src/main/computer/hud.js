// Floating always-on-top, non-activating HUD pill for native Computer Use.
// Displays a compact dark glass pill at top-center of the active display when
// an agent is controlling desktop apps: Durango status dot, mode badge
// (`Background` vs `Screen Control`), last action summary, a `Take Over`
// button, and "Esc or move mouse to pause".

const HUD_WIDTH = 520;
const HUD_HEIGHT = 48;
const HUD_TOP_MARGIN = 12;

const hudWindows = new WeakSet();

/** Returns true if `target` is a floating Computer Use HUD BrowserWindow. */
export const isHudWindow = (target) => Boolean(target && typeof target === 'object' && hudWindows.has(target));

/** Builds the self-contained HTML/CSS/JS document for the floating HUD pill. */
export const buildHudHtml = () => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Durango Desktop Control</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }
  .wrap {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 4px;
  }
  .pill {
    display: flex;
    align-items: center;
    gap: 8px;
    max-width: 100%;
    height: 38px;
    padding: 0 10px 0 12px;
    border-radius: 999px;
    background: rgba(20, 20, 24, 0.9);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
    color: #f4f4f5;
    font-size: 12px;
    line-height: 1;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    flex-shrink: 0;
    background: #34d399;
    box-shadow: 0 0 8px rgba(52, 211, 153, 0.7);
  }
  .pill[data-mode="screen"] .dot {
    background: #f59e0b;
    box-shadow: 0 0 8px rgba(245, 158, 11, 0.75);
  }
  .pill[data-state="paused_by_user"] .dot {
    background: #f87171;
    box-shadow: 0 0 8px rgba(248, 113, 113, 0.7);
  }
  .badge {
    flex-shrink: 0;
    padding: 3px 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.01em;
    background: rgba(52, 211, 153, 0.16);
    color: #6ee7b7;
  }
  .pill[data-mode="screen"] .badge {
    background: rgba(245, 158, 11, 0.18);
    color: #fcd34d;
  }
  .pill[data-state="paused_by_user"] .badge {
    background: rgba(248, 113, 113, 0.18);
    color: #fca5a5;
  }
  .summary {
    min-width: 0;
    max-width: 170px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #d4d4d8;
    font-size: 11.5px;
  }
  .hint {
    flex-shrink: 0;
    color: #a1a1aa;
    font-size: 10.5px;
    white-space: nowrap;
  }
  .btn {
    flex-shrink: 0;
    height: 24px;
    padding: 0 9px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.18);
    background: rgba(255, 255, 255, 0.1);
    color: #ffffff;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    transition: background 120ms ease;
  }
  .btn:hover {
    background: rgba(255, 255, 255, 0.2);
  }
  .pill[data-state="paused_by_user"] .btn {
    border-color: rgba(52, 211, 153, 0.4);
    background: rgba(52, 211, 153, 0.18);
    color: #a7f3d0;
  }
</style>
</head>
<body>
  <div class="wrap">
    <div id="pill" class="pill" data-state="active" data-mode="background">
      <span class="dot" aria-hidden="true"></span>
      <span id="badge" class="badge">Background</span>
      <span id="summary" class="summary">Desktop Control active</span>
      <span id="hint" class="hint">Esc or move mouse to pause</span>
      <button id="actionBtn" class="btn" type="button">Take Over</button>
    </div>
  </div>
  <script>
    (function () {
      var pill = document.getElementById('pill');
      var badge = document.getElementById('badge');
      var summary = document.getElementById('summary');
      var hint = document.getElementById('hint');
      var btn = document.getElementById('actionBtn');
      var currentState = 'active';
      var commandSeq = 0;

      btn.addEventListener('click', function () {
        var cmd = currentState === 'paused_by_user' ? 'resume' : 'takeover';
        commandSeq += 1;
        document.title = 'durango-hud:' + cmd + ':' + commandSeq + ':' + Date.now();
      });

      window.__setHudState = function (next) {
        if (!next || typeof next !== 'object') return;
        currentState = next.state === 'paused_by_user' ? 'paused_by_user' : 'active';
        var mode = next.mode === 'screen' ? 'screen' : 'background';
        pill.setAttribute('data-state', currentState);
        pill.setAttribute('data-mode', mode);
        if (currentState === 'paused_by_user') {
          badge.textContent = 'Paused';
          summary.textContent = next.action || 'You have control';
          hint.textContent = 'Agent paused';
          btn.textContent = 'Resume';
        } else {
          badge.textContent = mode === 'screen' ? 'Screen Control' : 'Background';
          summary.textContent = next.action || 'Durango controlling desktop';
          hint.textContent = 'Esc or move mouse to pause';
          btn.textContent = 'Take Over';
        }
      };
    })();
  </script>
</body>
</html>`;

const loadElectron = async (injected) => {
  if (injected) return injected;
  try {
    return await import('electron');
  } catch {
    return null;
  }
};

/**
 * Creates the Electron floating HUD controller for Computer Use.
 * Accepts an optional `electron` object (`{ BrowserWindow, screen }`) for unit tests.
 */
export const createComputerHud = ({ electron = null, onTakeover = null, onResume = null } = {}) => {
  let win = null;
  let creatingPromise = null;
  let loaded = false;
  let disposed = false;
  let hudState = {
    visible: false,
    state: 'idle',
    mode: 'background',
    action: '',
  };

  const positionWindow = (electronApi, targetWin) => {
    try {
      const cursor = electronApi.screen?.getCursorScreenPoint?.();
      const display =
        (cursor && electronApi.screen?.getDisplayNearestPoint?.(cursor)) ||
        electronApi.screen?.getPrimaryDisplay?.();
      const area = display?.workArea ?? display?.bounds ?? { x: 0, y: 0, width: 1280, height: 800 };
      const x = Math.round(area.x + (area.width - HUD_WIDTH) / 2);
      const y = Math.round(area.y + HUD_TOP_MARGIN);
      targetWin.setBounds?.({ x, y, width: HUD_WIDTH, height: HUD_HEIGHT });
    } catch {
      // ignore display lookup errors
    }
  };

  const pushStateToWindow = () => {
    if (!win || win.isDestroyed?.() || !loaded) return;
    const payload = JSON.stringify({
      state: hudState.state,
      mode: hudState.mode,
      action: hudState.action,
    });
    try {
      const maybePromise = win.webContents?.executeJavaScript?.(
        `window.__setHudState && window.__setHudState(${payload});`
      );
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {
      // ignore closed window races
    }
  };

  const ensureWindow = async () => {
    if (disposed) return null;
    if (win && !win.isDestroyed?.()) return win;
    if (creatingPromise) return creatingPromise;

    creatingPromise = (async () => {
      try {
        const electronApi = await loadElectron(electron);
        if (disposed || !electronApi?.BrowserWindow) return null;

        const browserWin = new electronApi.BrowserWindow({
          width: HUD_WIDTH,
          height: HUD_HEIGHT,
          frame: false,
          transparent: true,
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          closable: false,
          skipTaskbar: true,
          focusable: false,
          acceptFirstMouse: true,
          hasShadow: true,
          show: false,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
          },
        });

        hudWindows.add(browserWin);
        browserWin.setAlwaysOnTop?.(true, 'floating');
        browserWin.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
        positionWindow(electronApi, browserWin);

        loaded = false;
        browserWin.webContents?.on?.('did-finish-load', () => {
          loaded = true;
          pushStateToWindow();
        });

        const dispatchHudCommand = (raw) => {
          const token = String(raw ?? '').trim();
          if (!token) return;
          if (token.startsWith('takeover')) {
            onTakeover?.('hud');
          } else if (token.startsWith('resume')) {
            onResume?.();
          }
        };

        // HUD buttons signal via document.title (`page-title-updated`) because
        // Chromium blocks top-frame fragment navigations on `data:` URLs.
        browserWin.webContents?.on?.('page-title-updated', (event, title) => {
          const text = String(title ?? '');
          if (!text.startsWith('durango-hud:')) return;
          event?.preventDefault?.();
          dispatchHudCommand(text.slice('durango-hud:'.length));
        });

        browserWin.webContents?.on?.('did-navigate-in-page', (_event, url) => {
          const hash = String(url ?? '').split('#')[1] ?? '';
          dispatchHudCommand(hash);
        });

        browserWin.on?.('closed', () => {
          if (win === browserWin) {
            win = null;
            loaded = false;
            hudState.visible = false;
          }
        });

        const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(buildHudHtml())}`;
        await Promise.resolve(browserWin.loadURL?.(dataUrl));

        if (disposed) {
          try {
            if (!browserWin.isDestroyed?.()) browserWin.destroy?.();
          } catch {
            // ignore
          }
          return null;
        }
        if (browserWin.isDestroyed?.()) return null;

        loaded = true;
        win = browserWin;
        return win;
      } finally {
        creatingPromise = null;
      }
    })();

    return creatingPromise;
  };

  const show = async ({ state = 'active', mode = 'background', action = '' } = {}) => {
    if (disposed) return false;
    hudState = {
      visible: true,
      state,
      mode: mode === 'screen' ? 'screen' : 'background',
      action: String(action || ''),
    };
    const targetWin = await ensureWindow();
    if (disposed || !targetWin || targetWin.isDestroyed?.()) return false;
    if (!hudState.visible) {
      try {
        targetWin.hide?.();
      } catch {
        // ignore
      }
      return false;
    }
    const electronApi = await loadElectron(electron);
    if (disposed || !hudState.visible || targetWin.isDestroyed?.()) {
      try {
        if (!targetWin.isDestroyed?.()) targetWin.hide?.();
      } catch {
        // ignore
      }
      return false;
    }
    if (electronApi) positionWindow(electronApi, targetWin);
    pushStateToWindow();
    if (typeof targetWin.showInactive === 'function') {
      targetWin.showInactive();
    } else {
      targetWin.show?.();
    }
    return true;
  };

  const update = (partial = {}) => {
    if (disposed) return hudState;
    if (partial.state === 'idle') {
      hide();
      return hudState;
    }
    hudState = {
      ...hudState,
      ...(partial.state ? { state: partial.state } : {}),
      ...(partial.mode === 'background' || partial.mode === 'screen' ? { mode: partial.mode } : {}),
      ...(typeof partial.action === 'string' ? { action: partial.action } : {}),
    };
    pushStateToWindow();
    return hudState;
  };

  const hide = () => {
    hudState = { ...hudState, visible: false, state: 'idle' };
    if (win && !win.isDestroyed?.()) {
      try {
        win.hide?.();
      } catch {
        // ignore
      }
    }
  };

  // Closes the underlying BrowserWindow without permanently disposing the HUD
  // controller, so closing the last main app window does not leave a hidden HUD
  // window blocking Electron's `window-all-closed` event, while reopening via
  // macOS Dock can still show the HUD again on future CUA turns.
  const close = () => {
    hudState = { visible: false, state: 'idle', mode: 'background', action: '' };
    const current = win;
    win = null;
    loaded = false;
    if (current && !current.isDestroyed?.()) {
      try {
        current.destroy?.();
      } catch {
        // ignore
      }
    }
  };

  const dispose = () => {
    disposed = true;
    close();
  };

  return {
    show,
    update,
    hide,
    close,
    dispose,
    getState: () => ({ ...hudState }),
  };
};
