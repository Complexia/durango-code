// Chrome DevTools Protocol access to one built-in browser tab through
// Electron's webContents.debugger. Attaches lazily, re-attaches after a
// detach (a crashed renderer, a DevTools window taking over), tracks
// JavaScript dialogs and main-frame navigations for the tab.

const DEFAULT_TIMEOUT_MS = 15_000;
const DOMAINS = ['Page.enable', 'DOM.enable', 'Accessibility.enable', 'Runtime.enable', 'Network.enable'];
const ATTACH_STEP_TIMEOUT_MS = 3_000;

const withTimeout = (promise, timeoutMs, label) => {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
};

export const createCdp = (
  webContents,
  {
    onDialog,
    onNavigationStarted,
    onFrameStoppedLoading,
    onMainFrameNavigated,
    onConsole,
    onNetworkRequest,
    onNetworkResponse,
    onNetworkFinished,
    onNetworkFailed,
    onTargetAttached,
    onTargetDetached,
    onDetach,
    onAutoAttachChange,
    hasOpenDialog,
  } = {}
) => {
  let attachPromise = null;
  let mainFrameId = null;
  const dbg = webContents.debugger;

  const isMainFrameId = (frameId) => !mainFrameId || !frameId || frameId === mainFrameId;

  const handleMessage = (_event, method, params, sessionId) => {
    if (method === 'Page.javascriptDialogOpening') {
      onDialog?.({
        type: params.type,
        message: String(params.message ?? ''),
        defaultPrompt: String(params.defaultPrompt ?? ''),
        url: String(params.url ?? ''),
      });
    } else if (method === 'Page.javascriptDialogClosed') {
      onDialog?.(null);
    } else if (method === 'Page.frameRequestedNavigation') {
      if (!sessionId && isMainFrameId(params?.frameId)) {
        onNavigationStarted?.(params?.url ?? '');
      }
    } else if (method === 'Page.frameStartedLoading') {
      if (!sessionId && isMainFrameId(params?.frameId)) {
        onNavigationStarted?.('');
      }
    } else if (method === 'Page.frameStoppedLoading') {
      if (!sessionId && isMainFrameId(params?.frameId)) {
        onFrameStoppedLoading?.();
      }
    } else if (method === 'Page.frameNavigated') {
      if (!sessionId && !params.frame?.parentId) {
        mainFrameId = params.frame?.id ?? mainFrameId;
        onMainFrameNavigated?.(params.frame?.url ?? '', params.frame ?? null);
      }
    } else if (method === 'Page.navigatedWithinDocument') {
      // Same-document navigations (pushState) keep the DOM, so refs survive.
    } else if (method === 'Runtime.consoleAPICalled') {
      onConsole?.(params);
    } else if (method === 'Network.requestWillBeSent') {
      onNetworkRequest?.(params);
    } else if (method === 'Network.responseReceived') {
      onNetworkResponse?.(params);
    } else if (method === 'Network.loadingFinished') {
      onNetworkFinished?.(params);
    } else if (method === 'Network.loadingFailed') {
      onNetworkFailed?.(params);
    } else if (method === 'Target.attachedToTarget') {
      onTargetAttached?.(params, sessionId || null);
    } else if (method === 'Target.detachedFromTarget') {
      onTargetDetached?.(params);
    }
  };

  const handleDetach = (_event, reason) => {
    attachPromise = null;
    onAutoAttachChange?.(false);
    onDetach?.(reason);
  };

  const attach = () => {
    if (attachPromise) return attachPromise;
    attachPromise = (async () => {
      if (webContents.isDestroyed()) throw new Error('The tab is closed.');
      if (!dbg.isAttached()) {
        try {
          dbg.attach('1.3');
        } catch (error) {
          throw new Error(`Could not attach to the tab (is DevTools open on it?): ${error?.message ?? error}`);
        }
        dbg.removeListener('message', handleMessage);
        dbg.removeListener('detach', handleDetach);
        dbg.on('message', handleMessage);
        dbg.on('detach', handleDetach);
      }
      // A tab that never navigated has no renderer yet and answers nothing;
      // never let enabling a domain hold every later command.
      let complete = true;
      await Promise.all(
        DOMAINS.map((method) =>
          withTimeout(dbg.sendCommand(method, {}), ATTACH_STEP_TIMEOUT_MS, method).catch(() => {
            complete = false;
          })
        )
      );
      // Enable again on the next command once the page has a renderer.
      if (!complete) queueMicrotask(() => { attachPromise = null; });
      if (!hasOpenDialog?.()) {
        try {
          await withTimeout(
            dbg.sendCommand('Target.setAutoAttach', {
              autoAttach: true,
              waitForDebuggerOnStart: false,
              flatten: true,
            }),
            ATTACH_STEP_TIMEOUT_MS,
            'Target.setAutoAttach'
          );
          onAutoAttachChange?.(true);
        } catch {}
      }
      try {
        const tree = await withTimeout(dbg.sendCommand('Page.getFrameTree', {}), ATTACH_STEP_TIMEOUT_MS, 'Page.getFrameTree');
        mainFrameId = tree?.frameTree?.frame?.id ?? null;
      } catch {}
    })();
    attachPromise.catch(() => {
      attachPromise = null;
    });
    return attachPromise;
  };

  const send = async (method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) => {
    await attach();
    return withTimeout(dbg.sendCommand(method, params), timeoutMs, method);
  };

  const sendToSession = async (sessionId, method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) => {
    if (!sessionId) return send(method, params, timeoutMs);
    await attach();
    return withTimeout(dbg.sendCommand(method, params, sessionId), timeoutMs, method);
  };

  const detach = () => {
    try {
      dbg.removeListener('message', handleMessage);
      dbg.removeListener('detach', handleDetach);
      if (dbg.isAttached()) dbg.detach();
    } catch {}
    attachPromise = null;
    onAutoAttachChange?.(false);
    onDetach?.('detached');
  };

  return { attach, send, sendToSession, detach, get mainFrameId() { return mainFrameId; } };
};
