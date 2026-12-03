// Popup UI for Durango Code Browser Bridge.

const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const reconnectBtn = document.getElementById('reconnect-btn');
const activeSection = document.getElementById('active-section');
const activeTitle = document.getElementById('active-title');
const activeUrl = document.getElementById('active-url');
const shareBtn = document.getElementById('share-btn');
const agentCount = document.getElementById('agent-count');
const agentList = document.getElementById('agent-list');
const agentEmpty = document.getElementById('agent-empty');

let currentState = null;

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      void chrome.runtime.lastError;
      resolve(response || { ok: false });
    });
  });
}

function formatUrl(url) {
  if (!url) return 'about:blank';
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return url;
  }
}

function render(state) {
  currentState = state;
  const connected = Boolean(state?.connected);
  statusDot.className = `dot ${connected ? 'connected' : 'disconnected'}`;
  statusText.textContent = connected ? 'Connected to Durango Code' : 'Durango Code not running';
  reconnectBtn.hidden = connected;

  const active = state?.activeTab || null;
  if (active && active.url && !active.url.startsWith('chrome://') && !active.url.startsWith('chrome-extension://')) {
    activeSection.hidden = false;
    activeTitle.textContent = active.title || formatUrl(active.url);
    activeUrl.textContent = formatUrl(active.url);
    if (active.agentOwned) {
      shareBtn.className = 'btn';
      shareBtn.textContent = active.controller === 'user' ? 'Hand back to agent' : 'Take over this tab';
    } else if (active.sharedByUser) {
      shareBtn.className = 'btn btn-danger';
      shareBtn.textContent = 'Stop sharing with agent';
    } else {
      shareBtn.className = 'btn btn-primary';
      shareBtn.textContent = 'Let agent use this tab';
    }
  } else {
    activeSection.hidden = true;
  }

  const tabs = Array.isArray(state?.agentTabs) ? state.agentTabs : [];
  agentCount.textContent = String(tabs.length);
  agentList.textContent = '';
  agentEmpty.hidden = tabs.length > 0;

  for (const tab of tabs) {
    const row = document.createElement('div');
    row.className = 'tab-row';

    const head = document.createElement('div');
    head.className = 'tab-head';
    head.title = 'Focus tab in Chrome';
    head.addEventListener('click', () => {
      void send({ type: 'popup_focus_tab', tabId: tab.tabId });
    });

    const info = document.createElement('div');
    info.className = 'tab-info';
    const title = document.createElement('div');
    title.className = 'tab-title';
    title.textContent = tab.title || formatUrl(tab.url);
    const url = document.createElement('div');
    url.className = 'tab-url';
    url.textContent = formatUrl(tab.url);
    info.append(title, url);

    const pill = document.createElement('span');
    pill.className = `pill ${tab.controller === 'user' ? 'user' : 'agent'}`;
    pill.textContent = tab.controller === 'user' ? 'You' : tab.sharedByUser ? 'Shared' : 'Agent';

    head.append(info, pill);

    const actions = document.createElement('div');
    actions.className = 'tab-actions';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn btn-subtle';
    toggleBtn.textContent = tab.controller === 'user' ? 'Hand back' : 'Take over';
    toggleBtn.addEventListener('click', async () => {
      await send({
        type: 'popup_set_controller',
        tabId: tab.tabId,
        controller: tab.controller === 'user' ? 'agent' : 'user',
      });
      await refresh();
    });
    actions.append(toggleBtn);

    if (tab.sharedByUser && !tab.agentOwned) {
      const unshareBtn = document.createElement('button');
      unshareBtn.type = 'button';
      unshareBtn.className = 'btn btn-subtle btn-danger';
      unshareBtn.textContent = 'Revoke';
      unshareBtn.addEventListener('click', async () => {
        await send({ type: 'popup_share_tab', tabId: tab.tabId, shared: false });
        await refresh();
      });
      actions.append(unshareBtn);
    } else {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'btn btn-subtle btn-danger';
      closeBtn.textContent = 'Close';
      closeBtn.addEventListener('click', async () => {
        await send({ type: 'popup_close_tab', tabId: tab.tabId });
        await refresh();
      });
      actions.append(closeBtn);
    }

    row.append(head, actions);
    agentList.append(row);
  }
}

async function refresh() {
  const state = await send({ type: 'popup_get_state' });
  if (state?.ok) render(state);
}

reconnectBtn.addEventListener('click', async () => {
  reconnectBtn.disabled = true;
  await send({ type: 'popup_reconnect' });
  setTimeout(async () => {
    reconnectBtn.disabled = false;
    await refresh();
  }, 400);
});

shareBtn.addEventListener('click', async () => {
  const active = currentState?.activeTab;
  if (!active) return;
  if (active.agentOwned) {
    await send({
      type: 'popup_set_controller',
      tabId: active.tabId,
      controller: active.controller === 'user' ? 'agent' : 'user',
    });
  } else {
    await send({
      type: 'popup_share_tab',
      tabId: active.tabId,
      shared: !active.sharedByUser,
    });
  }
  await refresh();
});

void refresh();
