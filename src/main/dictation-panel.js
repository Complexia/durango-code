import { BrowserWindow, screen } from 'electron';

// Static, isolated panel. Its only inputs are the start time and a fixed
// engine label. Never put a transcript, account or workspace in this window.
export function showDictationPanel(started, finish, discard, engine) {
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const width = 254, height = 54;
  const panel = new BrowserWindow({
    title: 'Durango dictation', width, height, show: false,
    x: Math.round(area.x + (area.width - width) / 2), y: area.y + area.height - height - 28,
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    frame: false, transparent: true, resizable: false, fullscreenable: false,
    focusable: false, acceptFirstMouse: true, skipTaskbar: true,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, partition: 'dictation-panel' },
  });
  panel.setAlwaysOnTop(true, 'floating');
  if (process.platform === 'darwin') panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  const wc = panel.webContents;
  wc.on('will-navigate', event => event.preventDefault());
  wc.setWindowOpenHandler(({ url }) => {
    // Return the denial before the callback destroys this window.
    if (url === 'about:blank?finish') setImmediate(finish);
    if (url === 'about:blank?cancel') setImmediate(discard);
    return { action: 'deny' };
  });
  wc.once('render-process-gone', discard);
  panel.once('closed', discard);
  panel.once('ready-to-show', () => { if (!panel.isDestroyed()) panel.showInactive(); });
  const html = `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
    <style>
      *{box-sizing:border-box}
      body{margin:2px;display:flex;align-items:center;height:50px;padding:0 8px 0 15px;gap:9px;
        background:#202125;border:1px solid #48494d;border-radius:25px;color:white;
        font:500 13px system-ui;user-select:none;-webkit-app-region:drag}
      i{width:9px;height:9px;border-radius:50%;background:#ff6065;box-shadow:0 0 0 4px #ff606522}
      time{font-variant-numeric:tabular-nums;color:#c9cbd1;margin-right:auto}
      a{display:grid;place-items:center;border-radius:16px;height:32px;width:32px;
        font-size:19px;color:#ddd;text-decoration:none;-webkit-app-region:no-drag}
      a:hover{background:#414247}a:last-of-type{background:#fafafa;color:#18191b;font:600 13px system-ui;width:56px}
      a:last-of-type:hover{background:#dce1ee}
    </style>
    <i></i>${engine === 'cloud' ? 'Cloud' : 'Local'} <time></time>
    <a target="_blank" href="about:blank?cancel" title="Discard recording" aria-label="Discard recording">×</a>
    <a target="_blank" href="about:blank?finish" title="Stop and transcribe">Stop</a>
    <script>
      function tick(){
        const s = Math.max(0,Math.floor((Date.now()-${started})/1000));
        document.querySelector('time').textContent = Math.floor(s/60)+':'+String(s%60).padStart(2,'0');
      }
      tick(); setInterval(tick,250)
    </script>`;
  void panel.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {
    if (!panel.isDestroyed()) discard();
  });
  return { destroy() {
    panel.off('closed', discard);
    wc.off('render-process-gone', discard);
    if (!panel.isDestroyed()) panel.destroy();
  } };
}
