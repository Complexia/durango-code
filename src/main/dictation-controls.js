const accelerator = 'CommandOrControl+Shift+D';
const interrupts = ['lock-screen', 'suspend', 'user-did-resign-active'];

// Scope every listener, timer and shortcut to the recording that created it.
// A tap latches recording. A hold ends on release, even outside this window.
export function dictationControls({
  owner, win, powerMonitor, globalShortcut, openKey, showPanel, shortcutStart,
  finish, discard, signal,
}) {
  const pressed = Date.now();
  let pending = shortcutStart;
  let key = pending ? openKey() : null;
  let poll, limit, panel, started;
  let registered = false;
  let stopped = false;
  const stopPolling = () => {
    clearInterval(poll);
    key?.close?.();
    key = null;
    pending = false;
  };
  const hide = () => {
    if (registered) globalShortcut.unregister(accelerator);
    registered = false;
    panel?.destroy();
    panel = null;
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    stopPolling();
    clearTimeout(limit);
    hide();
    win.off('blur', background);
    win.off('focus', hide);
  };
  const requestFinish = () => {
    if (stopped) return;
    stop();
    finish();
  };
  const background = () => {
    if (stopped) return;
    if (pending && !key) return discard('Could not track key release. Tap the shortcut to dictate across windows.');
    if (!pending && !registered) {
      try { registered = globalShortcut.register(accelerator, requestFinish); }
      catch { /* The floating controls also work when the shortcut is taken. */ }
    }
    if (started && !panel) {
      try { panel = showPanel(started, requestFinish, () => discard()); }
      catch { discard('Could not show background dictation controls.'); }
    }
  };
  const release = () => {
    if (!pending || stopped) return;
    stopPolling();
    if (Date.now() - pressed >= 450) requestFinish();
    else if (!win.isFocused()) background();
  };
  const interrupt = () => discard();
  const navigate = (details, _url, inPlace, mainFrame) => {
    if ((details.isMainFrame ?? mainFrame) && !(details.isSameDocument ?? inPlace)) discard();
  };
  owner.on('did-start-navigation', navigate);
  win.on('blur', background);
  win.on('focus', hide);
  for (const event of interrupts) powerMonitor.on(event, interrupt);
  signal.addEventListener('abort', () => {
    stop();
    owner.off('did-start-navigation', navigate);
    for (const event of interrupts) powerMonitor.off(event, interrupt);
  }, { once: true });

  // Only trust a global release after observing the matching press. Some
  // systems always report "up" while keyboard access is restricted.
  if (key?.down()) {
    poll = setInterval(() => {
      if (!key?.down()) release();
    }, 25);
  } else {
    key?.close?.();
    key = null;
  }
  if (!win.isFocused()) background();
  return action => {
    if (stopped) return;
    if (action === 'released') {
      if (!key?.down()) release();
    } else if (action === 'listening' && !started) {
      started = Date.now();
      limit = setTimeout(() => pending ? discard() : requestFinish(), 180000);
      if (!win.isFocused()) background();
    } else if (action === 'stopping') stop();
  };
}
