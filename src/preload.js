// See the Electron documentation for details on how to use preload scripts:
// https://www.electronjs.org/docs/latest/tutorial/process-model#preload-scripts

const { contextBridge, ipcRenderer, webFrame, webUtils } = require('electron');

contextBridge.exposeInMainWorld('orion', {
  // Settings → Cosmetics → Text size: zooms the whole window.
  setZoomFactor: (factor) => {
    if (typeof factor === 'number' && Number.isFinite(factor) && factor >= 0.5 && factor <= 2) {
      webFrame.setZoomFactor(factor);
    }
  },
  // Settings → Themes themes (src/main/ui-themes-store.js).
  themes: {
    list: () => ipcRenderer.invoke('themes:list'),
    setActive: (id) => ipcRenderer.invoke('themes:setActive', id),
    setSaved: (id, saved) => ipcRenderer.invoke('themes:setSaved', id, saved),
    rename: (id, name) => ipcRenderer.invoke('themes:rename', id, name),
    duplicate: (id) => ipcRenderer.invoke('themes:duplicate', id),
    remove: (id) => ipcRenderer.invoke('themes:delete', id),
    undo: (id) => ipcRenderer.invoke('themes:undo', id),
    canUndo: (id) => ipcRenderer.invoke('themes:canUndo', id),
    setValues: (id, values) => ipcRenderer.invoke('themes:setValues', id, values),
    resetValues: (id) => ipcRenderer.invoke('themes:resetValues', id),
    setAnimate: (animate) => ipcRenderer.invoke('themes:setAnimate', animate),
    adoptLegacyAnimate: (animate) => ipcRenderer.invoke('themes:adoptLegacyAnimate', animate),
    frost: (id, asset, width, saturate) => ipcRenderer.invoke('themes:frost', id, asset, width, saturate),
    reportSceneError: (id, message) => ipcRenderer.send('themes:sceneError', id, message),
    videoForPoster: (id, asset) => ipcRenderer.invoke('themes:videoForPoster', id, asset),
    savePoster: (id, asset, data) => ipcRenderer.invoke('themes:savePoster', id, asset, data),
    // Community themes (durango.sh/code/themes).
    share: (id, options) => ipcRenderer.invoke('themes:share', id, options),
    setShareListed: (id, listed) => ipcRenderer.invoke('themes:setShareListed', id, listed),
    unshare: (id) => ipcRenderer.invoke('themes:unshare', id),
    previewCommunity: (slugOrUrl) => ipcRenderer.invoke('themes:previewCommunity', slugOrUrl),
    installCommunity: (slugOrUrl, options) => ipcRenderer.invoke('themes:installCommunity', slugOrUrl, options),
    takeInstallRequest: () => ipcRenderer.invoke('themes:takeInstallRequest'),
    openGallery: (slug) => ipcRenderer.invoke('themes:openGallery', slug),
    // T3 Code themes (theme-t3.js).
    importT3File: () => ipcRenderer.invoke('themes:importT3File'),
    exportT3: (id) => ipcRenderer.invoke('themes:exportT3', id),
    onInstallRequest: (callback) => {
      const listener = (_event, slug) => callback(slug);
      ipcRenderer.on('themes:installRequest', listener);
      return () => ipcRenderer.removeListener('themes:installRequest', listener);
    },
    onChanged: (callback) => {
      const listener = (_event, snapshot) => callback(snapshot);
      ipcRenderer.on('themes:changed', listener);
      return () => ipcRenderer.removeListener('themes:changed', listener);
    },
    // An agent pressed "Preview celebration" (manage_app_themes celebrate).
    onCelebrate: (callback) => {
      const listener = () => callback();
      ipcRenderer.on('themes:celebrate', listener);
      return () => ipcRenderer.removeListener('themes:celebrate', listener);
    },
  },
  // App persistence
  loadStore: () => ipcRenderer.invoke('storage:load'),
  saveStore: (value) => ipcRenderer.invoke('storage:save', value),
  // Blocking quit-time flush, like saveThreadsSync below.
  saveStoreSync: (value) => ipcRenderer.sendSync('storage:saveSync', value),
  loadThreadShells: (input) => ipcRenderer.invoke('storage:loadThreadShells', input),
  // Blocking quit-time read of one stored thread, like saveThreadsSync below.
  loadThreadSync: (id) => ipcRenderer.sendSync('storage:loadThreadSync', id),
  searchThreads: (input) => ipcRenderer.invoke('storage:searchThreads', input),
  threadSearchExcerpts: (input) => ipcRenderer.invoke('storage:threadSearchExcerpts', input),
  warmThreadSearch: () => ipcRenderer.invoke('storage:warmThreadSearch'),
  loadThreadsBatch: (input) => ipcRenderer.invoke('storage:loadThreadsBatch', input),
  saveThreads: (value) => ipcRenderer.invoke('storage:saveThreads', value),
  // Synchronous on purpose: the quit-time flush must block unload until the
  // write is on disk (an async invoke would race app teardown).
  saveThreadsSync: (value) => ipcRenderer.sendSync('storage:saveThreadsSync', value),
  clearStore: () => ipcRenderer.invoke('storage:clear'),

  // Claude Code / Codex conversation import
  scanImportableSessions: (input) => ipcRenderer.invoke('sessionImport:scan', input),
  readImportableSessions: (input) => ipcRenderer.invoke('sessionImport:read', input),

  // Dialog
  openDirectory: () => ipcRenderer.invoke('dialog:openDirectory'),
  browseDirectories: (requestedPath) => ipcRenderer.invoke('fs:browseDirectories', requestedPath),
  resolveProjectDirectory: (inputPath, options) =>
    ipcRenderer.invoke('fs:resolveProjectDirectory', inputPath, options),
  getNoProjectDir: () => ipcRenderer.invoke('app:getNoProjectDir'),

  // File system
  readDirectory: (dirPath) => ipcRenderer.invoke('fs:readDirectory', dirPath),
  listFiles: (rootPath, options) => ipcRenderer.invoke('fs:listFiles', rootPath, options),
  readFile: (filePath) => ipcRenderer.invoke('fs:readFile', filePath),
  readFileResult: (filePath) => ipcRenderer.invoke('fs:readFileResult', filePath),
  setWatchedFiles: (filePaths) => ipcRenderer.invoke('fs:setWatchedFiles', filePaths),
  openLinkedFile: (input) => ipcRenderer.invoke('fs:openLinkedFile', input),
  writeFile: (filePath, content) => ipcRenderer.invoke('fs:writeFile', filePath, content),
  createFile: (filePath, content = '') => ipcRenderer.invoke('fs:createFile', filePath, content),
  createDirectory: (dirPath) => ipcRenderer.invoke('fs:createDirectory', dirPath),
  deletePath: (targetPath) => ipcRenderer.invoke('fs:deletePath', targetPath),
  renamePath: (oldPath, newPath) => ipcRenderer.invoke('fs:renamePath', oldPath, newPath),
  showFileTreeMenu: (input) => ipcRenderer.invoke('fileTree:showContextMenu', input),
  confirmDeletePath: (input) => ipcRenderer.invoke('fileTree:confirmDelete', input),
  saveAttachment: (input) => ipcRenderer.invoke('attachment:save', input),
  // Kept for one release so a renderer hot-reload can still talk to an older
  // preload/main pair while Orion is being restarted after an update.
  saveImageAttachment: (input) => ipcRenderer.invoke('attachment:saveImage', input),
  getPathForFile: (file) => webUtils.getPathForFile(file),

  // Git
  getGitState: (projectPath) => ipcRenderer.invoke('git:getState', projectPath),
  changeSourceControlToOrion: (input) => ipcRenderer.invoke('git:changeSourceControlToOrion', input),
  authorizeGithubMirror: (projectPath) => ipcRenderer.invoke('git:authorizeGithubMirror', projectPath),
  checkoutGitBranch: (input) => ipcRenderer.invoke('git:checkoutBranch', input),
  commitAndPush: (input) => ipcRenderer.invoke('git:commitAndPush', input),

  // Bundled durango-code CLI and Durango workspaces (docs/workspaces.md)
  durangoCliStatus: () => ipcRenderer.invoke('durangoCli:status'),
  durangoCliSignIn: () => ipcRenderer.invoke('durangoCli:signIn'),
  inspectDurangoWorkspaceProject: (input) => ipcRenderer.invoke('durangoWorkspace:inspect', input),
  createDurangoWorkspace: (input) => ipcRenderer.invoke('durangoWorkspace:create', input),
  findDurangoWorkspace: (input) => ipcRenderer.invoke('durangoWorkspace:find', input),
  removeDurangoWorkspace: (input) => ipcRenderer.invoke('durangoWorkspace:remove', input),
  durangoWorkspaceStatus: (input) => ipcRenderer.invoke('durangoWorkspace:status', input),
  durangoWorkspaceStatuses: (input) => ipcRenderer.invoke('durangoWorkspace:statuses', input),
  listDurangoWorkspaces: (input) => ipcRenderer.invoke('durangoWorkspace:list', input),
  listThreadDurangoWorkspaces: (input) => ipcRenderer.invoke('durangoWorkspace:listForThread', input),
  missingDurangoWorkspaces: (input) => ipcRenderer.invoke('durangoWorkspace:missing', input),
  pruneDurangoWorkspaces: (input) => ipcRenderer.invoke('durangoWorkspace:prune', input),
  inspectDurangoWorkspaceDebris: () => ipcRenderer.invoke('durangoWorkspace:debris'),
  cleanDurangoWorkspaceDebris: (input) => ipcRenderer.invoke('durangoWorkspace:cleanDebris', input),
  inspectDurangoWorkspaceCaches: (input) => ipcRenderer.invoke('durangoWorkspace:inspectCaches', input),
  refreshDurangoWorkspaceSeed: (input) => ipcRenderer.invoke('durangoWorkspace:refreshSeed', input),
  cleanDurangoWorkspaceSeed: (input) => ipcRenderer.invoke('durangoWorkspace:cleanSeed', input),
  cleanDurangoBinaryCache: () => ipcRenderer.invoke('durangoWorkspace:cleanBinaryCache'),
  diffDurangoWorkspace: (input) => ipcRenderer.invoke('durangoWorkspace:diff', input),
  landDurangoWorkspace: (input) => ipcRenderer.invoke('durangoWorkspace:land', input),
  syncDurangoWorkspace: (input) => ipcRenderer.invoke('durangoWorkspace:sync', input),
  openDurangoWorkspaceFolder: (input) => ipcRenderer.invoke('durangoWorkspace:openFolder', input),
  serveDurangoWorkspace: (input) => ipcRenderer.invoke('durangoWorkspace:serve', input),
  stopDurangoWorkspaceServer: (input) => ipcRenderer.invoke('durangoWorkspace:stopServer', input),
  onDurangoWorkspaceServerExited: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('durangoWorkspace:serverExited', listener);
    return () => ipcRenderer.removeListener('durangoWorkspace:serverExited', listener);
  },
  onDurangoWorkspaceChanged: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('durangoWorkspace:changed', listener);
    return () => ipcRenderer.removeListener('durangoWorkspace:changed', listener);
  },

  // Agent skills and MCP servers (Settings > Skills & MCPs)
  listSkills: (input) => ipcRenderer.invoke('skills:list', input),
  importSkills: (input) => ipcRenderer.invoke('skills:import', input),
  setSkillEnabled: (input) => ipcRenderer.invoke('skills:setEnabled', input),
  deleteSkill: (input) => ipcRenderer.invoke('skills:delete', input),
  revealSkill: (input) => ipcRenderer.invoke('skills:reveal', input),
  openSkillsFolder: (input) => ipcRenderer.invoke('skills:openFolder', input),
  listMcps: () => ipcRenderer.invoke('mcps:list'),
  setMcpEnabled: (input) => ipcRenderer.invoke('mcps:setEnabled', input),
  listOrionMcps: () => ipcRenderer.invoke('orionMcps:list'),
  listAccountConnectors: () => ipcRenderer.invoke('accountConnectors:list'),
  addOrionMcp: (input) => ipcRenderer.invoke('orionMcps:add', input),
  updateOrionMcp: (input) => ipcRenderer.invoke('orionMcps:update', input),
  removeOrionMcp: (input) => ipcRenderer.invoke('orionMcps:remove', input),
  reconnectOrionMcp: (input) => ipcRenderer.invoke('orionMcps:reconnect', input),
  cancelOrionMcpSignIn: (input) => ipcRenderer.invoke('orionMcps:cancelSignIn', input),
  listProviderMcps: (input) => ipcRenderer.invoke('providerMcps:list', input),
  shareProviderMcp: (input) => ipcRenderer.invoke('providerMcps:share', input),
  // MCP Apps (SEP-1865 / io.modelcontextprotocol/ui)
  readMcpAppResource: (input) => ipcRenderer.invoke('mcpApps:readResource', input),
  createMcpAppFrame: (input) => ipcRenderer.invoke('mcpApps:createFrame', input),
  revokeMcpAppFrame: (input) => ipcRenderer.invoke('mcpApps:revokeFrame', input),
  callMcpAppTool: (input) => ipcRenderer.invoke('mcpApps:callTool', input),
  revokeMcpAppToolApproval: (input) => ipcRenderer.invoke('mcpApps:revokeToolApproval', input),
  // Dev servers (Settings > Dev Servers)
  listDevServers: (input) => ipcRenderer.invoke('devServers:list', input),
  usageReport: (input) => ipcRenderer.invoke('usage:report', input),
  usageLiveLimits: (input) => ipcRenderer.invoke('usage:liveLimits', input),
  listAntigravityConversations: (input) => ipcRenderer.invoke('antigravity:listConversations', input),
  cleanAntigravityConversations: (input) => ipcRenderer.invoke('antigravity:cleanConversations', input),
  compactAntigravityConversations: (input) => ipcRenderer.invoke('antigravity:compactConversations', input),
  deleteAntigravityThreadSession: (input) => ipcRenderer.invoke('antigravity:deleteThreadSession', input),
  onUsageProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('usage:progress', listener);
    return () => ipcRenderer.removeListener('usage:progress', listener);
  },
  openDevServer: (input) => ipcRenderer.invoke('devServers:open', input),
  killDevServers: (input) => ipcRenderer.invoke('devServers:kill', input),

  // Agent runtime
  listAgentModels: (input) => ipcRenderer.invoke('agent:listModels', input),
  onAgentModelsChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('agent:modelsChanged', listener);
    return () => ipcRenderer.removeListener('agent:modelsChanged', listener);
  },
  supportsThreadReader: (providerId) => ipcRenderer.invoke('agent:supportsThreadReader', providerId),
  readThreadsForMention: (input) => ipcRenderer.invoke('agent:readThreadsForMention', input),
  runAgentTurn: (input) => ipcRenderer.invoke('agent:runTurn', input),
  // Claude slash commands (built-ins + .claude/commands + skills + plugins)
  listSlashCommands: (input) => ipcRenderer.invoke('agent:listSlashCommands', input),
  clearClaudeSession: (threadId) => ipcRenderer.invoke('agent:clearClaudeSession', threadId),
  onSlashCommands: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('agent:slashCommands', listener);
    return () => ipcRenderer.removeListener('agent:slashCommands', listener);
  },
  steerAgentTurn: (runId, text, attachments) => ipcRenderer.invoke('agent:steerTurn', runId, text, attachments),
  getClaudeQuestions: (threadId) => ipcRenderer.invoke('agent:getClaudeQuestions', threadId),
  answerClaudeQuestions: (runId, requestId, answers) => ipcRenderer.invoke('agent:answerClaudeQuestions', runId, requestId, answers),
  getCodexQuestions: (threadId) => ipcRenderer.invoke('agent:getCodexQuestions', threadId),
  answerCodexQuestions: (runId, requestId, answers, text) => ipcRenderer.invoke('agent:answerCodexQuestions', runId, requestId, answers, text),
  discardClaudeBackgroundShellTasks: (runId) =>
    ipcRenderer.invoke('agent:discardClaudeBackgroundShellTasks', runId),
  stopAgentTurn: (runId, options) => ipcRenderer.invoke('agent:stopTurn', runId, options),
  isRunFinalizing: (runId) => ipcRenderer.invoke('agent:isRunFinalizing', runId),
  // Codex goal ops (pause/clear/status) for threads with no live goal run.
  codexGoalCommand: (input) => ipcRenderer.invoke('agent:codexGoal', input),
  disposeAgentThread: (threadId) => ipcRenderer.invoke('agent:disposeThread', threadId),
  generateThreadTitle: (input) => ipcRenderer.invoke('agent:generateTitle', input),
  explainApproval: (input) => ipcRenderer.invoke('agent:explainApproval', input),
  getProviderStatus: () => ipcRenderer.invoke('providers:getStatus'),

  // Claude Code CLI embedded terminal (one PTY per thread, lives in main)
  terminalEnsure: (input) => ipcRenderer.invoke('terminal:ensure', input),
  terminalInput: (input) => ipcRenderer.invoke('terminal:input', input),
  terminalResize: (input) => ipcRenderer.invoke('terminal:resize', input),
  terminalSendPrompt: (input) => ipcRenderer.invoke('terminal:sendPrompt', input),
  terminalKill: (threadId) => ipcRenderer.invoke('terminal:kill', threadId),
  onTerminalData: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('terminal:data', listener);
    return () => ipcRenderer.removeListener('terminal:data', listener);
  },
  onTerminalExit: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('terminal:exit', listener);
    return () => ipcRenderer.removeListener('terminal:exit', listener);
  },
  onTerminalActivity: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('terminal:activity', listener);
    return () => ipcRenderer.removeListener('terminal:activity', listener);
  },
  onTerminalSession: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('terminal:session', listener);
    return () => ipcRenderer.removeListener('terminal:session', listener);
  },
  checkProviderUpdates: (input) => ipcRenderer.invoke('providers:checkUpdates', input),
  updateProviders: (input) => ipcRenderer.invoke('providers:updateAll', input),
  getActiveProviderUpdate: () => ipcRenderer.invoke('providers:getActiveUpdate'),
  cancelProviderUpdate: (operationId) => ipcRenderer.invoke('providers:cancelUpdate', operationId),
  onProviderUpdateProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('providers:updateProgress', listener);
    return () => ipcRenderer.removeListener('providers:updateProgress', listener);
  },
  authenticateProvider: (providerId, options) =>
    ipcRenderer.invoke('providers:authenticate', options ? { providerId, ...options } : providerId),
  submitProviderAuthCode: (input) => ipcRenderer.invoke('providers:submitAuthCode', input),
  cancelProviderAuth: (input) => ipcRenderer.invoke('providers:cancelAuth', input),
  logoutProvider: (providerId) => ipcRenderer.invoke('providers:logout', providerId),
  getAntigravityInfo: (input) => ipcRenderer.invoke('providers:getAntigravityInfo', input),
  getAntigravityOrchestratorConfig: () => ipcRenderer.invoke('antigravity:getOrchestratorConfig'),
  setAntigravityOrchestratorConfig: (input) => ipcRenderer.invoke('antigravity:setOrchestratorConfig', input),
  onProviderAuthProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('providers:authProgress', listener);
    return () => ipcRenderer.removeListener('providers:authProgress', listener);
  },
  getFxConnections: () => ipcRenderer.invoke('fx:getConnections'),
  installFx: () => ipcRenderer.invoke('fx:install'),
  connectFx: (target) => ipcRenderer.invoke('fx:connect', target),
  disconnectFx: (target) => ipcRenderer.invoke('fx:disconnect', target),
  setFxGatewayApiKey: (key) => ipcRenderer.invoke('fx:setGatewayApiKey', key),
  onProviderAuthenticated: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('providers:authenticated', listener);
    return () => ipcRenderer.removeListener('providers:authenticated', listener);
  },

  // Orion account
  getAccountSession: () => ipcRenderer.invoke('account:getSession'),
  startAccountAuth: () => ipcRenderer.invoke('account:startAuth'),
  signOutAccount: () => ipcRenderer.invoke('account:signOut'),

  // Orion Cloud repositories
  getCloudState: (projectPath) => ipcRenderer.invoke('cloud:getState', projectPath),
  publishToCloud: (input) => ipcRenderer.invoke('cloud:publish', input),
  pushToCloud: (projectPath) => ipcRenderer.invoke('cloud:push', projectPath),
  pullFromCloud: (projectPath) => ipcRenderer.invoke('cloud:pull', projectPath),
  openCloudRepoInBrowser: (projectPath) => ipcRenderer.invoke('cloud:openInBrowser', projectPath),
  deployToCloud: (projectPath) => ipcRenderer.invoke('cloud:deploy', projectPath),
  getCloudAppState: (projectPath) => ipcRenderer.invoke('cloud:getAppState', projectPath),
  openCloudAppInBrowser: (projectPath) => ipcRenderer.invoke('cloud:openAppInBrowser', projectPath),
  precheckCloudDeploy: (projectPath) => ipcRenderer.invoke('cloud:deployPrecheck', projectPath),
  openExternalUrl: (url) => ipcRenderer.invoke('app:openExternalUrl', url),

  // Linked tasks: Durango Tasks (legacy: the Durango Code web board)
  openBoardTasksWeb: () => ipcRenderer.invoke('tasks:openWeb'),
  listBoardTasks: () => ipcRenderer.invoke('tasks:list'),
  getBoardTask: (taskId) => ipcRenderer.invoke('tasks:get', taskId),
  linkBoardTask: (input) => ipcRenderer.invoke('tasks:link', input),
  unlinkBoardTask: (input) => ipcRenderer.invoke('tasks:unlink', input),
  updateBoardTaskThreadStatus: (input) => ipcRenderer.invoke('tasks:threadStatus', input),

  // Orchestration (Orion pseudo-model subagent spawns)
  reportSubagentResult: (payload) => ipcRenderer.invoke('orchestration:subagentResult', payload),
  reportSubagentStarted: (payload) => ipcRenderer.invoke('orchestration:subagentStarted', payload),
  peekSubagentReports: (threadId) => ipcRenderer.invoke('orchestration:peekSubagentReports', threadId),
  ackSubagentReports: (payload) => ipcRenderer.invoke('orchestration:ackSubagentReports', payload),
  listSubagentReportThreads: () => ipcRenderer.invoke('orchestration:listSubagentReportThreads'),
  discardSubagentReports: (threadIds) => ipcRenderer.invoke('orchestration:discardSubagentReports', threadIds),
  onSubagentReportsReady: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('orchestration:subagentReportsReady', listener);
    return () => ipcRenderer.removeListener('orchestration:subagentReportsReady', listener);
  },
  onSubagentSpawnRequest: (callback) => {
    const listener = (_event, request) => callback(request);
    ipcRenderer.on('orchestration:spawnRequest', listener);
    return () => ipcRenderer.removeListener('orchestration:spawnRequest', listener);
  },
  // Built-in browser (main/browser/manager.js). Tabs live in main; the panel
  // only positions the visible one and forwards the person's actions.
  browser: {
    list: () => ipcRenderer.invoke('browser:list'),
    create: (input) => ipcRenderer.invoke('browser:create', input),
    navigate: (input) => ipcRenderer.invoke('browser:navigate', input),
    back: (tabId) => ipcRenderer.invoke('browser:back', { tabId }),
    forward: (tabId) => ipcRenderer.invoke('browser:forward', { tabId }),
    reload: (tabId) => ipcRenderer.invoke('browser:reload', { tabId }),
    stop: (tabId) => ipcRenderer.invoke('browser:stop', { tabId }),
    close: (tabId) => ipcRenderer.invoke('browser:close', { tabId }),
    select: (tabId) => ipcRenderer.invoke('browser:select', { tabId }),
    // CSS pixels of the placeholder -> window pixels: the views ignore the
    // renderer's zoom (Settings → Text size).
    setBounds: (rect) => {
      if (!rect) return ipcRenderer.invoke('browser:setBounds', null);
      const zoom = webFrame.getZoomFactor() || 1;
      return ipcRenderer.invoke('browser:setBounds', {
        x: rect.x * zoom,
        y: rect.y * zoom,
        width: rect.width * zoom,
        height: rect.height * zoom,
      });
    },
    setVisible: (visible) => ipcRenderer.invoke('browser:setVisible', visible === true),
    thumbnail: (input) => ipcRenderer.invoke('browser:thumbnail', input),
    takeControl: (tabId) => ipcRenderer.invoke('browser:takeControl', { tabId }),
    releaseControl: (tabId) => ipcRenderer.invoke('browser:releaseControl', { tabId }),
    adopt: (input) => ipcRenderer.invoke('browser:adopt', input),
    answerDialog: (input) => ipcRenderer.invoke('browser:answerDialog', input),
    answerDownload: (input) => ipcRenderer.invoke('browser:answerDownload', input),
    setOptions: (input) => ipcRenderer.invoke('browser:setOptions', input),
    closeThreadTabs: (threadId, options) => ipcRenderer.invoke('browser:closeThreadTabs', { threadId, finished: options?.finished === true }),
    setThreadParents: (parents) => ipcRenderer.invoke('browser:setThreadParents', parents),
    clearData: () => ipcRenderer.invoke('browser:clearData'),
  },
  onBrowserState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('browser:state', listener);
    return () => ipcRenderer.removeListener('browser:state', listener);
  },
  // request_user_action / resolve_user_action from any agent run.
  onUserAction: (callback) => {
    const listener = (_event, request) => callback(request);
    ipcRenderer.on('agent:userAction', listener);
    return () => ipcRenderer.removeListener('agent:userAction', listener);
  },
  // Tells an agent a user action is done without interrupting it.
  notifyAgentTurn: (input) => ipcRenderer.invoke('agent:notifyTurn', input),
  watchUserAction: (input) => ipcRenderer.invoke('agent:watchUserAction', input),
  unwatchUserAction: (input) => ipcRenderer.invoke('agent:unwatchUserAction', input),
  // request_secret: the user's answer from the private card, and which
  // requests are still waiting (cards left from before a restart are stale).
  answerSecretRequest: (input) => ipcRenderer.invoke('agent:answerSecretRequest', input),
  listSecretRequests: () => ipcRenderer.invoke('agent:listSecretRequests'),
  reportSubagentStopResult: (payload) =>
    ipcRenderer.invoke('orchestration:subagentStopResult', payload),
  onSubagentStopRequest: (callback) => {
    const listener = (_event, request) => callback(request);
    ipcRenderer.on('orchestration:stopRequest', listener);
    return () => ipcRenderer.removeListener('orchestration:stopRequest', listener);
  },

  // Simulator tools (Settings → Devices, the per-thread device card).
  getDeviceSettings: () => ipcRenderer.invoke('devices:getSettings'),
  setDeviceSettings: (patch) => ipcRenderer.invoke('devices:setSettings', patch),
  getDeviceStatus: () => ipcRenderer.invoke('devices:status'),
  installAgentDevice: () => ipcRenderer.invoke('devices:installAgentDevice'),
  listDevices: (input) => ipcRenderer.invoke('devices:list', input),
  getOpenDevices: (threadId) => ipcRenderer.invoke('devices:openState', threadId),
  screenshotDevice: (input) => ipcRenderer.invoke('devices:screenshot', input),
  showDevice: (input) => ipcRenderer.invoke('devices:show', input),
  closeDevice: (input) => ipcRenderer.invoke('devices:close', input),
  closeThreadDevices: (threadId) => ipcRenderer.invoke('devices:closeThread', threadId),
  onDeviceEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('agent:device', listener);
    return () => ipcRenderer.removeListener('agent:device', listener);
  },

  // Computer use permissions (macOS TCC)
  getComputerUsePermissions: () => ipcRenderer.invoke('computerUse:getPermissions'),
  requestComputerUsePermission: (kind) => ipcRenderer.invoke('computerUse:requestPermission', kind),
  openChromeDebugSetup: () => ipcRenderer.invoke('computerUse:openChromeDebugSetup'),
  relaunchApp: () => ipcRenderer.invoke('app:relaunch'),
  focusWindow: () => ipcRenderer.invoke('app:focusWindow'),
  isWindowFocused: () => ipcRenderer.invoke('app:isWindowFocused'),
  onWindowFocusChange: (callback) => {
    const listener = (_event, focused) => callback(focused === true);
    ipcRenderer.on('app:windowFocus', listener);
    return () => ipcRenderer.removeListener('app:windowFocus', listener);
  },

  // App updates
  getAppUpdateState: () => ipcRenderer.invoke('appUpdate:getState'),
  checkForAppUpdate: (input) => ipcRenderer.invoke('appUpdate:check', input),
  downloadAppUpdate: () => ipcRenderer.invoke('appUpdate:download'),
  restartToUpdate: () => ipcRenderer.invoke('appUpdate:restart'),
  getWhatsNew: () => ipcRenderer.invoke('whatsNew:get'),
  dismissWhatsNew: () => ipcRenderer.invoke('whatsNew:dismiss'),

  // Project assets
  findProjectIcon: (projectPath) => ipcRenderer.invoke('project:findIcon', projectPath),

  // Open project in external apps
  listOpenWithApps: () => ipcRenderer.invoke('openWith:listApps'),
  openProjectWith: (input) => ipcRenderer.invoke('openWith:open', input),

  // Path utils
  basename: (p) => ipcRenderer.invoke('path:basename', p),
  dirname: (p) => ipcRenderer.invoke('path:dirname', p),
  join: (...parts) => ipcRenderer.invoke('path:join', ...parts),

  onAgentTurnEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('agent:turnEvent', listener);
    return () => ipcRenderer.removeListener('agent:turnEvent', listener);
  },

  onFileChange: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('fs:fileChanged', listener);
    return () => ipcRenderer.removeListener('fs:fileChanged', listener);
  },

  onAppUpdateState: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('appUpdate:state', listener);
    return () => ipcRenderer.removeListener('appUpdate:state', listener);
  },

  onAccountChanged: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('account:changed', listener);
    return () => ipcRenderer.removeListener('account:changed', listener);
  },

  // Remote control (Settings > Remote Control, sidebar Machines section)
  remoteControlGetState: () => ipcRenderer.invoke('remote:getState'),
  remoteControlConfigure: (settings) => ipcRenderer.invoke('remote:configure', settings),
  remoteStartPairing: () => ipcRenderer.invoke('remote:startPairing'),
  remoteCancelPairing: () => ipcRenderer.invoke('remote:cancelPairing'),
  remoteRevokeDevice: (input) => ipcRenderer.invoke('remote:revokeDevice', input),
  remoteRelayDeregister: () => ipcRenderer.invoke('remote:relayDeregister'),
  remotePair: (input) => ipcRenderer.invoke('remote:pair', input),
  remoteRemoveMachine: (input) => ipcRenderer.invoke('remote:removeMachine', input),
  remoteConnectMachine: (input) => ipcRenderer.invoke('remote:connectMachine', input),
  remoteDisconnectMachine: (input) => ipcRenderer.invoke('remote:disconnectMachine', input),
  remoteFetchSnapshot: (input) => ipcRenderer.invoke('remote:fetchSnapshot', input),
  remoteFetchThread: (input) => ipcRenderer.invoke('remote:fetchThread', input),
  remoteRunTurn: (input) => ipcRenderer.invoke('remote:runTurn', input),
  remoteCheckoutSource: (input) => ipcRenderer.invoke('remote:checkoutSource', input),
  remoteStopTurn: (input) => ipcRenderer.invoke('remote:stopTurn', input),
  remoteRetryTurn: (input) => ipcRenderer.invoke('remote:retryTurn', input),
  remoteSteerTurn: (input) => ipcRenderer.invoke('remote:steerTurn', input),
  remoteResolveProject: (input) => ipcRenderer.invoke('remote:resolveProject', input),
  remoteListThreads: (input) => ipcRenderer.invoke('remote:listThreads', input),
  remoteFetchAttachment: (input) => ipcRenderer.invoke('remote:fetchAttachment', input),
  remoteFetchLinkedFile: (input) => ipcRenderer.invoke('remote:fetchLinkedFile', input),
  remotePrepareUpload: (input) => ipcRenderer.invoke('remote:prepareUpload', input),
  remoteCancelUpload: (input) => ipcRenderer.invoke('remote:cancelUpload', input),
  remoteListUploads: () => ipcRenderer.invoke('remote:listUploads'),
  onRemoteUploadProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('remote:uploadProgress', listener);
    return () => ipcRenderer.removeListener('remote:uploadProgress', listener);
  },
  remoteThreadGit: (input) => ipcRenderer.invoke('remote:threadGit', input),
  remoteListQuestions: (input) => ipcRenderer.invoke('remote:listQuestions', input),
  remoteAnswerQuestion: (input) => ipcRenderer.invoke('remote:answerQuestion', input),
  remoteUserAction: (input) => ipcRenderer.invoke('remote:userAction', input),
  remoteThreadState: (input) => ipcRenderer.invoke('remote:threadState', input),
  remoteFollowThreads: (input) => ipcRenderer.invoke('remote:followThreads', input),
  remoteRendererReady: () => ipcRenderer.invoke('remote:rendererReady'),
  remoteClaimCommand: (input) => ipcRenderer.invoke('remote:claimCommand', input),
  reportRemoteCommandResult: (payload) => ipcRenderer.invoke('remote:commandResult', payload),
  onRemoteState: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('remote:state', listener);
    return () => ipcRenderer.removeListener('remote:state', listener);
  },
  onRemoteFlushThreads: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('remote:flushThreads', listener);
    return () => ipcRenderer.removeListener('remote:flushThreads', listener);
  },
  onRemoteEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('remote:event', listener);
    return () => ipcRenderer.removeListener('remote:event', listener);
  },
  onRemoteCommandRequest: (callback) => {
    const listener = (_event, request) => callback(request);
    ipcRenderer.on('remote:commandRequest', listener);
    return () => ipcRenderer.removeListener('remote:commandRequest', listener);
  },

  // Durango Chat (@chat mentions, optional profile memory in instructions)
  durangoSearchChats: (input) => ipcRenderer.invoke('durango:searchChats', input),
  // Bots (Sidebar v3)
  getBotsMode: () => ipcRenderer.invoke('bots:mode'),
  listBots: () => ipcRenderer.invoke('bots:list'),
  setBotModel: (input) => ipcRenderer.invoke('bots:setModel', input),
  renameBot: (input) => ipcRenderer.invoke('bots:rename', input),
  updateBot: (input) => ipcRenderer.invoke('bots:update', input),
  setBotProjectPrimary: (input) => ipcRenderer.invoke('bots:setProjectPrimary', input),
  reorderBots: (input) => ipcRenderer.invoke('bots:reorder', input),
  deleteBot: (input) => ipcRenderer.invoke('bots:delete', input),
  clearBot: (input) => ipcRenderer.invoke('bots:clear', input),
  getBotThread: (input) => ipcRenderer.invoke('bots:thread', input),
  sendBotMessage: (input) => ipcRenderer.invoke('bots:send', input),
  dismissBotAsk: (input) => ipcRenderer.invoke('bots:dismissAsk', input),
  getBotAttachmentStatuses: (input) => ipcRenderer.invoke('bots:attachmentStatuses', input),
  retryBotAttachmentUpload: (input) => ipcRenderer.invoke('bots:retryAttachment', input),
  onBotAttachmentStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('bots:attachmentStatus', listener);
    return () => ipcRenderer.removeListener('bots:attachmentStatus', listener);
  },
  pickBotAttachments: () => ipcRenderer.invoke('bots:pickAttachments'),
  saveBotAttachment: (input) => ipcRenderer.invoke('bots:saveAttachment', input),
  createBot: (input) => ipcRenderer.invoke('bots:create', input),
  ensureProjectBot: (input) => ipcRenderer.invoke('bots:ensureProjectBot', input),
  createProjectBot: (input) => ipcRenderer.invoke('bots:createProjectBot', input),
  getBotProject: (input) => ipcRenderer.invoke('bots:project', input),
  botProjectAction: (input) => ipcRenderer.invoke('bots:projectAction', input),
  botFileLinks: (input) => ipcRenderer.invoke('bots:fileLinks', input),
  botRefs: (input) => ipcRenderer.invoke('bots:refs', input),
  takeThreadOpenRequest: () => ipcRenderer.invoke('threads:takeOpenRequest'),
  onThreadOpenRequest: (callback) => {
    const listener = (_event, threadId) => callback(threadId);
    ipcRenderer.on('threads:openRequest', listener);
    return () => ipcRenderer.removeListener('threads:openRequest', listener);
  },
  shipBotChange: (input) => ipcRenderer.invoke('bots:shipChange', input),
  openBotChange: (input) => ipcRenderer.invoke('bots:openChange', input),
  durangoProfileMemory: () => ipcRenderer.invoke('durango:profileMemory'),
  durangoOpenChat: (input) => ipcRenderer.invoke('durango:openChat', input),
  // Durango Tasks backend + Durango Chat dispatch (agents started from chat)
  durangoConfigure: (input) => ipcRenderer.invoke('durango:configure', input),
  durangoDispatchState: () => ipcRenderer.invoke('durango:dispatchState'),
  durangoDispatchSettled: (input) => ipcRenderer.invoke('durango:dispatchSettled', input),
  durangoDispatchNotice: (input) => ipcRenderer.invoke('durango:dispatchNotice', input),
  botThreadTurnSettled: (input) => ipcRenderer.invoke('bots:threadTurnSettled', input),
  botThreadTurnNotice: (input) => ipcRenderer.invoke('bots:threadTurnNotice', input),
  syncBotThreadRequests: (input) => ipcRenderer.invoke('bots:syncThreadRequests', input),
  answerBotThreadRequest: (input) => ipcRenderer.invoke('bots:answerThreadRequest', input),
  resolveLocalBotNotice: (input) => ipcRenderer.invoke('bots:resolveLocalNotice', input),
  onDurangoDispatchState: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('durango:dispatchState', listener);
    return () => ipcRenderer.removeListener('durango:dispatchState', listener);
  },
  // Deploy watcher (deploys changes landed elsewhere; main: durango-deploy-watcher.js)
  durangoDeployWatcherState: () => ipcRenderer.invoke('durango:deployWatcherState'),
  durangoOpenDeployLog: (input) => ipcRenderer.invoke('durango:openDeployLog', input),
  onDurangoDeployWatcherState: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('durango:deployWatcherState', listener);
    return () => ipcRenderer.removeListener('durango:deployWatcherState', listener);
  },
  onDurangoFocusThread: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('durango:focusThread', listener);
    return () => ipcRenderer.removeListener('durango:focusThread', listener);
  },

  // SnapShot (Settings → Computer Use → SnapShot, macOS)
  snapShotConfigure: (settings) => ipcRenderer.invoke('snapshot:configure', settings),
  snapShotGetState: () => ipcRenderer.invoke('snapshot:getState'),
  snapShotTakePending: () => ipcRenderer.invoke('snapshot:takePending'),
  snapShotCaptureNow: () => ipcRenderer.invoke('snapshot:captureNow'),
  onSnapShotAvailable: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('snapshot:available', listener);
    return () => ipcRenderer.removeListener('snapshot:available', listener);
  },
  onSnapShotState: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('snapshot:state', listener);
    return () => ipcRenderer.removeListener('snapshot:state', listener);
  },
  onSnapShotError: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('snapshot:error', listener);
    return () => ipcRenderer.removeListener('snapshot:error', listener);
  },

  workspaceSyncConfigure: (settings) => ipcRenderer.invoke('sync:configure', settings),
  workspaceSyncNow: () => ipcRenderer.invoke('sync:now'),
  workspaceSyncGetState: () => ipcRenderer.invoke('sync:getState'),
  onWorkspaceSyncState: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('sync:state', listener);
    return () => ipcRenderer.removeListener('sync:state', listener);
  },
});
