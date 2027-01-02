// See the Electron documentation for details on how to use preload scripts:
// https://www.electronjs.org/docs/latest/tutorial/process-model#preload-scripts

import { contextBridge, ipcRenderer, webFrame, webUtils, type IpcRendererEvent } from 'electron';
import { IPC_CHANNELS, type OrionBridgeApi } from './shared/ipc-contracts';

const subscribe = <T>(channel: string, callback: (payload: T) => void): (() => void) => {
  const listener = (_event: IpcRendererEvent, payload: T) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
};

const subscribeVoid = (channel: string, callback: () => void): (() => void) => {
  const listener = () => callback();
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
};

const orionApi: OrionBridgeApi = {
  onBuildOpenRequest: (callback) => subscribeVoid(IPC_CHANNELS.build.openRequest, callback),
  takeBuildOpenRequest: () => ipcRenderer.invoke(IPC_CHANNELS.build.takeOpenRequest),
  answerBuildOpenRequest: (projectId, accepted) => ipcRenderer.invoke(IPC_CHANNELS.build.answerOpenRequest, projectId, accepted),
  // Settings → Cosmetics → Text size: zooms the whole window.
  setZoomFactor: (factor) => {
    if (typeof factor === 'number' && Number.isFinite(factor) && factor >= 0.5 && factor <= 2) {
      webFrame.setZoomFactor(factor);
    }
  },
  // Settings → Themes (src/main/ui-themes-store.js).
  themes: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.themes.list),
    setActive: (id) => ipcRenderer.invoke(IPC_CHANNELS.themes.setActive, id),
    setSaved: (id, saved) => ipcRenderer.invoke(IPC_CHANNELS.themes.setSaved, id, saved),
    rename: (id, name) => ipcRenderer.invoke(IPC_CHANNELS.themes.rename, id, name),
    duplicate: (id) => ipcRenderer.invoke(IPC_CHANNELS.themes.duplicate, id),
    remove: (id) => ipcRenderer.invoke(IPC_CHANNELS.themes.remove, id),
    undo: (id) => ipcRenderer.invoke(IPC_CHANNELS.themes.undo, id),
    canUndo: (id) => ipcRenderer.invoke(IPC_CHANNELS.themes.canUndo, id),
    setValues: (id, values) => ipcRenderer.invoke(IPC_CHANNELS.themes.setValues, id, values),
    resetValues: (id) => ipcRenderer.invoke(IPC_CHANNELS.themes.resetValues, id),
    setAnimate: (animate) => ipcRenderer.invoke(IPC_CHANNELS.themes.setAnimate, animate),
    adoptLegacyAnimate: (animate) => ipcRenderer.invoke(IPC_CHANNELS.themes.adoptLegacyAnimate, animate),
    frost: (id, asset, width, saturate) => ipcRenderer.invoke(IPC_CHANNELS.themes.frost, id, asset, width, saturate),
    reportSceneError: (id, message) => ipcRenderer.send(IPC_CHANNELS.themes.sceneError, id, message),
    videoForPoster: (id, asset) => ipcRenderer.invoke(IPC_CHANNELS.themes.videoForPoster, id, asset),
    savePoster: (id, asset, data) => ipcRenderer.invoke(IPC_CHANNELS.themes.savePoster, id, asset, data),
    // Community themes (durango.sh/code/themes).
    share: (id, options) => ipcRenderer.invoke(IPC_CHANNELS.themes.share, id, options),
    setShareListed: (id, listed) => ipcRenderer.invoke(IPC_CHANNELS.themes.setShareListed, id, listed),
    unshare: (id) => ipcRenderer.invoke(IPC_CHANNELS.themes.unshare, id),
    previewCommunity: (slugOrUrl) => ipcRenderer.invoke(IPC_CHANNELS.themes.previewCommunity, slugOrUrl),
    installCommunity: (slugOrUrl, options) => ipcRenderer.invoke(IPC_CHANNELS.themes.installCommunity, slugOrUrl, options),
    takeInstallRequest: () => ipcRenderer.invoke(IPC_CHANNELS.themes.takeInstallRequest),
    openGallery: (slug) => ipcRenderer.invoke(IPC_CHANNELS.themes.openGallery, slug),
    // T3 Code themes (theme-t3.js).
    importT3File: () => ipcRenderer.invoke(IPC_CHANNELS.themes.importT3File),
    exportT3: (id) => ipcRenderer.invoke(IPC_CHANNELS.themes.exportT3, id),
    onInstallRequest: (callback) => subscribe(IPC_CHANNELS.themes.installRequest, callback),
    onChanged: (callback) => subscribe(IPC_CHANNELS.themes.changed, callback),
    // An agent pressed "Preview celebration" (manage_app_themes celebrate).
    onCelebrate: (callback) => subscribeVoid(IPC_CHANNELS.themes.celebrate, callback),
  },
  // App persistence
  hydrateStore: () => ipcRenderer.invoke(IPC_CHANNELS.storage.hydrate),
  notifyHydrated: () => ipcRenderer.send(IPC_CHANNELS.storage.hydrated),
  loadStore: () => ipcRenderer.invoke(IPC_CHANNELS.storage.load),
  saveStore: (value) => ipcRenderer.invoke(IPC_CHANNELS.storage.save, value),
  // Blocking quit-time flush, like saveThreadsSync below.
  saveStoreSync: (value) => ipcRenderer.sendSync(IPC_CHANNELS.storage.saveSync, value),
  loadThreadShells: (input) => ipcRenderer.invoke(IPC_CHANNELS.storage.loadThreadShells, input),
  // Blocking quit-time read of one stored thread, like saveThreadsSync below.
  loadThreadSync: (id) => ipcRenderer.sendSync(IPC_CHANNELS.storage.loadThreadSync, id),
  searchThreads: (input) => ipcRenderer.invoke(IPC_CHANNELS.storage.searchThreads, input),
  threadSearchExcerpts: (input) => ipcRenderer.invoke(IPC_CHANNELS.storage.threadSearchExcerpts, input),
  warmThreadSearch: () => ipcRenderer.invoke(IPC_CHANNELS.storage.warmThreadSearch),
  loadThreadsBatch: (input) => ipcRenderer.invoke(IPC_CHANNELS.storage.loadThreadsBatch, input),
  readThreadBlob: (hash) => ipcRenderer.invoke(IPC_CHANNELS.storage.readThreadBlob, hash),
  saveThreads: (value) => ipcRenderer.invoke(IPC_CHANNELS.storage.saveThreads, value),
  // Synchronous on purpose: the quit-time flush must block unload until the
  // write is on disk (an async invoke would race app teardown).
  saveThreadRecoverySync: (patch) => ipcRenderer.sendSync(IPC_CHANNELS.storage.saveThreadRecoverySync, patch),
  saveThreadsSync: (value) => ipcRenderer.sendSync(IPC_CHANNELS.storage.saveThreadsSync, value),
  clearStore: () => ipcRenderer.invoke(IPC_CHANNELS.storage.clear),

  // Claude Code / Codex conversation import
  scanImportableSessions: (input) => ipcRenderer.invoke(IPC_CHANNELS.sessionImport.scan, input),
  readChatGptSession: (sessionId) => ipcRenderer.invoke(IPC_CHANNELS.sessionImport.readChatGpt, sessionId),
  readImportableSessions: (input) => ipcRenderer.invoke(IPC_CHANNELS.sessionImport.read, input),

  // Dialog
  openDirectory: () => ipcRenderer.invoke(IPC_CHANNELS.fs.openDirectory),
  browseDirectories: (requestedPath) => ipcRenderer.invoke(IPC_CHANNELS.fs.browseDirectories, requestedPath),
  resolveProjectDirectory: (inputPath, options) =>
    ipcRenderer.invoke(IPC_CHANNELS.fs.resolveProjectDirectory, inputPath, options),
  checkDirectoriesExist: (paths) => ipcRenderer.invoke(IPC_CHANNELS.fs.checkDirectoriesExist, paths),
  getNoProjectDir: () => ipcRenderer.invoke(IPC_CHANNELS.fs.getNoProjectDir),

  // File system
  readDirectory: (dirPath) => ipcRenderer.invoke(IPC_CHANNELS.fs.readDirectory, dirPath),
  listFiles: (rootPath, options) => ipcRenderer.invoke(IPC_CHANNELS.fs.listFiles, rootPath, options),
  readFile: (filePath) => ipcRenderer.invoke(IPC_CHANNELS.fs.readFile, filePath),
  readFileResult: (filePath) => ipcRenderer.invoke(IPC_CHANNELS.fs.readFileResult, filePath),
  readTurnDiff: (input) => ipcRenderer.invoke(IPC_CHANNELS.fs.readTurnDiff, input),
  setWatchedFiles: (filePaths) => ipcRenderer.invoke(IPC_CHANNELS.fs.setWatchedFiles, filePaths),
  openLinkedFile: (input) => ipcRenderer.invoke(IPC_CHANNELS.fs.openLinkedFile, input),
  previewLinkedFile: (input) => ipcRenderer.invoke(IPC_CHANNELS.fs.previewLinkedFile, input),
  previewWebLink: (url) => ipcRenderer.invoke(IPC_CHANNELS.fs.previewWebLink, url),
  writeFile: (filePath, content, expected) => ipcRenderer.invoke(IPC_CHANNELS.fs.writeFile, filePath, content, expected),
  loadEditorDrafts: () => ipcRenderer.invoke(IPC_CHANNELS.fs.loadEditorDrafts),
  saveEditorDrafts: (drafts) => ipcRenderer.invoke(IPC_CHANNELS.fs.saveEditorDrafts, drafts),
  confirmEditorClose: (drafts) => ipcRenderer.sendSync(IPC_CHANNELS.fs.confirmEditorClose, drafts),
  createFile: (filePath, content = '') => ipcRenderer.invoke(IPC_CHANNELS.fs.createFile, filePath, content),
  createDirectory: (dirPath) => ipcRenderer.invoke(IPC_CHANNELS.fs.createDirectory, dirPath),
  deletePath: (targetPath) => ipcRenderer.invoke(IPC_CHANNELS.fs.deletePath, targetPath),
  renamePath: (oldPath, newPath) => ipcRenderer.invoke(IPC_CHANNELS.fs.renamePath, oldPath, newPath),
  showFileTreeMenu: (input) => ipcRenderer.invoke(IPC_CHANNELS.fs.showFileTreeMenu, input),
  confirmDeletePath: (input) => ipcRenderer.invoke(IPC_CHANNELS.fs.confirmDeletePath, input),
  preserveReplyImages: (urls) => ipcRenderer.invoke(IPC_CHANNELS.fs.preserveReplyImages, urls),
  saveAttachment: (input) => ipcRenderer.invoke(IPC_CHANNELS.fs.saveAttachment, input),
  // Kept for one release so a renderer hot-reload can still talk to an older
  // preload/main pair while Orion is being restarted after an update.
  saveImageAttachment: (input) => ipcRenderer.invoke(IPC_CHANNELS.fs.saveImageAttachment, input),
  getPathForFile: (file) => webUtils.getPathForFile(file),

  // Git
  getGitState: (projectPath) => ipcRenderer.invoke(IPC_CHANNELS.git.getState, projectPath),
  changeSourceControlToOrion: (input) => ipcRenderer.invoke(IPC_CHANNELS.git.changeSourceControlToOrion, input),
  authorizeGithubMirror: (projectPath) => ipcRenderer.invoke(IPC_CHANNELS.git.authorizeGithubMirror, projectPath),
  checkoutGitBranch: (input) => ipcRenderer.invoke(IPC_CHANNELS.git.checkoutBranch, input),
  commitAndPush: (input) => ipcRenderer.invoke(IPC_CHANNELS.git.commitAndPush, input),

  // Bundled durango-code CLI and Durango workspaces (docs/workspaces.md)
  durangoCliStatus: () => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.cliStatus),
  durangoCliSignIn: () => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.cliSignIn),
  inspectDurangoWorkspaceProject: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.inspect, input),
  durangoSourceCheckout: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.sourceCheckout, input),
  durangoSourceBranches: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.sourceBranches, input),
  onDurangoSourceWake: (repoId, callback) => {
    const off = subscribe<string>(IPC_CHANNELS.durangoWorkspace.sourceWake, (id) => {
      if (id === repoId) callback();
    });
    ipcRenderer.send(IPC_CHANNELS.durangoWorkspace.watchSource, repoId, true);
    return () => {
      off();
      ipcRenderer.send(IPC_CHANNELS.durangoWorkspace.watchSource, repoId, false);
    };
  },
  durangoSourceActivity: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.sourceActivity, input),
  compareDurangoSourceBranches: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.compareBranches, input),
  integrateDurangoSourceBranches: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.integrateBranches, input),
  createDurangoSourceBranch: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.createBranch, input),
  createDurangoSourceChange: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.createChange, input),
  createDurangoWorkspace: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.create, input),
  findDurangoWorkspace: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.find, input),
  removeDurangoWorkspace: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.remove, input),
  durangoWorkspaceStatus: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.status, input),
  durangoWorkspaceStatuses: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.statuses, input),
  listDurangoWorkspaces: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.list, input),
  listThreadDurangoWorkspaces: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.listForThread, input),
  missingDurangoWorkspaces: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.missing, input),
  pruneDurangoWorkspaces: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.prune, input),
  inspectDurangoWorkspaceDebris: () => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.debris),
  cleanDurangoWorkspaceDebris: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.cleanDebris, input),
  inspectDurangoWorkspaceCaches: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.inspectCaches, input),
  refreshDurangoWorkspaceSeed: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.refreshSeed, input),
  cleanDurangoWorkspaceSeed: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.cleanSeed, input),
  cleanDurangoBinaryCache: () => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.cleanBinaryCache),
  diffDurangoWorkspace: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.diff, input),
  landDurangoWorkspace: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.land, input),
  syncDurangoWorkspace: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.sync, input),
  openDurangoWorkspaceFolder: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.openFolder, input),
  serveDurangoWorkspace: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.serve, input),
  stopDurangoWorkspaceServer: (input) => ipcRenderer.invoke(IPC_CHANNELS.durangoWorkspace.stopServer, input),
  onDurangoWorkspaceServerExited: (callback) => subscribe(IPC_CHANNELS.durangoWorkspace.serverExited, callback),
  onDurangoWorkspaceChanged: (callback) => subscribe(IPC_CHANNELS.durangoWorkspace.changed, callback),

  // Agent skills and MCP servers (Settings > Skills & MCPs)
  listSkills: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.listSkills, input),
  importSkills: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.importSkills, input),
  setSkillEnabled: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.setSkillEnabled, input),
  deleteSkill: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.deleteSkill, input),
  revealSkill: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.revealSkill, input),
  openSkillsFolder: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.openSkillsFolder, input),
  createSkill: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.createSkill, input),
  readSkillContent: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.readSkillContent, input),
  readSkillFile: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.readSkillFile, input),
  saveSkillFile: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.saveSkillFile, input),
  previewSkillUrl: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.previewSkillUrl, input),
  importSkillFromUrl: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.importSkillFromUrl, input),
  copySkillToScope: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.copySkillToScope, input),
  exportSkillZip: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.exportSkillZip, input),
  updateBundledSkill: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.updateBundledSkill, input),
  resolveSkillConflict: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.resolveSkillConflict, input),
  watchSkills: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.watchSkills, input),
  unwatchSkills: () => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.unwatchSkills),
  onSkillsChanged: (callback) => subscribe(IPC_CHANNELS.skillsAndMcps.skillsChanged, callback),
  pushSkillToRemote: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.pushSkillToRemote, input),
  listMcps: () => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.listMcps),
  setMcpEnabled: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.setMcpEnabled, input),
  assetLibraryEnabled: () => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.assetLibraryEnabled),
  setAssetLibraryEnabled: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.setAssetLibraryEnabled, enabled),
  listOrionMcps: () => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.listOrionMcps),
  listAccountConnectors: () => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.listAccountConnectors),
  addOrionMcp: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.addOrionMcp, input),
  updateOrionMcp: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.updateOrionMcp, input),
  removeOrionMcp: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.removeOrionMcp, input),
  reconnectOrionMcp: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.reconnectOrionMcp, input),
  cancelOrionMcpSignIn: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.cancelOrionMcpSignIn, input),
  codexMcpRuntime: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.codexMcpRuntime, input),
  listProviderMcps: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.listProviderMcps, input),
  shareProviderMcp: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.shareProviderMcp, input),
  // MCP Apps (SEP-1865 / io.modelcontextprotocol/ui)
  readMcpAppResource: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.readMcpAppResource, input),
  createMcpAppFrame: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.createMcpAppFrame, input),
  revokeMcpAppFrame: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.revokeMcpAppFrame, input),
  callMcpAppTool: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.callMcpAppTool, input),
  revokeMcpAppToolApproval: (input) => ipcRenderer.invoke(IPC_CHANNELS.skillsAndMcps.revokeMcpAppToolApproval, input),
  // Dev servers (Settings > Dev Servers)
  listDevServers: (input) => ipcRenderer.invoke(IPC_CHANNELS.devServersAndUsage.listDevServers, input),
  usageReport: (input) => ipcRenderer.invoke(IPC_CHANNELS.devServersAndUsage.usageReport, input),
  usageLiveLimits: (input) => ipcRenderer.invoke(IPC_CHANNELS.devServersAndUsage.usageLiveLimits, input),
  listAntigravityConversations: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.devServersAndUsage.listAntigravityConversations, input),
  cleanAntigravityConversations: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.devServersAndUsage.cleanAntigravityConversations, input),
  compactAntigravityConversations: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.devServersAndUsage.compactAntigravityConversations, input),
  deleteAntigravityThreadSession: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.devServersAndUsage.deleteAntigravityThreadSession, input),
  onUsageProgress: (callback) => subscribe(IPC_CHANNELS.devServersAndUsage.usageProgress, callback),
  openDevServer: (input) => ipcRenderer.invoke(IPC_CHANNELS.devServersAndUsage.openDevServer, input),
  killDevServers: (input) => ipcRenderer.invoke(IPC_CHANNELS.devServersAndUsage.killDevServers, input),

  // Agent runtime
  listAgentModels: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.listModels, input),
  onAgentModelsChanged: (callback) => subscribeVoid(IPC_CHANNELS.agent.modelsChanged, callback),
  supportsThreadReader: (providerId) => ipcRenderer.invoke(IPC_CHANNELS.agent.supportsThreadReader, providerId),
  readThreadsForMention: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.readThreadsForMention, input),
  runAgentTurn: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.runTurn, input),
  // Claude slash commands (built-ins + .claude/commands + skills + plugins)
  listSlashCommands: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.listSlashCommands, input),
  clearClaudeSession: (threadId) => ipcRenderer.invoke(IPC_CHANNELS.agent.clearClaudeSession, threadId),
  onSlashCommands: (callback) => subscribe(IPC_CHANNELS.agent.slashCommands, callback),
  steerAgentTurn: (runId, text, attachments, options) => ipcRenderer.invoke(IPC_CHANNELS.agent.steerTurn, runId, text, attachments, options),
  getClaudeQuestions: (threadId) => ipcRenderer.invoke(IPC_CHANNELS.agent.getClaudeQuestions, threadId),
  answerClaudeQuestions: (runId, requestId, answers) =>
    ipcRenderer.invoke(IPC_CHANNELS.agent.answerClaudeQuestions, runId, requestId, answers),
  getCodexQuestions: (threadId) => ipcRenderer.invoke(IPC_CHANNELS.agent.getCodexQuestions, threadId),
  answerCodexQuestions: (runId, requestId, answers, text) =>
    ipcRenderer.invoke(IPC_CHANNELS.agent.answerCodexQuestions, runId, requestId, answers, text),
  dismissQuestion: (runId, requestId) => ipcRenderer.invoke(IPC_CHANNELS.agent.dismissQuestion, runId, requestId),
  discardClaudeBackgroundShellTasks: (runId) =>
    ipcRenderer.invoke(IPC_CHANNELS.agent.discardClaudeBackgroundShellTasks, runId),
  stopAgentTurn: (runId, options) => ipcRenderer.invoke(IPC_CHANNELS.agent.stopTurn, runId, options),
  // Codex goal ops (pause/clear/status) for threads with no live goal run.
  codexStepSettings: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.codexStepSettings, input),
  codexThreadCommand: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.codexThreadCommand, input),
  codexGoalCommand: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.codexGoal, input),
  disposeAgentThread: (threadId) => ipcRenderer.invoke(IPC_CHANNELS.agent.disposeThread, threadId),
  generateThreadTitle: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.generateTitle, input),
  explainApproval: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.explainApproval, input),

  // Claude Code CLI embedded terminal (one PTY per thread, lives in main)
  terminalEnsure: (input) => ipcRenderer.invoke(IPC_CHANNELS.terminal.ensure, input),
  terminalDetach: (input) => ipcRenderer.send(IPC_CHANNELS.terminal.detach, input),
  terminalInput: (input) => ipcRenderer.invoke(IPC_CHANNELS.terminal.input, input),
  terminalResize: (input) => ipcRenderer.invoke(IPC_CHANNELS.terminal.resize, input),
  terminalSendPrompt: (input) => ipcRenderer.invoke(IPC_CHANNELS.terminal.sendPrompt, input),
  terminalKill: (threadId) => ipcRenderer.invoke(IPC_CHANNELS.terminal.kill, threadId),
  onTerminalData: (callback) => subscribe(IPC_CHANNELS.terminal.data, callback),
  onTerminalExit: (callback) => subscribe(IPC_CHANNELS.terminal.exit, callback),
  onTerminalActivity: (callback) => subscribe(IPC_CHANNELS.terminal.activity, callback),
  onTerminalSession: (callback) => subscribe(IPC_CHANNELS.terminal.session, callback),
  detectProviders: (input) => ipcRenderer.invoke(IPC_CHANNELS.providers.detect, input),
  checkProviderUpdates: (input) => ipcRenderer.invoke(IPC_CHANNELS.providers.checkUpdates, input),
  updateProviders: (input) => ipcRenderer.invoke(IPC_CHANNELS.providers.updateAll, input),
  getActiveProviderUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.providers.getActiveUpdate),
  cancelProviderUpdate: (operationId) => ipcRenderer.invoke(IPC_CHANNELS.providers.cancelUpdate, operationId),
  onProviderUpdateProgress: (callback) => subscribe(IPC_CHANNELS.providers.updateProgress, callback),
  authenticateProvider: (providerId, options) =>
    ipcRenderer.invoke(IPC_CHANNELS.providers.authenticate, options ? { providerId, ...options } : providerId),
  submitProviderAuthCode: (input) => ipcRenderer.invoke(IPC_CHANNELS.providers.submitAuthCode, input),
  cancelProviderAuth: (input) => ipcRenderer.invoke(IPC_CHANNELS.providers.cancelAuth, input),
  logoutProvider: (providerId) => ipcRenderer.invoke(IPC_CHANNELS.providers.logout, providerId),
  getAntigravityInfo: (input) => ipcRenderer.invoke(IPC_CHANNELS.providers.getAntigravityInfo, input),
  getAntigravityOrchestratorConfig: () => ipcRenderer.invoke(IPC_CHANNELS.providers.getAntigravityOrchestratorConfig),
  setAntigravityOrchestratorConfig: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.providers.setAntigravityOrchestratorConfig, input),
  onProviderAuthProgress: (callback) => subscribe(IPC_CHANNELS.providers.authProgress, callback),
  getFxConnections: () => ipcRenderer.invoke(IPC_CHANNELS.providers.fxGetConnections),
  installFx: () => ipcRenderer.invoke(IPC_CHANNELS.providers.fxInstall),
  connectFx: (target) => ipcRenderer.invoke(IPC_CHANNELS.providers.fxConnect, target),
  disconnectFx: (target) => ipcRenderer.invoke(IPC_CHANNELS.providers.fxDisconnect, target),
  setFxGatewayApiKey: (key) => ipcRenderer.invoke(IPC_CHANNELS.providers.fxConfigureGateway, key),
  onProviderAuthenticated: (callback) => subscribe(IPC_CHANNELS.providers.authenticated, callback),

  // Orion account
  getAccountSession: () => ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.getSession),
  startAccountAuth: () => ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.startAuth),
  signOutAccount: () => ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.signOut),

  // Orion Cloud repositories
  getCloudState: (projectPath) => ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.getCloudState, projectPath),
  publishToCloud: (input) => ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.publishToCloud, input),
  pullFromCloud: (projectPath) => ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.pullFromCloud, projectPath),
  deployToCloud: (projectPath) => ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.deployToCloud, projectPath),
  getCloudAppState: (projectPath) => ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.getCloudAppState, projectPath),
  openCloudAppInBrowser: (projectPath) =>
    ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.openCloudAppInBrowser, projectPath),
  precheckCloudDeploy: (projectPath) => ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.precheckCloudDeploy, projectPath),
  openCodexThread: (id) => ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.openCodexThread, id),
  openExternalUrl: (url) => ipcRenderer.invoke(IPC_CHANNELS.accountAndCloud.openExternalUrl, url),

  // Orchestration (Orion pseudo-model subagent spawns)
  reportSubagentResult: (payload) => ipcRenderer.invoke(IPC_CHANNELS.orchestration.subagentResult, payload),
  reportSubagentStarted: (payload) => ipcRenderer.invoke(IPC_CHANNELS.orchestration.subagentStarted, payload),
  peekSubagentReports: (threadId) => ipcRenderer.invoke(IPC_CHANNELS.orchestration.peekSubagentReports, threadId),
  ackSubagentReports: (payload) => ipcRenderer.invoke(IPC_CHANNELS.orchestration.ackSubagentReports, payload),
  listSubagentReportThreads: () => ipcRenderer.invoke(IPC_CHANNELS.orchestration.listSubagentReportThreads),
  discardSubagentReports: (threadIds) => ipcRenderer.invoke(IPC_CHANNELS.orchestration.discardSubagentReports, threadIds),
  onSubagentReportsReady: (callback) => subscribe(IPC_CHANNELS.orchestration.subagentReportsReady, callback),
  onSubagentSpawnRequest: (callback) => subscribe(IPC_CHANNELS.orchestration.spawnRequest, callback),
  // Built-in browser (main/browser/manager.js). Tabs live in main; the panel
  // only positions the visible one and forwards the person's actions.
  browser: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.browser.list),
    create: (input) => ipcRenderer.invoke(IPC_CHANNELS.browser.create, input),
    navigate: (input) => ipcRenderer.invoke(IPC_CHANNELS.browser.navigate, input),
    back: (tabId) => ipcRenderer.invoke(IPC_CHANNELS.browser.back, { tabId }),
    forward: (tabId) => ipcRenderer.invoke(IPC_CHANNELS.browser.forward, { tabId }),
    reload: (tabId) => ipcRenderer.invoke(IPC_CHANNELS.browser.reload, { tabId }),
    stop: (tabId) => ipcRenderer.invoke(IPC_CHANNELS.browser.stop, { tabId }),
    close: (tabId) => ipcRenderer.invoke(IPC_CHANNELS.browser.close, { tabId }),
    select: (tabId) => ipcRenderer.invoke(IPC_CHANNELS.browser.select, { tabId }),
    // CSS pixels of the placeholder -> window pixels: the views ignore the
    // renderer's zoom (Settings → Text size).
    setBounds: (rect) => {
      if (!rect) return ipcRenderer.invoke(IPC_CHANNELS.browser.setBounds, null);
      const zoom = webFrame.getZoomFactor() || 1;
      return ipcRenderer.invoke(IPC_CHANNELS.browser.setBounds, {
        x: rect.x * zoom,
        y: rect.y * zoom,
        width: rect.width * zoom,
        height: rect.height * zoom,
      });
    },
    setVisible: (visible) => ipcRenderer.invoke(IPC_CHANNELS.browser.setVisible, visible === true),
    thumbnail: (input) => ipcRenderer.invoke(IPC_CHANNELS.browser.thumbnail, input),
    takeControl: (tabId) => ipcRenderer.invoke(IPC_CHANNELS.browser.takeControl, { tabId }),
    releaseControl: (tabId) => ipcRenderer.invoke(IPC_CHANNELS.browser.releaseControl, { tabId }),
    adopt: (input) => ipcRenderer.invoke(IPC_CHANNELS.browser.adopt, input),
    revoke: (tabId) => ipcRenderer.invoke(IPC_CHANNELS.browser.revoke, { tabId }),
    answerDialog: (input) => ipcRenderer.invoke(IPC_CHANNELS.browser.answerDialog, input),
    answerDownload: (input) => ipcRenderer.invoke(IPC_CHANNELS.browser.answerDownload, input),
    setOptions: (input) => ipcRenderer.invoke(IPC_CHANNELS.browser.setOptions, input),
    closeThreadTabs: (threadId, options) =>
      ipcRenderer.invoke(IPC_CHANNELS.browser.closeThreadTabs, { threadId, finished: options?.finished === true }),
    setThreadParents: (parents) => ipcRenderer.invoke(IPC_CHANNELS.browser.setThreadParents, parents),
    clearData: () => ipcRenderer.invoke(IPC_CHANNELS.browser.clearData),
    chromeStatus: () => ipcRenderer.invoke(IPC_CHANNELS.browser.chromeStatus),
    installChromeHost: () => ipcRenderer.invoke(IPC_CHANNELS.browser.installChromeHost),
    openChromeExtensionFolder: () => ipcRenderer.invoke(IPC_CHANNELS.browser.openChromeExtensionFolder),
    listPlaybooks: (opts) => ipcRenderer.invoke(IPC_CHANNELS.browser.listPlaybooks, opts),
    deletePlaybook: (id) => ipcRenderer.invoke(IPC_CHANNELS.browser.deletePlaybook, id),
    listGhostDomains: () => ipcRenderer.invoke(IPC_CHANNELS.browser.listGhostDomains),
    setGhostDomain: (input) => ipcRenderer.invoke(IPC_CHANNELS.browser.setGhostDomain, input),
    listHandoffs: () => ipcRenderer.invoke(IPC_CHANNELS.browser.listHandoffs),
    resolveHandoff: (input) => ipcRenderer.invoke(IPC_CHANNELS.browser.resolveHandoff, input),
    listRunTimelines: (opts) => ipcRenderer.invoke(IPC_CHANNELS.browser.listRunTimelines, opts),
    promoteRunToPlaybook: (input) => ipcRenderer.invoke(IPC_CHANNELS.browser.promoteRunToPlaybook, input),
  },
  onBrowserState: (callback) => subscribe(IPC_CHANNELS.browser.state, callback),
  onBrowserChromeState: (callback) => subscribe(IPC_CHANNELS.browser.chromeState, callback),
  onBrowserPlaybooksChanged: (callback) => subscribe(IPC_CHANNELS.browser.playbooksChanged, callback),
  onBrowserGhostDomainsChanged: (callback) => subscribe(IPC_CHANNELS.browser.ghostDomainsChanged, callback),
  onBrowserHandoffState: (callback) => subscribe(IPC_CHANNELS.browser.handoffState, callback),
  onBrowserTimelinesChanged: (callback) => subscribe(IPC_CHANNELS.browser.timelinesChanged, callback),
  // request_user_action / resolve_user_action from any agent run.
  onUserAction: (callback) => subscribe(IPC_CHANNELS.agent.userAction, callback),
  // Tells an agent a user action is done without interrupting it.
  notifyAgentTurn: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.notifyTurn, input),
  watchUserAction: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.watchUserAction, input),
  unwatchUserAction: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.unwatchUserAction, input),
  // request_secret: the user's answer from the private card, and which
  // requests are still waiting (cards left from before a restart are stale).
  answerSecretRequest: (input) => ipcRenderer.invoke(IPC_CHANNELS.agent.answerSecretRequest, input),
  listSecretRequests: () => ipcRenderer.invoke(IPC_CHANNELS.agent.listSecretRequests),
  reportSubagentStopResult: (payload) => ipcRenderer.invoke(IPC_CHANNELS.orchestration.subagentStopResult, payload),
  onSubagentStopRequest: (callback) => subscribe(IPC_CHANNELS.orchestration.stopRequest, callback),

  // Simulator tools (Settings → Devices, the per-thread device card).
  setDeviceSettings: (patch) => ipcRenderer.invoke(IPC_CHANNELS.devices.setSettings, patch),
  getDeviceStatus: () => ipcRenderer.invoke(IPC_CHANNELS.devices.status),
  installAgentDevice: () => ipcRenderer.invoke(IPC_CHANNELS.devices.installAgentDevice),
  listDevices: (input) => ipcRenderer.invoke(IPC_CHANNELS.devices.list, input),
  getOpenDevices: (threadId) => ipcRenderer.invoke(IPC_CHANNELS.devices.openState, threadId),
  screenshotDevice: (input) => ipcRenderer.invoke(IPC_CHANNELS.devices.screenshot, input),
  showDevice: (input) => ipcRenderer.invoke(IPC_CHANNELS.devices.show, input),
  closeDevice: (input) => ipcRenderer.invoke(IPC_CHANNELS.devices.close, input),
  shutdownDevice: (input) => ipcRenderer.invoke(IPC_CHANNELS.devices.shutdown, input),
  shutdownAllDevices: () => ipcRenderer.invoke(IPC_CHANNELS.devices.shutdownAll),
  closeThreadDevices: (threadId) => ipcRenderer.invoke(IPC_CHANNELS.devices.closeThread, threadId),
  onDeviceEvent: (callback) => subscribe(IPC_CHANNELS.agent.deviceEvent, callback),

  // Computer use permissions (macOS TCC)
  getComputerUsePermissions: () => ipcRenderer.invoke(IPC_CHANNELS.app.getComputerUsePermissions),
  requestComputerUsePermission: (kind) => ipcRenderer.invoke(IPC_CHANNELS.app.requestComputerUsePermission, kind),
  openChromeDebugSetup: () => ipcRenderer.invoke(IPC_CHANNELS.app.openChromeDebugSetup),
  relaunchApp: () => ipcRenderer.invoke(IPC_CHANNELS.app.relaunch),
  focusWindow: () => ipcRenderer.invoke(IPC_CHANNELS.app.focusWindow),
  setBadgeCount: (count) => ipcRenderer.invoke(IPC_CHANNELS.app.setBadgeCount, count),
  isWindowFocused: () => ipcRenderer.invoke(IPC_CHANNELS.app.isWindowFocused),
  onWindowFocusChange: (callback) =>
    subscribe<unknown>(IPC_CHANNELS.app.windowFocus, (focused) => callback(focused === true)),

  // App updates
  getAppUpdateState: () => ipcRenderer.invoke(IPC_CHANNELS.app.getAppUpdateState),
  checkForAppUpdate: (input) => ipcRenderer.invoke(IPC_CHANNELS.app.checkForAppUpdate, input),
  downloadAppUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.app.downloadAppUpdate),
  restartToUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.app.restartToUpdate),
  getWhatsNew: () => ipcRenderer.invoke(IPC_CHANNELS.app.getWhatsNew),
  dismissWhatsNew: () => ipcRenderer.invoke(IPC_CHANNELS.app.dismissWhatsNew),
  exportDiagnostics: () => ipcRenderer.invoke(IPC_CHANNELS.app.exportDiagnostics),

  // Project assets
  findProjectIcon: (projectPath) => ipcRenderer.invoke(IPC_CHANNELS.app.findProjectIcon, projectPath),

  // Open project in external apps
  listOpenWithApps: () => ipcRenderer.invoke(IPC_CHANNELS.app.listOpenWithApps),
  openProjectWith: (input) => ipcRenderer.invoke(IPC_CHANNELS.app.openProjectWith, input),

  // Path utils
  basename: (p) => ipcRenderer.invoke(IPC_CHANNELS.app.pathBasename, p),
  join: (...parts) => ipcRenderer.invoke(IPC_CHANNELS.app.pathJoin, ...parts),

  onAgentTurnEvent: (callback) => subscribe(IPC_CHANNELS.agent.turnEvent, callback),
  onFileChange: (callback) => subscribe(IPC_CHANNELS.fs.fileChanged, callback),
  onAppUpdateState: (callback) => subscribe(IPC_CHANNELS.app.appUpdateState, callback),
  onAccountChanged: (callback) => subscribe(IPC_CHANNELS.accountAndCloud.changed, callback),

  // Remote control (Settings > Remote Control, sidebar Machines section)
  remoteControlGetState: () => ipcRenderer.invoke(IPC_CHANNELS.remote.getState),
  fleetStatus: () => ipcRenderer.invoke(IPC_CHANNELS.remote.fleetStatus),
  fleetLogs: (id, offset) => ipcRenderer.invoke(IPC_CHANNELS.remote.fleetLogs, id, offset),
  fleetClean: () => ipcRenderer.invoke(IPC_CHANNELS.remote.fleetClean),
  fleetOpenOutputs: (id) => ipcRenderer.invoke(IPC_CHANNELS.remote.fleetOpenOutputs, id),
  fleetCancel: (jobId) => ipcRenderer.invoke(IPC_CHANNELS.remote.fleetCancel, jobId),
  fleetChoose: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.fleetChoose, input),
  remoteControlConfigure: (settings) => ipcRenderer.invoke(IPC_CHANNELS.remote.configure, settings),
  remoteStartPairing: () => ipcRenderer.invoke(IPC_CHANNELS.remote.startPairing),
  remoteCancelPairing: () => ipcRenderer.invoke(IPC_CHANNELS.remote.cancelPairing),
  remoteRevokeDevice: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.revokeDevice, input),
  remoteRelayDeregister: () => ipcRenderer.invoke(IPC_CHANNELS.remote.relayDeregister),
  remotePair: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.pair, input),
  remoteRemoveMachine: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.removeMachine, input),
  remoteConnectMachine: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.connectMachine, input),
  remoteFetchThread: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.fetchThread, input),
  remoteRunTurn: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.runTurn, input),
  remoteStopTurn: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.stopTurn, input),
  remoteBtw: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.btw, input),
  remoteRetryTurn: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.retryTurn, input),
  remoteSteerTurn: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.steerTurn, input),
  remoteResolveProject: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.resolveProject, input),
  remoteListThreads: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.listThreads, input),
  remoteFetchAttachment: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.fetchAttachment, input),
  remoteFetchLinkedFile: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.fetchLinkedFile, input),
  remotePrepareUpload: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.prepareUpload, input),
  remoteCancelUpload: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.cancelUpload, input),
  remoteListUploads: () => ipcRenderer.invoke(IPC_CHANNELS.remote.listUploads),
  onRemoteUploadProgress: (callback) => subscribe(IPC_CHANNELS.remote.uploadProgress, callback),
  remoteThreadGit: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.threadGit, input),
  remoteTurnDiff: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.turnDiff, input),
  remoteListQuestions: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.listQuestions, input),
  remoteAnswerQuestion: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.answerQuestion, input),
  remoteUserAction: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.userAction, input),
  remoteThreadState: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.threadState, input),
  remoteFollowThreads: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.followThreads, input),
  remoteHandoverPreflight: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.handoverPreflight, input),
  remoteHandoverToMachine: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.handoverToMachine, input),
  remoteHandoverFromMachine: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.handoverFromMachine, input),
  remoteHandoverBetweenMachines: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.handoverBetweenMachines, input),
  remoteHandoverFinalize: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.handoverFinalize, input),
  remoteListSkills: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.listSkills, input),
  remoteSetSkillEnabled: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.setSkillEnabled, input),
  remotePushSkill: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.pushSkill, input),
  remoteRendererReady: () => ipcRenderer.invoke(IPC_CHANNELS.remote.rendererReady),
  remoteClaimCommand: (input) => ipcRenderer.invoke(IPC_CHANNELS.remote.claimCommand, input),
  reportRemoteCommandResult: (payload) => ipcRenderer.invoke(IPC_CHANNELS.remote.commandResult, payload),
  onRemoteState: (callback) => subscribe(IPC_CHANNELS.remote.state, callback),
  onRemoteFlushThreads: (callback) => subscribeVoid(IPC_CHANNELS.remote.flushThreads, callback),
  onRemoteEvent: (callback) => subscribe(IPC_CHANNELS.remote.event, callback),
  onRemoteCommandRequest: (callback) => subscribe(IPC_CHANNELS.remote.commandRequest, callback),

  // Durango Chat (@chat mentions, optional profile memory in instructions)
  durangoSearchChats: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.searchChats, input),
  // Bots (Sidebar v3)
  getBotsMode: () => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.botsMode),
  listBots: () => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.listBots),
  setBotModel: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.setBotModel, input),
  updateBot: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.updateBot, input),
  setBotProjectPrimary: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.setBotProjectPrimary, input),
  reorderBots: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.reorderBots, input),
  deleteBot: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.deleteBot, input),
  clearBot: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.clearBot, input),
  getBotThread: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.getBotThread, input),
  sendBotMessage: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.sendBotMessage, input),
  dismissBotAsk: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.dismissBotAsk, input),
  getBotAttachmentStatuses: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.getBotAttachmentStatuses, input),
  retryBotAttachmentUpload: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.retryBotAttachmentUpload, input),
  onBotAttachmentStatus: (callback) => subscribe(IPC_CHANNELS.botsAndDurango.botAttachmentStatus, callback),
  pickBotAttachments: () => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.pickBotAttachments),
  saveBotAttachment: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.saveBotAttachment, input),
  createBot: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.createBot, input),
  ensureProjectBot: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.ensureProjectBot, input),
  createProjectBot: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.createProjectBot, input),
  getBotProject: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.getBotProject, input),
  botProjectAction: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.botProjectAction, input),
  botFileLinks: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.botFileLinks, input),
  botRefs: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.botRefs, input),
  takeThreadOpenRequest: () => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.takeThreadOpenRequest),
  onThreadOpenRequest: (callback) => subscribe(IPC_CHANNELS.botsAndDurango.threadOpenRequest, callback),
  shipBotChange: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.shipBotChange, input),
  openBotChange: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.openBotChange, input),
  durangoProfileMemory: () => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.profileMemory),
  durangoOpenChat: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.openChat, input),
  // Durango Tasks backend + Durango Chat dispatch (agents started from chat)
  durangoConfigure: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.configure, input),
  durangoDispatchState: () => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.dispatchState),
  durangoBotWorkerState: () => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.botWorkerState),
  getChatInferenceState: () => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.chatInferenceState),
  stopBotLane: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.stopBotLane, input),
  durangoStopBotLane: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.durangoStopBotLane, input),
  durangoDispatchSettled: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.dispatchSettled, input),
  durangoDispatchNotice: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.dispatchNotice, input),
  botThreadTurnSettled: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.botThreadTurnSettled, input),
  botThreadTurnNotice: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.botThreadTurnNotice, input),
  syncBotThreadRequests: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.syncBotThreadRequests, input),
  answerBotThreadRequest: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.answerBotThreadRequest, input),
  resolveLocalBotNotice: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.resolveLocalBotNotice, input),
  onDurangoDispatchState: (callback) => subscribe(IPC_CHANNELS.botsAndDurango.dispatchState, callback),
  onDurangoBotWorkerState: (callback) => subscribe(IPC_CHANNELS.botsAndDurango.botWorkerState, callback),
  onDurangoBotLiveUpdate: (callback) => subscribe(IPC_CHANNELS.botsAndDurango.botLiveUpdate, callback),
  onChatInferenceState: (callback) => subscribe(IPC_CHANNELS.botsAndDurango.chatInferenceState, callback),
  // Deploy watcher (deploys changes landed elsewhere; main: durango-deploy-watcher.js)
  durangoDeployWatcherState: () => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.deployWatcherState),
  durangoOpenDeployLog: (input) => ipcRenderer.invoke(IPC_CHANNELS.botsAndDurango.openDeployLog, input),
  onDurangoDeployWatcherState: (callback) => subscribe(IPC_CHANNELS.botsAndDurango.deployWatcherState, callback),
  onDurangoFocusThread: (callback) => subscribe(IPC_CHANNELS.botsAndDurango.focusThread, callback),

  dictation: {
    available: () => ipcRenderer.invoke(IPC_CHANNELS.dictation.available),
    start: (id, engine, userId, shortcutStart) => ipcRenderer.invoke(IPC_CHANNELS.dictation.start, id, engine, userId, shortcutStart),
    control: (id, action) => ipcRenderer.send(IPC_CHANNELS.dictation.control, id, action),
    end: (id, discard, pcm) => ipcRenderer.invoke(IPC_CHANNELS.dictation.end, id, discard, pcm),
    onUpdate: callback => subscribe(IPC_CHANNELS.dictation.update, callback),
  },
  // Only the separate, sandboxed Companion panel gets session access.
  companion: {
    status: () => ipcRenderer.invoke(IPC_CHANNELS.companion.getStatus),
    setVisible: (visible) => ipcRenderer.invoke(IPC_CHANNELS.companion.setVisible, visible),
    setHideFromCapture: (hidden) => ipcRenderer.invoke(IPC_CHANNELS.companion.setHideFromCapture, hidden),
    onStatus: (callback) => subscribe(IPC_CHANNELS.companion.status, callback),
  },
  // SnapShot (Settings → Computer Use → SnapShot, macOS)
  snapShotConfigure: (settings) => ipcRenderer.invoke(IPC_CHANNELS.snapShot.configure, settings),
  snapShotGetState: () => ipcRenderer.invoke(IPC_CHANNELS.snapShot.getState),
  snapShotTakePending: () => ipcRenderer.invoke(IPC_CHANNELS.snapShot.takePending),
  snapShotCaptureNow: () => ipcRenderer.invoke(IPC_CHANNELS.snapShot.captureNow),
  onSnapShotAvailable: (callback) => subscribeVoid(IPC_CHANNELS.snapShot.available, callback),
  onSnapShotState: (callback) => subscribe(IPC_CHANNELS.snapShot.state, callback),
  onSnapShotError: (callback) => subscribe(IPC_CHANNELS.snapShot.error, callback),

  // Desktop Control (Settings → Computer Use → Desktop Control, macOS)
  computerGetSettings: () => ipcRenderer.invoke(IPC_CHANNELS.computer.getSettings),
  computerSetSettings: (settings) => ipcRenderer.invoke(IPC_CHANNELS.computer.setSettings, settings),
  computerGetStatus: () => ipcRenderer.invoke(IPC_CHANNELS.computer.getStatus),
  computerTakeOver: () => ipcRenderer.invoke(IPC_CHANNELS.computer.takeOver),
  computerResume: () => ipcRenderer.invoke(IPC_CHANNELS.computer.resume),
  onComputerState: (callback) => subscribe(IPC_CHANNELS.computer.state, callback),

  workspaceSyncConfigure: (settings) => ipcRenderer.invoke(IPC_CHANNELS.sync.configure, settings),
  syncInstructions: (owner, request) => ipcRenderer.invoke(IPC_CHANNELS.sync.instructions, owner, request),
  workspaceSyncNow: () => ipcRenderer.invoke(IPC_CHANNELS.sync.now),
  onWorkspaceSyncState: (callback) => subscribe(IPC_CHANNELS.sync.state, callback),
};

contextBridge.exposeInMainWorld('orion', orionApi);
