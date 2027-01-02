// Must stay the first import: pins the internal app name and legacy userData
// path before any other module evaluates (see docs/durango-rebrand.md).
import './main/pin-app-identity.js';
import { installDesktopPerfHooks, markMainBoot, monitorDesktop } from './main/desktop-performance.js';
// Then: a launch that is really a `durango-code` CLI call (/usr/bin/durango-code
// on Linux is this app) runs the bundled CLI and exits.
import './main/run-cli-from-argv.js';
import './main/linux-password-store.js';
// Then: a legacy /Applications/Orion.app renames itself to Durango Code.app
// and relaunches (Dock/Finder show the bundle file name).
import './main/rename-legacy-bundle-on-start.js';
import { createRepositoryCredentials } from './main/repository-credentials.js';
import { SOURCE_ATTACHMENT_PROTOCOL, createSourceAttachmentHandler } from './main/source-attachments.js';
import { reloadWhenRendererGone } from './main/renderer-recovery.js';
import { clearTurnDiffs, removeTurnDiffs, setTurnDiffsDirectory, trimTurnDiffs } from './main/turn-diffs.js';
import { BROWSER_DISK_CACHE_BYTES, removeLegacyThreadsTempFiles, trimBrowserCodeCache } from './main/disk-cleanup.js';
import { createDiagnosticsLog, diagnosticsReport, recordConsole, recordPageErrors, recordProcessFailures } from './main/diagnostics.js';
import { redactSecrets as redactSecretPatterns } from './main/approval-explainer.js';
import { installProcessErrorHandlers } from './main/process-error-handlers.js';
import { quitWithDevLauncher } from './main/dev-launcher-watch.js';
import { writeFileAtomic, writeFileAtomicSync } from './main/atomic-write.js';
import { INTERNAL_APP_NAME, PRODUCT_DISPLAY_NAME, devUserDataPath } from './main/app-identity.js';
import { DEFAULT_DEV_WEB_URL, DEFAULT_PACKAGED_WEB_URL, resolveDurangoWebUrl } from './main/web-origin.js';
import { localSummaryModel } from './app/workSummarySettings.ts';
import { migrateWorkspaceSyncSettings } from './app/workspaceSyncConsent.ts';
import { BASE_UI_ZOOM_FACTOR, migrateAppearanceSettings, zoomFactorForUiScale } from './shared/ui-scale.ts';
import { app, BrowserWindow, clipboard, crashReporter, desktopCapturer, ipcMain, dialog, Menu, nativeImage, powerMonitor, protocol, safeStorage, shell, systemPreferences, webContents, webFrameMain } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { copyFileSync, cpSync, existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getWhatsNew, markWhatsNewSeen } from './main/whats-new.js';
import { relaunchApp } from './main/linux-relaunch.js';
import { appUpdateDownloadedVersion, appUpdateState, checkForAppUpdate, getAppIconPath, initializeAppUpdater, installDownloadedLinuxUpdate, invalidateAppUpdateDownload, publishAppUpdateState, scheduleAppUpdateChecks, waitForAppUpdateStagedForInstall } from './main/app-updater.js';
import { claudeSdkSessions, disposeAllClaudeSdkSessions, disposeClaudeSdkSessionAndWait, interruptClaudeSdkRun, invalidateClaudeBinaryCache } from './main/claude-driver.js';
import { unwatchUserActions } from './main/user-actions.js';
import { cancelSecretRequests, redactSecrets, startSecretFileSweeps } from './main/secret-requests.js';
import { devServerUrlForPort, killDevServers, listDevServers } from './main/dev-servers.js';
import { claudeRateLimits, configureUsageLimits } from './main/usage-limits.js';
import { clearProviderUsageLimitsCache, configureCodexLiveLimits, readProviderUsageLimits } from './main/provider-usage-limits.js';
import { probeCodexBrowserIntegration } from './main/codex-browser-integration.js';
import { createCodexMcpRuntime } from './main/codex-mcp-runtime.js';
import { codexAppServerManager } from './main/codex-app-server-manager.js';
import { codexGoalRunDrivers, codexSteerableRunDrivers } from './main/codex-driver.js';
import { createCompletedCodexQuestions } from './main/codex-questions.js';
import { getCurrentGitBranch } from './main/git-utils.js';
import { fxSteerableRunDrivers } from './main/fx-driver.js';
import { configureFxProvider, installFx, readFxConnections } from './main/fx-provider.js';
import { configureBrowserMotorCortex } from './main/browser/motor-cortex.js';
import { configureComputerMotorCortex } from './main/computer/motor-cortex.js';
import { deletePlaybook, listPlaybooks } from './main/browser/playbooks.js';
import {
  configureBrowserCopilotEmitter,
  getBrowserCopilotHub,
} from './main/browser/copilot.js';
import {
  addGhostDomain,
  listGhostDomains,
  removeGhostDomain,
  setGhostDomainStorePath,
} from './main/browser/ghost-domains.js';
import { antigravityRunDrivers, cancelAntigravityRun } from './main/antigravity-driver.js';
import { antigravitySessionManager } from './main/antigravity-session-manager.js';
import { grokSessionManager } from './main/grok-session-manager.js';
import { clearCachedAntigravityAcpInfo, onCachedAntigravityPlanTierChanged, setAntigravityClientVersion } from './main/antigravity-models-probe.js';
import { readAntigravityOrchestratorConfig, writeAntigravityOrchestratorConfig } from './main/antigravity-settings.js';
import { sweepOrphanAntigravityTempSessions } from './main/antigravity-session-files.js';
import { guardVisualFrames } from './main/visual-tools.js';
import { attachTextContextMenu } from './main/text-context-menu.js';
import { callMcpToolFromBridgeSession, cancelPendingSubagentRequests, closeMcpBridge, invalidateMcpBridgeExtraTools, listMcpToolsFromBridgeSession, mcpBridgeSessions, readMcpResourceFromBridgeSession, startLegacyMcpCleanup } from './main/mcp-bridge.js';
import { DurangoError, createDurangoClient, createDurangoCredentials, createMockDurangoClient } from './main/durango-client.js';
import { createProfileMemoryCache, durangoErrorText, setDurangoToolsClient } from './main/durango-tools.js';
import { externalizeActivityHtmlBlobs, flushPendingLiveBlobsAsync, readThreadBlob, readThreadRecovery, saveThreadRecoverySync, clearThreadsStorage, readThreadById, readThreadsByIds, readThreadsForSync, readThreadsBatch, readThreadRawSync, readThreadShells, readThreadsIndex, reconcileInterruptedThreadsOnDisk, searchThreadBodies, searchThreadExcerpts, warmThreadSearch, writeThreadsPatch, writeThreadsPatchSync } from './main/thread-storage.js';
import { createAttachmentProtocolHandler } from './main/attachment-protocol.js';
import { configureAgentModelsCache, clearDiscoveredProviderModels, getAgentModels, invalidateAgentModelsCache, listAgentModelsWithAvailability, onAgentModelsChanged } from './main/models.js';
import { appProtocol, attachmentProtocol, getAccountSessionFilePath, getAttachmentDirectoryPath, getStorageFilePath, getSyncLedgerFilePath, storageFileName, threadsDirectoryName, threadsFileName } from './main/paths.js';
import { authenticateProviderTool, cancelAntigravityLogin, checkProviderUpdates, detectInstalledProviders, disposeAntigravityLogin, getAntigravityProviderInfo, logoutProviderTool, submitAntigravityLoginCode, getProcessErrorMessage, normalizeEnabledProviderIds, providerAuthenticationGenerations, providerDetectPromises, providerUpdateCheckPromises, providerUpdaterConfigs, updateProviderTool, waitForProviderAuthentication } from './main/provider-updates.js';
import { cancelProviderLogin, disposeProviderLogins, submitProviderLoginCode } from './main/provider-login.js';
import { activeAgentRuns, killAgentChild, startingAgentRuns, stoppedAgentRuns, trackAgentShutdown, waitForPendingAgentShutdowns } from './main/run-registry.js';
import { disposeActiveProbeProcesses, runShellCommand, spawnInShell, startShellPathSync, waitForPendingProbeShutdowns } from './main/shell-env.js';
import { initDevices, registerDeviceIpc, shutdownDevices } from './main/devices/device-ipc.js';
import { ensureBundledSkills } from './main/skills.js';
import { flushSkillUsage } from './main/skills-usage.js';
import { listMcps, setMcpEnabled } from './main/mcps.js';
import { addOrionMcp, cancelOrionMcpSignIn, listOrionMcps, reconnectOrionMcp, removeOrionMcp, reservedNicknames, resolveOrionMcpServerConnection, updateOrionMcp } from './main/orion-mcps.js';
import { threadDurangoMcp } from './main/durango-mcp.js';
import { createAccountConnectors } from './main/account-connectors.js';
import { listProviderMcps, resolveProviderMcpConnection, shareProviderMcp } from './main/provider-mcps.js';
import { callMcpAppTool, createMcpAppFrame, handleMcpAppFrameRequest, MCP_APP_FRAME_PROTOCOL, readMcpAppResource, revokeMcpAppFrame, revokeMcpAppToolApproval } from './main/mcp-apps.js';
import { addAgentEventListener, sendToAllWindows, setActivityBlobExternalizer, setEventWindowProvider } from './main/events.js';
import { createProviderSignInWatch } from './main/provider-sign-in-watch.js';
import { canUndoTheme, configureThemeStore, deleteTheme, duplicateTheme, flushThemeStore, getTheme, listThemes, recordSceneError, setVideoPoster, videoForPoster, renameTheme, resetThemeValues, setActiveTheme, setThemeSaved, setThemeValues, adoptLegacyThemesAnimate, setThemesAnimate, themeAssetPath, undoTheme } from './main/ui-themes-store.js';
import { isThemeAssetName, isVideoAsset } from './ui-themes.js';
import { setThemeExternalLoaders, setThemeToolsClient, setThemeToolsMetrics } from './main/theme-tools.js';
import { createThreadOpenLinks } from './main/thread-links.js';
import { createBuildOpenLinks } from './main/build-links.js';
import { browserScreenshotsDirectory, getBrowserSession } from './main/browser/security.js';
import {
  disposeBrowserReplAll,
  disposeBrowserReplForThread,
  isChromeBridgeConnected,
  setBrowserManager,
  setBrowserReplWorkerSource,
  setChromeBridge,
} from './main/browser-tools.js';
import { fetchRelayApiJson, fetchRemotePairingProofJson } from './main/remote-api.js';
import { codexThreadUrl } from './shared/codex-thread.js';
import { externalWebUrl, openExternalWebUrl } from './main/linked-navigation.js';
import { rendererCspResponseHeaders } from './renderer-csp.js';
import { canControlRemoteMachines, wakeRelayMachines, configureRemoteControl, fetchRemoteLinkedMedia, fetchRemoteThread, forwardAgentEventToRemote, handleRemoteControlSystemResume, handleRemoteControlSystemSuspend, initRemoteControl, migrateRemoteControlUserId, notifyRemoteAntigravityHealthChanged, notifyRemoteControlAccountChanged, notifyRemoteCommandRendererLost, notifyRemoteWorkspaceChanged, pushSkillToRemote, shutdownRemoteControl, waitForRemoteControlPersistence } from './main/remote-control.js';
import {
  createDurangoWorkspace,
  findDurangoWorkspace,
  inspectDurangoWorkspaceProject,
  listThreadDurangoWorkspaces,
  lookupDurangoWorkspaceTargets,
  workspaceHandoverDestination,
  warmDurangoWorkspaceSpare,
} from './main/durango-workspaces.js';
import { verifyPendingSourceTarget } from './main/source-branches.js';
import { configureMachineTools } from './main/machine-tools.js';
import { bundledCliCommand, bundledCliEntry } from './main/bundled-cli.js';
import { createAntigravityHealthCollector } from './main/remote-antigravity-health.js';
import { setThreadReaderRemoteFetch } from './main/thread-reader.js';
import { configureWorkspaceSync, initWorkspaceSync, notifyAccountChanged as notifyWorkspaceSyncAccountChanged, notifyWorkspaceChanged, resumeWorkspaceSync, shutdownWorkspaceSync, suspendWorkspaceSync, workspaceSyncNow } from './main/workspace-sync.js';
import { disposeSnapShot, registerSnapShotIpc, resolveSnapShotHelper, startSnapShot } from './main/snapshot.js';
import { createComputerManager, setComputerManager } from './main/computer-tools.js';
import { createHelperClient } from './main/computer/helper-client.js';
import { createComputerHud } from './main/computer/hud.js';
import { registerDictation } from './main/dictation.js';
import { registerCompanion } from './main/companion/window.js';
import { createHydrationPreload, createLazyTask, createStartupGate } from './main/startup-gate.js';
import { normalizeDesktopControlSettings } from './main/computer/policy.js';

// The floating HUD and Companion must never receive app broadcasts or
// count as a working project renderer for Dock reopen or agent dispatch.
const getAppWindows = () =>
  BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed() && mainWindowWebContentsIds.has(win.webContents.id));
setEventWindowProvider(() => getAppWindows());
setActivityBlobExternalizer(externalizeActivityHtmlBlobs);
setTurnDiffsDirectory(() => path.join(app.getPath('userData'), 'turn-diffs'));
import { startDurangoWorkspaceWatch, stopAllDurangoWorkspaceServers, stopDurangoWorkspaceWatch } from './main/durango-workspaces.js';
import { registerTerminalManager } from './main/terminal-manager.js';
import { registerAgentTurnIpc } from './main/ipc/agent-turns.js';
import { registerBotsIpc } from './main/ipc/bots-ipc.js';
import { registerCloudIpc } from './main/ipc/cloud-ipc.js';
import { registerDurangoIpc } from './main/ipc/durango-ipc.js';
import { registerFsIpc } from './main/ipc/fs-ipc.js';
import { registerRemoteIpc } from './main/ipc/remote-ipc.js';
import { registerSkillsIpc } from './main/ipc/skills-ipc.js';
import { registerWorkspacesIpc } from './main/ipc/workspaces-ipc.js';

let hasCreatedWindow = false;

installProcessErrorHandlers({
  isReadyToStayAlive: () => hasCreatedWindow,
  onFatal: ({ error, reason }) => {
    if (reason === 'before-ready' && app.isReady() && !process.env.CI) {
      try {
        dialog.showErrorBox(
          `${PRODUCT_DISPLAY_NAME} failed to start`,
          error?.message ?? String(error)
        );
      } catch {}
    }
    // Exit through Electron's quit path so will-quit flushes state, cleans up
    // child processes, and releases the single-instance lock.
    app.quit();
  },
});

// Read when Chromium opens its first cache, so set before the app is ready.
app.commandLine.appendSwitch('disk-cache-size', String(BROWSER_DISK_CACHE_BYTES));

// The internal app name ("Orion") and userData path are pinned by
// ./main/pin-app-identity.js, imported first. The customer-facing name is
// PRODUCT_DISPLAY_NAME ("Durango Code"); menus and the About panel use it
// explicitly because Electron's role-based menu labels follow app.getName().

const hiddenSystemDirectories = new Set(['.git']);
let quitAfterPendingWork = false;
let quitBarrierSatisfied = false;
let appShutdownRequested = false;
let appShutdownReason = null;
let codexAppServerShutdownPromise = null;
const codexGoalOpsByThread = new Map(); // threadId -> Set<{ controller, promise }>
const completedCodexQuestions = createCompletedCodexQuestions();
const disposeCodexGoalOpsForThread = async (threadId) => {
  const operations = [...(codexGoalOpsByThread.get(threadId) ?? [])];
  if (operations.length === 0) return false;
  for (const operation of operations) operation.controller.abort();
  await Promise.allSettled(operations.map((operation) => operation.promise));
  return true;
};
const disposeAllCodexGoalOps = () => {
  const shutdowns = [...codexGoalOpsByThread.keys()].map((threadId) =>
    disposeCodexGoalOpsForThread(threadId)
  );
  if (shutdowns.length > 0) trackAgentShutdown(Promise.all(shutdowns));
};
const titleGenerationsByThread = new Map(); // threadId -> Set<{ controller, promise }>
const disposeTitleGenerationsForThread = async (threadId) => {
  const generations = [...(titleGenerationsByThread.get(threadId) ?? [])];
  if (generations.length === 0) return false;
  for (const generation of generations) generation.controller.abort();
  await Promise.allSettled(generations.map((generation) => generation.promise));
  return true;
};
const disposeAllTitleGenerations = () => {
  const shutdowns = [...titleGenerationsByThread.keys()].map((threadId) =>
    disposeTitleGenerationsForThread(threadId)
  );
  if (shutdowns.length > 0) trackAgentShutdown(Promise.all(shutdowns));
};
const PROVIDER_UPDATE_PROGRESS_OUTPUT_LIMIT = 24_000;
const PROVIDER_UPDATE_PROGRESS_INTERVAL_MS = 100;
let activeProviderUpdate = null;
const providerUpdateOutputTail = (current, chunk) => {
  const combined = `${current || ''}${chunk || ''}`;
  return combined.length > PROVIDER_UPDATE_PROGRESS_OUTPUT_LIMIT
    ? combined.slice(-PROVIDER_UPDATE_PROGRESS_OUTPUT_LIMIT)
    : combined;
};
const cleanProviderUpdateOutput = (value) =>
  String(value || '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '\n');
const providerUpdateProgressMessage = (output, fallback) => {
  const lines = String(output || '')
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) || fallback;
};
const providerUpdatePercent = (output) => {
  const matches = [...String(output || '').matchAll(/(?:^|\s)(100|\d{1,2}(?:\.\d+)?)%/g)];
  if (matches.length === 0) return null;
  const percent = Number(matches.at(-1)?.[1]);
  return Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null;
};
const publishProviderUpdateProgress = (operation, patch) => {
  const progress = {
    ...(operation.lastProgress || {}),
    operationId: operation.id,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  operation.lastProgress = progress;
  sendToAllWindows('providers:updateProgress', progress);
  return progress;
};
const cancelActiveProviderUpdate = (operationId = null) => {
  const operation = activeProviderUpdate;
  if (!operation || (operationId && operation.id !== operationId)) return false;
  if (operation.controller.signal.aborted) return true;
  publishProviderUpdateProgress(operation, {
    status: 'cancelling',
    message: operation.lastProgress?.providerLabel
      ? `Stopping ${operation.lastProgress.providerLabel} update…`
      : 'Stopping provider updates…',
  });
  operation.controller.abort();
  return true;
};
const waitForProviderUpdateShutdown = () =>
  activeProviderUpdate?.promise?.catch(() => {}) ?? Promise.resolve();
let pendingDesktopAuth = null;
let inMemoryAccountSession = null;
let lastPublishedAccountAuthenticated = null;
let storageSaveQueue = Promise.resolve();
let threadsSaveQueue = Promise.resolve();
// The quit-time synchronous threads flush jumps the async save queue; the
// sequence pair lets a stale queued write detect it has been superseded so
// its manifest commit cannot clobber the newer quit-time snapshot. A commit
// already submitted to the fs when the sync flush runs can still land after
// it — the retained sync snapshot lets that writer notice (post-rename seq
// check) and reinstall the newer data, which matters on macOS where the main
// process outlives the window and the clobbered file would persist.
let threadsWriteSeq = 0;
let threadsCommittedSeq = 0;
let threadsSyncSnapshot = null; // { seq, patch } from the latest sync flush
// The store file gets the same treatment: its unload flush writes
// synchronously, so a queued or in-flight async save of an older snapshot
// must neither overwrite it nor survive it.
let storageWriteSeq = 0;
let storageExternalWriteSeq = 0;
let recoveryWriteSeq = 0;
let storageCommittedSeq = 0;
let storageSyncSnapshot = null; // { seq, value } from the latest sync flush
// A BrowserWindow can exist while its renderer is still loading or has
// crashed/reloaded before installing the remote-command subscription. Only a
// renderer that explicitly announces readiness may receive a command.
let remoteCommandRenderer = null;
let remoteCommandRendererCleanup = null;
const remoteCommandRendererWaiters = new Set();

const notifyRemoteCommandRendererReady = () => {
  for (const resolve of [...remoteCommandRendererWaiters]) {
    remoteCommandRendererWaiters.delete(resolve);
    try {
      resolve(true);
    } catch {}
  }
};

const markRemoteCommandRendererReady = (webContents) => {
  if (!webContents || webContents.isDestroyed()) return { ok: false };
  if (remoteCommandRenderer === webContents) {
    notifyRemoteCommandRendererReady();
    return { ok: true };
  }
  remoteCommandRendererCleanup?.();
  remoteCommandRenderer = webContents;
  notifyRemoteCommandRendererReady();
  // Only the window's own page reloading or navigating ends its readiness.
  // `did-start-loading` also fires when a frame inside it loads (a theme's
  // scene, an HTML visual in a thread), which used to leave Durango Code
  // thinking no window was open ("Open a Durango Code window…").
  const onNavigation = (details, _url, isInPlace, isMainFrame) => {
    const mainFrame = details?.isMainFrame ?? isMainFrame;
    const sameDocument = details?.isSameDocument ?? isInPlace;
    if (mainFrame && !sameDocument) clear();
  };
  const clear = () => {
    webContents.removeListener('did-start-navigation', onNavigation);
    webContents.removeListener('render-process-gone', clear);
    webContents.removeListener('destroyed', clear);
    if (remoteCommandRenderer === webContents) {
      remoteCommandRenderer = null;
      notifyRemoteCommandRendererLost();
    }
    if (remoteCommandRendererCleanup === clear) remoteCommandRendererCleanup = null;
  };
  remoteCommandRendererCleanup = clear;
  webContents.on('did-start-navigation', onNavigation);
  webContents.once('render-process-gone', clear);
  webContents.once('destroyed', clear);
  return { ok: true };
};

let ensureRendererInFlight = null;
const ensureRemoteCommandRenderer = ({ timeoutMs = 20_000 } = {}) => {
  if (remoteCommandRenderer && !remoteCommandRenderer.isDestroyed()) return Promise.resolve(true);
  if (appShutdownRequested) return Promise.resolve(false);
  if (ensureRendererInFlight) return ensureRendererInFlight;
  ensureRendererInFlight = (async () => {
    try {
      if (getAppWindows().length === 0) {
        await waitForPendingAgentShutdowns().catch(() => {});
        await threadsSaveQueue.catch(() => {});
        if (appShutdownRequested) return false;
        if (getAppWindows().length === 0) {
          createWindow({ show: false });
        }
      }
      if (remoteCommandRenderer && !remoteCommandRenderer.isDestroyed()) return true;
      return await new Promise((resolve) => {
        let settled = false;
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          remoteCommandRendererWaiters.delete(finish);
          resolve(ok);
        };
        const timer = setTimeout(() => finish(false), Math.max(1_000, timeoutMs));
        timer.unref?.();
        remoteCommandRendererWaiters.add(finish);
        if (remoteCommandRenderer && !remoteCommandRenderer.isDestroyed()) finish(true);
      });
    } catch {
      return false;
    }
  })().finally(() => {
    ensureRendererInFlight = null;
  });
  return ensureRendererInFlight;
};

const dispatchRemoteCommand = (payload) => {
  const target = remoteCommandRenderer;
  if (!target || target.isDestroyed()) {
    remoteCommandRendererCleanup?.();
    return 0;
  }
  try {
    target.send('remote:commandRequest', payload);
    return 1;
  } catch {
    remoteCommandRendererCleanup?.();
    return 0;
  }
};

protocol.registerSchemesAsPrivileged([
  {
    scheme: attachmentProtocol,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
  {
    // Durango Source change-description images (src/main/source-attachments.js).
    scheme: SOURCE_ATTACHMENT_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
    },
  },
  {
    // Isolated MCP Apps v2 frame origin (SEP-1865 / _meta.ui.csp).
    // Strictly standard + secure (NO bypassCSP, NO supportFetchAPI, NO corsEnabled).
    scheme: MCP_APP_FRAME_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
    },
  },
]);

const MAX_CORRUPT_STORE_RECOVERY_ATTEMPTS = 50;
let persistedStoreStateCache = null; // { path: string, state: object | null } | null

const sanitizeStoreValue = (value) => {
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return { raw: value, parsed };
  } catch {}

  let attempts = 0;
  for (let index = value.length - 1; index >= 0 && attempts < MAX_CORRUPT_STORE_RECOVERY_ATTEMPTS; index -= 1) {
    if (value[index] !== '}') continue;
    attempts += 1;
    const candidate = value.slice(0, index + 1);
    try {
      const parsed = JSON.parse(candidate);
      return { raw: candidate, parsed };
    } catch {}
  }

  return null;
};

// The persisted store is the main process's only view of renderer state, and
// the one that survives a crash. Parsed state is cached in memory and
// invalidated on storage:save / storage:saveSync / storage:clear so startup
// and background readers do not re-read and re-parse orion-store.json.
const readPersistedStoreState = async () => {
  const storagePath = getStorageFilePath();
  if (persistedStoreStateCache && persistedStoreStateCache.path === storagePath) {
    return persistedStoreStateCache.state;
  }
  try {
    const sanitized = sanitizeStoreValue(await fs.readFile(storagePath, 'utf-8'));
    if (!sanitized) return null;
    const state = sanitized.parsed?.state ?? null;
    persistedStoreStateCache = { path: storagePath, state };
    return state;
  } catch {
    return null;
  }
};

const base64Url = (value) =>
  Buffer.from(value)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');

const randomBase64Url = (byteLength = 32) => base64Url(crypto.randomBytes(byteLength));

const sha256Base64Url = (value) => base64Url(crypto.createHash('sha256').update(value).digest());

const getDurangoWebUrl = () =>
  // Packaged builds always talk to durango.sh and ignore DURANGO_URL /
  // ORION_WEB_URL overrides so untrusted env vars cannot redirect desktop auth
  // or bearer tokens. Development defaults to the local Durango dev server and
  // honors those overrides.
  resolveDurangoWebUrl({ isPackaged: app.isPackaged, env: process.env });

const remotePairingProofRequest = async (method, body, token, { signal } = {}) => {
  const { response, data } = await fetchRemotePairingProofJson({
    url: new URL('/api/desktop-auth/remote-pairing-proof', getDurangoWebUrl()),
    method,
    token,
    body,
    signal,
  });
  if (!response.ok) {
    throw new Error(
      data?.error ||
        (response.status === 404
          ? 'Durango Cloud does not support secure remote pairing yet.'
          : 'Durango Cloud could not authenticate remote pairing.')
    );
  }
  return data;
};

const createRemotePairingProof = async ({ token, challenge, machineId, signal }) => {
  const data = await remotePairingProofRequest('POST', { challenge, machineId }, token, { signal });
  if (typeof data?.proof !== 'string' || !data.proof) {
    throw new Error('Durango Cloud returned an invalid remote pairing proof.');
  }
  return data.proof;
};

const verifyRemotePairingProof = async ({ proof, challenge, machineId, token, signal }) => {
  try {
    let bearerToken = typeof token === 'string' && token.trim() ? token.trim() : '';
    if (!bearerToken) {
      const session = await readAccountSession().catch(() => null);
      bearerToken = typeof session?.token === 'string' && session.token.trim() ? session.token.trim() : '';
    }
    if (!bearerToken) return null;
    const data = await remotePairingProofRequest('PUT', { proof, challenge, machineId }, bearerToken, { signal });
    return typeof data?.userId === 'string' && data.userId ? data.userId : null;
  } catch {
    return null;
  }
};

// Remote control over the internet. Only reached when the user has switched
// remote control to relay mode; direct mode never calls any of this.
const getOrionRelayUrl = () => {
  const defaultRelayUrl = app.isPackaged ? 'wss://relay.orioncode.xyz' : 'ws://localhost:8787';
  return process.env.ORION_RELAY_URL || defaultRelayUrl;
};

/**
 * Bearer-authed call to the relay APIs on durango.sh. The desktop account
 * token authenticates THESE calls and never leaves this function: what comes
 * back is a short-lived relay ticket, and that is all the relay ever sees.
 */
const relayApiRequest = async (apiPath, body, { signal, method, allowNotFound = false } = {}) => {
  const session = await readAccountSession();
  if (!session?.token) throw new Error('Sign in to your Durango account first.');
  const { response, data } = await fetchRelayApiJson({
    url: new URL(apiPath, getDurangoWebUrl()),
    method,
    token: session.token,
    body,
    signal,
  });
  if (allowNotFound && response.status === 404) return null;
  if (!response.ok) {
    const error = new Error(
      data?.error ||
        (response.status === 404
          ? 'Durango Cloud does not support internet remote control yet.'
          : 'Durango Cloud refused the relay request.')
    );
    error.status = response.status;
    throw error;
  }
  return data;
};

const registerRelayDevice = ({ machineId, name, platform, appVersion, signal }) =>
  relayApiRequest('/api/relay/devices', { machineId, name, platform, appVersion }, { signal });

// Removing a machine that is not registered (or was already removed) is the
// state the user asked for — treat the route's 404 as success rather than
// surfacing an error for an idempotent removal.
const deregisterRelayDevice = ({ machineId, signal }) =>
  relayApiRequest(`/api/relay/devices/${encodeURIComponent(machineId)}`, undefined, {
    method: 'DELETE',
    allowNotFound: true,
    signal,
  });

// This account's machines at the relay, with online status: where a pairing
// code typed on its own is offered (pairWithRemoteHost).
const listRelayDevices = async ({ signal } = {}) => {
  const data = await relayApiRequest('/api/relay/devices', undefined, { method: 'GET', signal });
  return Array.isArray(data?.devices) ? data.devices : [];
};

const mintRelayTicket = async ({ role, machineId, signal }) => {
  const data = await relayApiRequest('/api/relay/ticket', { role, machineId }, { signal });
  if (typeof data?.ticket !== 'string' || !data.ticket) {
    throw new Error('Durango Cloud returned an invalid relay ticket.');
  }
  const relayUrl =
    typeof data?.relayUrl === 'string' && data.relayUrl.trim() ? data.relayUrl.trim() : getOrionRelayUrl();
  try {
    const parsed = new URL(relayUrl);
    const allowedProtocols = app.isPackaged ? ['wss:', 'https:'] : ['ws:', 'wss:', 'http:', 'https:'];
    if (!allowedProtocols.includes(parsed.protocol)) throw new Error();
  } catch {
    throw new Error('Durango Cloud returned an invalid relay address.');
  }
  // A controller ticket also carries the host's registry status (online, last
  // seen, signed out), which explains a failed connection in words.
  return { ticket: data.ticket, relayUrl, ...(data?.host && typeof data.host === 'object' ? { host: data.host } : {}) };
};

const desktopAccountForRenderer = (session) => {
  if (!session?.token || !session?.user) {
    return { authenticated: false, user: null, expiresAt: null };
  }

  return {
    authenticated: true,
    user: session.user,
    expiresAt: session.expiresAt ?? null,
  };
};

// macOS ties keychain ACLs to the app's code signature. In development the app
// runs under the stock Electron binary, whose signature never matches the ACL
// on the "Orion Safe Storage" keychain item, so every safeStorage call triggers
// a login-keychain password prompt. Only use the keychain in packaged builds,
// which are signed with a stable Developer ID.
const canUseSafeStorage = () => app.isPackaged && safeStorage.isEncryptionAvailable();

const encryptAccountToken = (token) => {
  if (!canUseSafeStorage()) {
    return { encrypted: false, value: token };
  }
  return {
    encrypted: true,
    value: safeStorage.encryptString(token).toString('base64'),
  };
};

const decryptAccountToken = (storedToken) => {
  if (!storedToken || typeof storedToken !== 'object') return null;
  if (storedToken.encrypted) {
    // Decrypting in dev would re-trigger the keychain prompt; treat the
    // session as absent and let the user sign in again.
    if (!app.isPackaged) return null;
    return safeStorage.decryptString(Buffer.from(String(storedToken.value || ''), 'base64'));
  }
  return typeof storedToken.value === 'string' ? storedToken.value : null;
};

const readAccountSession = async () => {
  if (inMemoryAccountSession) return inMemoryAccountSession;

  try {
    const raw = await fs.readFile(getAccountSessionFilePath(), 'utf-8');
    const parsed = JSON.parse(raw);
    const token = decryptAccountToken(parsed.token);
    if (!token || !parsed.user) return null;
    const session = {
      token,
      user: parsed.user,
      expiresAt: parsed.expiresAt ?? null,
      createdAt: parsed.createdAt ?? null,
    };
    inMemoryAccountSession = session;
    return session;
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.error('account:load error', error);
    }
    return null;
  }
};

ipcMain.handle('sync:instructions', async (_event, owner, request) => {
  const session = await readAccountSession();
  if (!owner || session?.user?.id !== owner) throw new Error('Account changed');
  const response = await fetch(new URL('/api/sync/instructions', getDurangoWebUrl()), {
    method: 'POST',
    headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(request),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok || (await readAccountSession())?.user?.id !== owner) {
    throw new Error(`Instruction sync unavailable (${response.status})`);
  }
  return response.json();
});

const writeAccountSession = async (session) => {
  if (inMemoryAccountSession?.user?.id !== session?.user?.id) { companion.reset(); cancelDictation(); }
  inMemoryAccountSession = session;

  // In packaged builds, never persist account tokens without OS-backed
  // encryption. Development builds store the token unencrypted to avoid the
  // keychain password prompt on every launch.
  if (app.isPackaged && !safeStorage.isEncryptionAvailable()) {
    return;
  }

  const filePath = getAccountSessionFilePath();
  const payload = {
    token: encryptAccountToken(session.token),
    user: session.user,
    expiresAt: session.expiresAt ?? null,
    createdAt: new Date().toISOString(),
  };
  await writeFileAtomic(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600,
    durable: true,
  });
};

const repositoryCredentials = createRepositoryCredentials({
  readSession: () => readAccountSession(),
  origin: () => getDurangoWebUrl().toString(),
  deviceName: `Durango Code · ${os.hostname()}`.slice(0, 100),
  readStored: async () => {
    try {
      const stored = JSON.parse(await fs.readFile(`${getAccountSessionFilePath()}.repositories`, 'utf8'));
      return { ...stored, token: decryptAccountToken(stored.token) };
    } catch { return null; }
  },
  writeStored: async (credential) => {
    if (app.isPackaged && !canUseSafeStorage()) return;
    const target = `${getAccountSessionFilePath()}.repositories`;
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify({ ...credential, token: encryptAccountToken(credential.token) }), { mode: 0o600 });
      await fs.rename(temporary, target);
    } finally { await fs.rm(temporary, { force: true }); }
  },
  removeStored: () => fs.rm(`${getAccountSessionFilePath()}.repositories`, { force: true }),
});
const readRepositorySession = () => repositoryCredentials.get();
const sourceAttachments = createSourceAttachmentHandler({
  credentials: repositoryCredentials,
  webOrigin: () => getDurangoWebUrl().toString(),
});

// Durango (durango.sh) device key for the chats/memory API (contracts §7–8).
// Stored beside the account session like the repository credential: the key
// is safeStorage-encrypted in packaged builds and never leaves main.
const durangoKeyFilePath = () => `${getAccountSessionFilePath()}.durango`;
// Stable per-install device id sent with each key mint so Durango can tell
// this device's keys apart across re-mints. Not a secret.
let durangoDeviceIdPromise = null;
const getDurangoDeviceId = () => {
  durangoDeviceIdPromise ??= (async () => {
    const target = path.join(app.getPath('userData'), 'orion-device-id');
    try {
      const existing = (await fs.readFile(target, 'utf8')).trim();
      if (/^[0-9a-f-]{36}$/i.test(existing)) return existing;
    } catch {}
    const id = crypto.randomUUID();
    await writeFileAtomic(target, `${id}\n`, { encoding: 'utf8' });
    return id;
  })().catch(() => {
    durangoDeviceIdPromise = null;
    return null;
  });
  return durangoDeviceIdPromise;
};
const durangoCredentials = createDurangoCredentials({
  readSession: () => readAccountSession(),
  webOrigin: () => getDurangoWebUrl().toString(),
  deviceName: os.hostname().slice(0, 80),
  getDeviceId: () => getDurangoDeviceId(),
  isPackaged: () => app.isPackaged,
  readStored: async () => {
    try {
      const stored = JSON.parse(await fs.readFile(durangoKeyFilePath(), 'utf8'));
      const key = decryptAccountToken(stored.key);
      return key ? { ...stored, key } : null;
    } catch { return null; }
  },
  writeStored: async (credential) => {
    // Same rule as account tokens: packaged builds never persist a key
    // without OS-backed encryption (it then lives for this process only).
    if (app.isPackaged && !canUseSafeStorage()) return;
    const target = durangoKeyFilePath();
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify({ ...credential, key: encryptAccountToken(credential.key) }), { mode: 0o600 });
      await fs.rename(temporary, target);
    } finally { await fs.rm(temporary, { force: true }); }
  },
  removeStored: () => fs.rm(durangoKeyFilePath(), { force: true }),
});
// DURANGO_MOCK=1 swaps in fixture data (development, GUI verification, tests).
const durangoMock = process.env.DURANGO_MOCK === '1';
const durangoClient = durangoMock
  ? createMockDurangoClient()
  : createDurangoClient({
      credentials: durangoCredentials,
      readSession: () => readAccountSession(),
      isPackaged: () => app.isPackaged,
      webOrigin: () => getDurangoWebUrl().toString(),
    });
setDurangoToolsClient(durangoClient);
// generate_theme_media makes theme backdrops with Durango inference.
setThemeToolsClient(durangoClient);
// Community themes & T3 Code theme import/export stay lazy so they do not
// inflate cold boot; both main IPC and theme-tools MCP go through these
// loaders so configuration always runs once before first use.
const COMMUNITY_THEME_SLUG_RE = /^[a-z0-9]{10}$/;
const themeInstallLinkSlug = (rawUrl, protocolName) => {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== `${protocolName}:` || url.hostname !== 'theme' || url.pathname !== '/install') return null;
    const slug = url.searchParams.get('slug');
    return typeof slug === 'string' && COMMUNITY_THEME_SLUG_RE.test(slug) ? slug : null;
  } catch {
    return null;
  }
};
// This device's owner key for community themes shared without an account
// (theme-community.js): made on first use, kept in userData. Whoever holds it
// can update or stop sharing those themes; nothing else.
let themeOwnerKeyPromise = null;
const themeOwnerKey = () => {
  themeOwnerKeyPromise ??= (async () => {
    const file = path.join(app.getPath('userData'), 'community-theme-owner.key');
    const existing = (await fs.readFile(file, 'utf8').catch(() => '')).trim();
    if (/^[A-Za-z0-9_-]{32,128}$/.test(existing)) return existing;
    const key = crypto.randomBytes(32).toString('base64url');
    await writeFileAtomic(file, `${key}\n`, { encoding: 'utf8', mode: 0o600, durable: true });
    return key;
  })().catch((error) => {
    themeOwnerKeyPromise = null;
    throw error;
  });
  return themeOwnerKeyPromise;
};
let t3ThemesModulePromise = null;
const loadT3Themes = () => {
  t3ThemesModulePromise ??= import('./main/theme-t3.js')
    .then((mod) => {
      // T3 Code exports embed the backdrop as a JPEG data: URL that fits in its
      // 50,000 characters of CSS: the largest size and quality that fits `maxChars`.
      mod.configureT3Themes({
        picture: (bytes, maxChars) => {
          const image = nativeImage.createFromBuffer(Buffer.from(bytes));
          if (image.isEmpty()) return null;
          const { width } = image.getSize();
          for (const target of [960, 800, 640, 520, 420, 340]) {
            const sized = width > target ? image.resize({ width: target, quality: 'good' }) : image;
            for (const quality of [72, 60, 48, 38]) {
              const url = `data:image/jpeg;base64,${sized.toJPEG(quality).toString('base64')}`;
              if (url.length <= maxChars) return url;
            }
          }
          return null;
        },
      });
      return mod;
    })
    .catch((error) => {
      t3ThemesModulePromise = null;
      throw error;
    });
  return t3ThemesModulePromise;
};
let communityThemesModulePromise = null;
const loadCommunityThemes = () => {
  communityThemesModulePromise ??= Promise.all([
    import('./main/theme-community.js'),
    loadT3Themes(),
  ])
    .then(([mod]) => {
      mod.configureCommunityThemes({
        durangoClient,
        anonymousKey: themeOwnerKey,
        // A ~960px JPEG of the backdrop for the gallery (the original can be many MB).
        thumbnail: (bytes) => {
          const image = nativeImage.createFromBuffer(Buffer.from(bytes));
          if (image.isEmpty()) return null;
          const { width } = image.getSize();
          return (width > 960 ? image.resize({ width: 960, quality: 'good' }) : image).toJPEG(78);
        },
      });
      return mod;
    })
    .catch((error) => {
      communityThemesModulePromise = null;
      throw error;
    });
  return communityThemesModulePromise;
};
setThemeExternalLoaders({ loadCommunityThemes, loadT3Themes });
// fx's own Vercel AI Gateway key, saved from Settings → Providers → fx. Stored
// like the Durango key (safeStorage-encrypted in packaged builds) and only
// handed to fx processes whose route is AI Gateway.
const fxGatewayKeyFilePath = () => path.join(app.getPath('userData'), 'fx-gateway-key.json');
const readFxGatewayApiKey = async () => {
  try {
    return decryptAccountToken(JSON.parse(await fs.readFile(fxGatewayKeyFilePath(), 'utf8')).key) || null;
  } catch {
    return null;
  }
};
const writeFxGatewayApiKey = async (key) => {
  const target = fxGatewayKeyFilePath();
  if (!key) {
    await fs.rm(target, { force: true });
    return;
  }
  if (app.isPackaged && !canUseSafeStorage()) {
    throw new Error('Secure storage is unavailable, so the key cannot be saved.');
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ key: encryptAccountToken(key) }), { mode: 0o600 });
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
};
configureFxProvider({
  webOrigin: () => getDurangoWebUrl().origin,
  coding: {
    session: () => readAccountSession(),
    confirm: (options) => dialog.showMessageBox(options),
    topUp: () => openExternalWebUrl(
      new URL('/?settings=usage&section=buy-credits', getDurangoWebUrl()),
      (target) => shell.openExternal(target)
    ),
  },
  getDurangoCredentials: () => durangoCredentials.get(),
  isDurangoSignedIn: async () => !durangoMock && Boolean(await readAccountSession()),
  readGatewayApiKey: readFxGatewayApiKey,
});
configureBrowserMotorCortex({
  getDurangoCredentials: () => durangoCredentials.get(),
  isDurangoSignedIn: async () => !durangoMock && Boolean(await readAccountSession()),
  readGatewayApiKey: readFxGatewayApiKey,
  playbooksPath: path.join(app.getPath('userData'), 'browser-playbooks.json'),
});
configureComputerMotorCortex({
  getDurangoCredentials: () => durangoCredentials.get(),
  isDurangoSignedIn: async () => !durangoMock && Boolean(await readAccountSession()),
  readGatewayApiKey: readFxGatewayApiKey,
  playbooksPath: path.join(app.getPath('userData'), 'computer-playbooks.json'),
});
setGhostDomainStorePath(path.join(app.getPath('userData'), 'browser-ghost-domains.json'));
configureBrowserCopilotEmitter((channel, payload) => sendToAllWindows(channel, payload));
const durangoProfileMemory = createProfileMemoryCache({ getClient: () => durangoClient });
// MCP servers from the Durango account (durango.sh Settings → Connectors),
// added to runs next to Durango Code's own MCP servers while signed in.
const accountConnectors = createAccountConnectors({
  getClient: () => durangoClient,
  isSignedIn: async () => {
    if (durangoMock) return true;
    const session = await readAccountSession();
    return Boolean(session?.token && (!session.expiresAt || Date.parse(session.expiresAt) > Date.now()));
  },
  getThreadDurangoMcp: durangoMock ? null : (mcps) =>
    threadDurangoMcp(durangoCredentials, mcps),
  reservedNames: reservedNicknames,
});
// Lazily connect an already-signed-in user (startup) or a fresh sign-in, off
// the critical path; tools mint on demand anyway if this fails.
const warmDurangoKey = () => {
  if (durangoMock) return;
  void durangoCredentials.get().then(() => accountConnectors.list({ fresh: false })).catch(() => {});
};
const durangoIpcError = (error) => ({
  ok: false,
  code: error instanceof DurangoError ? error.code : 'network',
  error: error instanceof DurangoError ? error.message : durangoErrorText(error),
});

const clearAccountSession = async ({ preserveRepository = false } = {}) => {
  companion.reset();
  cancelDictation();
  const repositoryClear = preserveRepository ? Promise.resolve() : repositoryCredentials.clear({ revokeRemote: true });
  // The Durango key follows the repository credential: an expired session
  // keeps it (it is unusable while signed out and is revoked with the next
  // session on sign-in); explicit sign-out revokes it with the session that
  // is ending, captured before that session is dropped.
  const durangoClear = preserveRepository
    ? Promise.resolve()
    : durangoCredentials.clear({ revokeRemote: true, session: inMemoryAccountSession });
  durangoProfileMemory.clear();
  accountConnectors.clear();
  sourceAttachments.clear();
  inMemoryAccountSession = null;
  // Authorization ends when sign-out begins, not after the session file has
  // finished being removed. This synchronously closes remote listeners and
  // sessions before any account transition can await filesystem work.
  notifyRemoteControlAccountChanged(null, { reconcile: false });
  // Durango Chat dispatch stops polling the moment sign-out begins.
  dispatchWorker.accountChanged(durangoMock);
  botReplyWorker.accountChanged(durangoMock);
  chatInferenceWorker.accountChanged(durangoMock);
  // The account's bots no longer reply here: nothing of theirs stays running.
  botWarmProcesses.closeAll('signed out');
  botWarmHarnessProcesses.closeAll('signed out');
  localBots.setActive(!durangoMock);
  deployWatcher.accountChanged(false);
  durangoRealtime.accountChanged(false);
  await Promise.all([repositoryClear, durangoClear.catch(() => {})]);
  await fs.rm(getAccountSessionFilePath(), { force: true });
};

const publishAccountState = async (session) => {
  const effectiveSession = session === undefined ? await readAccountSession() : session;
  const account = desktopAccountForRenderer(effectiveSession);
  const wasAuthenticated = lastPublishedAccountAuthenticated;
  for (const window of getAppWindows()) {
    window.webContents.send('account:changed', account);
  }
  // Only real sign-in/out transitions invalidate account-scoped sync state.
  // Startup restoration and OAuth validation refreshes still update renderers
  // without forcing a full workspace backfill.
  if (
    lastPublishedAccountAuthenticated !== null &&
    lastPublishedAccountAuthenticated !== account.authenticated
  ) {
    invalidateAgentModelsCache();
    notifyWorkspaceSyncAccountChanged();
  }
  lastPublishedAccountAuthenticated = account.authenticated;
  // Remote control is gated on the live session: sign-out must stop the
  // listener and drop every connection immediately, sign-in re-arms it.
  notifyRemoteControlAccountChanged(effectiveSession);
  // Same for Durango Chat dispatch (never claims while signed out) and the
  // deploy watcher (never checks or deploys while signed out).
  dispatchWorker.accountChanged(durangoMock || account.authenticated);
  botReplyWorker.accountChanged(durangoMock || account.authenticated);
  chatInferenceWorker.accountChanged(durangoMock || account.authenticated);
  // Signed in or out: the other side's bots reply from now on.
  if (wasAuthenticated !== null && wasAuthenticated !== account.authenticated) {
    botWarmProcesses.closeAll('account changed');
    botWarmHarnessProcesses.closeAll('account changed');
  }
  // Bots on this device while signed out; signing in uploads them to Durango.
  localBots.setActive(!(durangoMock || account.authenticated));
  if (account.authenticated && wasAuthenticated !== true) void syncLocalBotsToDurango();
  deployWatcher.accountChanged(account.authenticated);
  durangoRealtime.accountChanged(!durangoMock && account.authenticated);
  return account;
};

const migrateAccountUserId = async (previousUser, nextUser) => {
  const fromUserId = typeof previousUser?.id === 'string' ? previousUser.id : null;
  const toUserId = typeof nextUser?.id === 'string' ? nextUser.id : null;
  if (!fromUserId || !toUserId || fromUserId === toUserId) return;
  const [remote] = await Promise.allSettled([
    migrateRemoteControlUserId({ fromUserId, toUserId }),
    repositoryCredentials.rebindUser(fromUserId, nextUser),
  ]);
  if (remote.status === 'fulfilled' && remote.value?.error) {
    console.error('account: could not migrate remote-control pairings', remote.value.error);
  }
};

// Coalesce concurrent session checks for the same token (e.g. renderer startup
// + periodic recheck) so they share one request and cannot race on renewal.
let inFlightSessionVerify = null;

const verifyAccountSession = async () => {
  const session = await readAccountSession();
  if (!session?.token) return desktopAccountForRenderer(null);

  if (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) {
    await clearAccountSession({ preserveRepository: true });
    return publishAccountState(null);
  }

  if (inFlightSessionVerify?.token === session.token) {
    return inFlightSessionVerify.promise;
  }

  const run = (async () => {
    try {
      const response = await fetch(new URL('/api/desktop-auth/session', getDurangoWebUrl()), {
        method: 'GET',
        headers: {
          authorization: `Bearer ${session.token}`,
        },
      });

      // Signed out, switched account or renewed meanwhile: this answer is about
      // a session that is no longer current, so it must not clear or overwrite it.
      const currentAfterFetch = await readAccountSession();
      if (currentAfterFetch?.token !== session.token) {
        return desktopAccountForRenderer(currentAfterFetch);
      }

      if (response.status === 401) {
        await clearAccountSession({ preserveRepository: true });
        return publishAccountState(null);
      }

      if (!response.ok) {
        return desktopAccountForRenderer(session);
      }

      const data = await response.json();
      const nextSession = {
        // Durango renews sessions that are a week old (sliding 30 days): keep
        // the fresh token so a machine left running is never signed out by age.
        token: typeof data.token === 'string' && data.token ? data.token : session.token,
        user: data.user ?? session.user,
        expiresAt: data.expiresAt ?? session.expiresAt ?? null,
      };
      // Re-check before mutating pairings or writing the session in case the
      // user signed out or switched accounts while the body was read.
      const currentBeforeMigrate = await readAccountSession();
      if (currentBeforeMigrate?.token !== session.token) {
        return desktopAccountForRenderer(currentBeforeMigrate);
      }
      // Durango identity cutover: the same desktop session (same app user)
      // now reports a different native Clerk id. Rebind pairings and the
      // repository credential to it before anything compares ids, so users
      // neither re-pair machines nor mint a second repository token.
      await migrateAccountUserId(session.user, nextSession.user);
      const currentBeforeWrite = await readAccountSession();
      if (currentBeforeWrite?.token !== session.token) {
        return desktopAccountForRenderer(currentBeforeWrite);
      }
      await writeAccountSession(nextSession);
      void readRepositorySession().catch(() => {});
      warmDurangoKey();
      return publishAccountState(nextSession);
    } catch {
      const current = await readAccountSession().catch(() => session);
      return desktopAccountForRenderer(current?.token === session.token ? session : current);
    }
  })();

  const entry = { token: session.token, promise: run };
  inFlightSessionVerify = entry;
  try {
    return await run;
  } finally {
    if (inFlightSessionVerify === entry) inFlightSessionVerify = null;
  }
};

// Windows open rarely on an always-on machine (remote control, bots), so the
// main process re-checks the session itself; that is also what renews it.
const ACCOUNT_SESSION_RECHECK_MS = 6 * 60 * 60 * 1000;
const recheckAccountSessionIfSignedIn = () =>
  readAccountSession()
    .then((session) => (session?.token ? verifyAccountSession() : null))
    .catch(() => {});
const scheduleAccountSessionRechecks = () => {
  setInterval(() => {
    void recheckAccountSessionIfSignedIn();
  }, ACCOUNT_SESSION_RECHECK_MS).unref?.();
};

const buildDesktopAuthUrl = (state, codeChallenge) => {
  const url = new URL('/desktop/authorize', getDurangoWebUrl());
  url.searchParams.set('state', state);
  url.searchParams.set('redirect_uri', `${appProtocol}://auth/callback`);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('app_version', app.getVersion());
  url.searchParams.set('platform', process.platform);
  return url;
};

const startDesktopAuth = async () => {
  const state = randomBase64Url(24);
  const codeVerifier = randomBase64Url(48);
  const codeChallenge = sha256Base64Url(codeVerifier);
  pendingDesktopAuth = {
    state,
    codeVerifier,
    createdAt: Date.now(),
  };

  const url = buildDesktopAuthUrl(state, codeChallenge);
  await openExternalWebUrl(url, (target) => shell.openExternal(target));
  return { ok: true, url: url.toString() };
};

const isDesktopAuthCallbackUrl = (rawUrl) => {
  try {
    const url = new URL(rawUrl);
    return url.protocol === `${appProtocol}:` && url.hostname === 'auth' && url.pathname === '/callback';
  } catch {
    return false;
  }
};

const exchangeDesktopAuthCode = async ({ code, state, codeVerifier }) => {
  const response = await fetch(new URL('/api/desktop-auth/exchange', getDurangoWebUrl()), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code,
      state,
      codeVerifier,
      appVersion: app.getVersion(),
      platform: process.platform,
    }),
  });

  let data = null;
  try {
    data = await response.json();
  } catch {}

  if (!response.ok) {
    throw new Error(data?.error || 'Could not authorize Durango Code.');
  }

  return data;
};

const handleDesktopAuthCallback = async (rawUrl) => {
  if (!isDesktopAuthCallbackUrl(rawUrl)) return false;

  const callbackUrl = new URL(rawUrl);
  const state = callbackUrl.searchParams.get('state');
  const code = callbackUrl.searchParams.get('code');
  const error = callbackUrl.searchParams.get('error');

  if (error) {
    await publishAccountState(await readAccountSession());
    return true;
  }

  const pending = pendingDesktopAuth;
  pendingDesktopAuth = null;

  if (!pending || !state || pending.state !== state || !code) {
    await publishAccountState(await readAccountSession());
    return true;
  }

  if (Date.now() - pending.createdAt > 10 * 60 * 1000) {
    await publishAccountState(await readAccountSession());
    return true;
  }

  try {
    const session = await exchangeDesktopAuthCode({
      code,
      state,
      codeVerifier: pending.codeVerifier,
    });
    await repositoryCredentials.clear({ revokeRemote: true });
    // A key left over from an expired session is revoked with the new one.
    await durangoCredentials.clear({ revokeRemote: true, session }).catch(() => {});
    durangoProfileMemory.clear();
    accountConnectors.clear();
    sourceAttachments.clear();
    await writeAccountSession(session);
    repositoryCredentials.resume();
    await publishAccountState(session);
    void readRepositorySession().catch(() => {});
    warmDurangoKey();
    void installDurangoGitCredentials();
    const [window] = getAppWindows();
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  } catch (exchangeError) {
    console.error('account:exchange error', exchangeError);
    await publishAccountState(await readAccountSession());
  }

  return true;
};

// The single-instance lock is scoped to userData, and two live instances
// sharing one profile would clobber the store file. Give the dev build its
// own profile so it can run alongside the installed app instead of quitting
// immediately; seed it from the installed app's store on first run.
if (!app.isPackaged) {
  const liveUserData = app.getPath('userData');
  // ORION_DEV_USER_DATA points a dev run at its own profile (for example a
  // copy of a large real one, to measure startup) without touching either.
  const devUserData = process.env.ORION_DEV_USER_DATA
    ? path.resolve(process.env.ORION_DEV_USER_DATA)
    : devUserDataPath(liveUserData);
  try {
    mkdirSync(devUserData, { recursive: true });
    // Seed only a brand-new dev profile — BOTH files absent. An existing dev
    // profile owns its history: copying just the installed profile's threads
    // file into it would graft the installed transcripts over the dev
    // store's embedded threads on hydration (the pre-split migration path),
    // and a surviving dev threads file next to a copied installed store
    // would graft dev transcripts onto unrelated projects/settings. A
    // partial dev profile recovers through the renderer's own hydration
    // fallbacks instead.
    if (
      !existsSync(path.join(devUserData, storageFileName)) &&
      !existsSync(path.join(devUserData, threadsFileName)) &&
      !existsSync(path.join(devUserData, threadsDirectoryName))
    ) {
      for (const fileName of [storageFileName, threadsFileName]) {
        const liveFile = path.join(liveUserData, fileName);
        const devFile = path.join(devUserData, fileName);
        if (!existsSync(devFile) && existsSync(liveFile)) {
          copyFileSync(liveFile, devFile);
        }
      }
      const liveThreadsDirectory = path.join(liveUserData, threadsDirectoryName);
      const devThreadsDirectory = path.join(devUserData, threadsDirectoryName);
      if (!existsSync(devThreadsDirectory) && existsSync(liveThreadsDirectory)) {
        cpSync(liveThreadsDirectory, devThreadsDirectory, { recursive: true });
      }
    }
  } catch (error) {
    console.warn('Could not seed dev profile, starting empty:', error);
  }
  app.setPath('userData', devUserData);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

// After userData is final. A second launch only hands over its arguments and
// exits, so it leaves the running app's log alone.
const diagnosticsLog = createDiagnosticsLog({
  directory: path.join(app.getPath('userData'), 'logs'),
  redact: (text) => redactSecretPatterns(redactSecrets(text)),
});
if (gotSingleInstanceLock) {
  recordConsole(diagnosticsLog);
  recordProcessFailures(diagnosticsLog, app);
  process.on('exit', () => diagnosticsLog.flush());
  // Crash dumps stay in userData/Crashpad: nothing is uploaded, and exported
  // diagnostics leave them out, since a dump holds the process's memory.
  crashReporter.start({ uploadToServer: false });
}
if (!gotSingleInstanceLock) {
  app.quit();
}
quitWithDevLauncher({ app });

// An isolated verification profile must leave the installed app's URL handler alone.
if (app.isPackaged || !process.env.ORION_DEV_USER_DATA) {
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(appProtocol, process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient(appProtocol);
  }
}

// orion://theme/install?slug=<slug> (the Install button on a community theme
// page): kept until the renderer asks (it may not be loaded yet), then it
// shows the install dialog; nothing installs without the user's click.
let pendingThemeInstall = null;
const handleThemeInstallLink = (rawUrl) => {
  const slug = themeInstallLinkSlug(rawUrl, appProtocol);
  if (!slug) return false;
  pendingThemeInstall = slug;
  const [window] = getAppWindows();
  if (window && !window.isDestroyed()) {
    window.webContents.send('themes:installRequest', slug);
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }
  return true;
};

// orion://thread/<id> (a thread link in a bot reply on durango.sh): opens that thread here.
const threadOpenLinks = createThreadOpenLinks({ protocol: appProtocol, getWindow: () => getAppWindows()[0] ?? null });
const buildOpenLinks = createBuildOpenLinks({ protocol: appProtocol, getWindow: () => getAppWindows()[0] ?? null });

app.on('second-instance', (_event, argv) => {
  const callbackUrl = argv.find((arg) => isDesktopAuthCallbackUrl(arg));
  if (callbackUrl) {
    void handleDesktopAuthCallback(callbackUrl);
  }
  const themeLink = argv.find((arg) => themeInstallLinkSlug(arg, appProtocol));
  if (themeLink) handleThemeInstallLink(themeLink);
  const threadLink = argv.find((arg) => arg.startsWith(`${appProtocol}://thread/`));
  if (threadLink) threadOpenLinks.handle(threadLink);
  argv.some((arg) => buildOpenLinks.handle(arg));

  const [window] = getAppWindows();
  if (window) {
    if (window.isMinimized()) window.restore();
    window.focus();
  }
});

app.on('open-url', (event, url) => {
  event.preventDefault();
  if (handleThemeInstallLink(url)) return;
  if (threadOpenLinks.handle(url)) return;
  if (buildOpenLinks.handle(url)) return;
  void handleDesktopAuthCallback(url);
});

const mainWindowWebContentsIds = new Set();
const rendererCspSessions = new WeakSet();

const attachMainWindowCsp = (mainWindow) => {
  const wc = mainWindow.webContents;
  const wcId = wc.id;
  mainWindowWebContentsIds.add(wcId);
  wc.once('destroyed', () => {
    mainWindowWebContentsIds.delete(wcId);
  });
  const winSession = wc.session;
  if (rendererCspSessions.has(winSession)) return;
  rendererCspSessions.add(winSession);
  winSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = rendererCspResponseHeaders(details, {
      isMainWindow: (id) => mainWindowWebContentsIds.has(id),
      devServerUrl: MAIN_WINDOW_VITE_DEV_SERVER_URL || null,
    });
    callback(responseHeaders ? { responseHeaders } : {});
  });
};

const createWindow = ({ show = true } = {}) => {
  // Overlap reading orion-store.json + thread manifest/open-pane transcripts
  // with BrowserWindow creation and renderer JS boot.
  if (!hydrationPreload.hasPending()) {
    void hydrationPreload.start();
  }
  const macWindowChrome =
    process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: 22, y: 22 },
        }
      : {};

  const appIcon = process.platform === 'darwin' ? undefined : getCachedAppIcon();

  // Create the browser window.
  const mainWindow = new BrowserWindow({
    // Linux already has native window chrome. Keep the menu available via Alt.
    ...(process.platform === 'linux' ? { autoHideMenuBar: true } : {}),
    width: 1451,
    height: 907,
    minWidth: 900,
    minHeight: 600,
    show,
    ...(show ? {} : { paintWhenInitiallyHidden: true }),
    title: PRODUCT_DISPLAY_NAME,
    ...(appIcon ? { icon: appIcon } : {}),
    backgroundColor: '#101012',
    ...macWindowChrome,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      // Start at the rebased 100% zoom factor so the first paint matches
      // defaultAppearanceSettings without a post-mount zoom jump.
      zoomFactor: BASE_UI_ZOOM_FACTOR,
      // Electron disables Chromium plugins by default; its built-in PDF
      // viewer needs them in order to render Code-tab PDF iframes.
      plugins: true,
      // Keep background headless bot-dispatch windows responsive while hidden on macOS.
      ...(show ? {} : { backgroundThrottling: false }),
      // Security best practices: nodeIntegration false, contextIsolation true (default)
    },
  });
  hasCreatedWindow = true;

  attachMainWindowCsp(mainWindow);

  // Never let an anchor replace Orion's only renderer document. Markdown
  // links are routed explicitly in the renderer, while this main-process
  // guard safely catches target=_blank and any future unhandled anchors.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const externalUrl = externalWebUrl(url);
    if (externalUrl) {
      void shell.openExternal(externalUrl).catch((error) =>
        console.error('Could not open external window URL', error)
      );
    }
    return { action: 'deny' };
  });
  const currentAppBaseZoomFactor = () => {
    const appearance = migrateAppearanceSettings(persistedStoreStateCache?.state?.appearanceSettings);
    return zoomFactorForUiScale(appearance.uiScale);
  };
  // Cmd/Ctrl+Alt+Shift+0 always returns to the stock look, even when a theme's
  // CSS hides Settings (ui-themes-store.js). On non-macOS (which uses Electron's
  // default menu), intercept Ctrl+0 so Actual Size resets to the rebased 100%.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const isZero = input.code === 'Digit0' || input.code === 'Numpad0';
    if (!isZero) return;
    if (input.alt && input.shift && (input.meta || input.control)) {
      event.preventDefault();
      void setActiveTheme(null).catch(() => {});
      return;
    }
    if (process.platform !== 'darwin' && input.control && !input.meta && !input.alt && !input.shift) {
      event.preventDefault();
      mainWindow.webContents.setZoomFactor(currentAppBaseZoomFactor());
    }
  });
  // show_html visuals (about:srcdoc frames) may never navigate: that would
  // send a request the frame's CSP cannot stop (visual-tools.js).
  guardVisualFrames(mainWindow.webContents, webFrameMain);
  // Spelling suggestions and edit actions on right-click (built on demand).
  attachTextContextMenu(mainWindow, { Menu, clipboard, shell, externalUrl: externalWebUrl });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url === mainWindow.webContents.getURL()) return;
    event.preventDefault();
    const externalUrl = externalWebUrl(url);
    if (externalUrl) {
      void shell.openExternal(externalUrl).catch((error) =>
        console.error('Could not open external navigation URL', error)
      );
    }
  });

  // and load the index.html of the app.
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`));
  }

  // A renderer that dies (crash, OOM, stray signal) would leave a blank window.
  // Recover like closing the window and opening a new one (window-all-closed,
  // then activate): stop the work the dead renderer was following, and let
  // goal pauses and transcript saves land before the new renderer hydrates.
  reloadWhenRendererGone(mainWindow, {
    isShuttingDown: () => appShutdownRequested,
    reload: () => {
      disposeRendererBoundWork();
      void waitForPendingAgentShutdowns()
        .then(() => threadsSaveQueue.catch(() => {}))
        .then(() => {
          if (!mainWindow.isDestroyed() && !appShutdownRequested) mainWindow.webContents.reload();
        });
    },
  });

  recordPageErrors(diagnosticsLog, mainWindow.webContents);

  // DevTools can still be opened manually from the Electron menu when needed.
  browserMainWindow = mainWindow;
  // The window's own focus, for theme motion (themes/motionPolicy.ts): the
  // page's focus also drops when a built-in browser tab takes it, which is
  // still using the app.
  const sendWindowFocus = () => {
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send('app:windowFocus', mainWindow.isFocused());
  };
  mainWindow.on('focus', sendWindowFocus);
  mainWindow.on('blur', sendWindowFocus);
  mainWindow.on('closed', () => {
    if (browserMainWindow === mainWindow) browserMainWindow = null;
    // Close any hidden/active CUA HUD pill when the last main window closes so
    // it never prevents Electron from firing `window-all-closed`.
    if (getAppWindows().length === 0) {
      computerManager.closeHud();
      // An intentionally open Companion keeps window-all-closed from firing.
      if (companion.isVisible()) disposeRendererBoundWork();
    }
  });
  return mainWindow;
};

// -------------------- Built-in browser --------------------
// Tabs are WebContentsViews owned here (main/browser/manager.js); the
// renderer's browser panel positions the visible one, agents drive them
// through the browser_* tools (main/browser-tools.js).
let cachedAppIcon = null;
const getCachedAppIcon = () => {
  cachedAppIcon ??= nativeImage.createFromPath(getAppIconPath());
  return cachedAppIcon;
};
let browserMainWindow = null;
let browserManager = null;
let browserManagerPromise = null;
let browserDisposeGeneration = 0;
let pendingBrowserThreadParents = null;
const getBrowserManagerInstance = async () => {
  if (appShutdownRequested) throw new Error(appShutdownError());
  if (browserManager) return browserManager;
  if (!browserManagerPromise) {
    const generation = browserDisposeGeneration;
    const promise = import('./main/browser/manager.js')
      .then(({ createBrowserManager }) => {
        if (appShutdownRequested || generation !== browserDisposeGeneration) {
          throw new Error(appShutdownRequested ? appShutdownError() : 'Browser manager was disposed.');
        }
        if (!browserManager) {
          const created = createBrowserManager({
            getWindow: () =>
              browserMainWindow && !browserMainWindow.isDestroyed()
                ? browserMainWindow
                : getAppWindows()[0] ?? null,
            emit: (channel, payload) => sendToAllWindows(channel, payload),
          });
          if (pendingBrowserThreadParents) {
            created.userActions.setThreadParents(pendingBrowserThreadParents);
            pendingBrowserThreadParents = null;
          }
          browserManager = created;
          setBrowserManager(browserManager, { screenshotsDirectory: browserScreenshotsDirectory() });
        }
        return browserManager;
      })
      .finally(() => {
        if (browserManagerPromise === promise) browserManagerPromise = null;
      });
    browserManagerPromise = promise;
  }
  return browserManagerPromise;
};
const disposeBrowserManager = ({ forQuit = false } = {}) => {
  browserDisposeGeneration += 1;
  const current = browserManager;
  const pending = browserManagerPromise;
  browserManager = null;
  browserManagerPromise = null;
  if (forQuit) {
    pendingBrowserThreadParents = null;
    setBrowserManager(null);
  } else if (current || pending) {
    setBrowserManager(() => getBrowserManagerInstance(), {
      screenshotsDirectory: browserScreenshotsDirectory(),
    });
  }
  current?.closeAll();
  if (pending) {
    void pending
      .then((mgr) => {
        if (mgr && mgr !== current) mgr.closeAll();
      })
      .catch(() => {});
  }
};
let browserReplWorkerSourcePromise = null;
const loadBrowserReplWorkerSource = () => {
  browserReplWorkerSourcePromise ??= import('./main/browser/repl-worker.cjs?raw')
    .then((mod) => mod.default)
    .catch((error) => {
      browserReplWorkerSourcePromise = null;
      throw error;
    });
  return browserReplWorkerSourcePromise;
};
setBrowserReplWorkerSource(loadBrowserReplWorkerSource);
installDesktopPerfHooks({ ipcMain });
markMainBoot('main-eval');
const handleBrowserIpc = (channel, action) => {
  ipcMain.handle(channel, async (_event, input) => {
    try {
      return await (await getBrowserManagerInstance()).userActions[action](input ?? {});
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  });
};
ipcMain.handle('browser:list', async () => {
  if (!browserManager && !browserManagerPromise) {
    return { tabs: [], visibleTabId: null };
  }
  try {
    return await (await getBrowserManagerInstance()).userActions.list();
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});
handleBrowserIpc('browser:create', 'create');
handleBrowserIpc('browser:navigate', 'navigate');
handleBrowserIpc('browser:back', 'back');
handleBrowserIpc('browser:forward', 'forward');
handleBrowserIpc('browser:reload', 'reload');
handleBrowserIpc('browser:stop', 'stop');
handleBrowserIpc('browser:close', 'close');
handleBrowserIpc('browser:select', 'select');
handleBrowserIpc('browser:setBounds', 'setBounds');
handleBrowserIpc('browser:thumbnail', 'thumbnail');
handleBrowserIpc('browser:takeControl', 'takeControl');
handleBrowserIpc('browser:releaseControl', 'releaseControl');
handleBrowserIpc('browser:adopt', 'adopt');
handleBrowserIpc('browser:revoke', 'revoke');
handleBrowserIpc('browser:answerDialog', 'answerDialog');
handleBrowserIpc('browser:answerDownload', 'answerDownload');
handleBrowserIpc('browser:setOptions', 'setOptions');
ipcMain.handle('browser:closeThreadTabs', async (_event, input) => {
  try {
    if (input?.threadId) {
      disposeBrowserReplForThread(input.threadId);
      if (!input.finished) {
        getBrowserCopilotHub().cancelHandoffsForThread(input.threadId);
      }
    }
    chromeBridge?.closeThreadTabs?.(input ?? {});
    if (!browserManager && !browserManagerPromise) return { ok: true };
    return await (await getBrowserManagerInstance()).userActions.closeThreadTabs(input ?? {});
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});
ipcMain.handle('browser:setThreadParents', async (_event, input) => {
  try {
    const parents = input ?? {};
    chromeBridge?.setThreadParents?.(parents);
    if (!browserManager && !browserManagerPromise) {
      pendingBrowserThreadParents = parents;
      return { ok: true };
    }
    return await (await getBrowserManagerInstance()).userActions.setThreadParents(parents);
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});
handleBrowserIpc('browser:clearData', 'clearData');
ipcMain.handle('browser:setVisible', async (_event, visible) => {
  if (visible !== true && !browserManager && !browserManagerPromise) return { ok: true };
  try {
    return await (await getBrowserManagerInstance()).userActions.setVisible(visible === true);
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});

// -------------------- Durango Chrome Extension Bridge --------------------
let chromeBridge = null;
let chromeBridgeInitPromise = null;
let chromeNativeHostAutoInstallPromise = null;
let lastChromeNativeHostError = null;
let chromeBridgeModulePromise = null;
const loadChromeBridgeModule = () => {
  chromeBridgeModulePromise ??= import('./main/browser/chrome-bridge.js').catch((error) => {
    chromeBridgeModulePromise = null;
    throw error;
  });
  return chromeBridgeModulePromise;
};
let chromeNativeHostSourcePromise = null;
const loadChromeNativeHostSource = () => {
  chromeNativeHostSourcePromise ??= import('./chrome-native-host.cjs?raw')
    .then((mod) => mod.default)
    .catch((error) => {
      chromeNativeHostSourcePromise = null;
      throw error;
    });
  return chromeNativeHostSourcePromise;
};
const getStableChromeExtensionDir = async () => {
  const { chromeExtensionDirectory, resolveStableChromeExtensionDir } = await loadChromeBridgeModule();
  return resolveStableChromeExtensionDir({
    sourceDir: chromeExtensionDirectory({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
    }),
    userDataDir: app.getPath('userData'),
  });
};
const ensureChromeNativeHostAutoInstalled = (bridge) => {
  if (!chromeNativeHostAutoInstallPromise) {
    chromeNativeHostAutoInstallPromise = (async () => {
      try {
        const {
          getChromeExtensionStatusAsync,
          installChromeNativeHost,
          resolveChromeBridgeTokenPath,
          shouldAutoInstallChromeNativeHost,
        } = await loadChromeBridgeModule();
        const userDataDir = app.getPath('userData');
        const initialHostInstalled = app.isPackaged
          ? false
          : (await getChromeExtensionStatusAsync({ userDataDir, bridge, skipExtensionScan: true })).nativeHostInstalled;
        if (
          !shouldAutoInstallChromeNativeHost({
            isPackaged: app.isPackaged,
            env: process.env,
            nativeHostInstalled: initialHostInstalled,
          })
        ) {
          return;
        }
        const tokenPath = resolveChromeBridgeTokenPath({ userDataDir, socketPath: bridge.socketPath });
        const shimSource = await loadChromeNativeHostSource();
        const installed = await installChromeNativeHost({
          userDataDir,
          socketPath: bridge.socketPath,
          tokenPath,
          authToken: bridge.authToken,
          shimSource,
          execPath: process.execPath,
        });
        if (!installed.ok) {
          lastChromeNativeHostError = installed.error ?? 'Could not install the Native Messaging host.';
          console.warn('Could not auto-install Chrome Native Messaging host:', lastChromeNativeHostError);
          return;
        }
        lastChromeNativeHostError = null;
        if (installed.changed) {
          sendToAllWindows('browser:chromeState', bridge.status());
        }
      } catch (error) {
        lastChromeNativeHostError = error?.message ?? String(error);
        console.warn('Could not auto-install Chrome Native Messaging host:', error);
      }
    })();
  }
  return chromeNativeHostAutoInstallPromise;
};
const ensureChromeBridge = async () => {
  if (!chromeBridgeInitPromise) {
    chromeBridgeInitPromise = (async () => {
      const {
        createChromeBridge,
        ensureChromeBridgeAuthToken,
        resolveChromeBridgeSocketPath,
        resolveChromeBridgeTokenPath,
      } = await loadChromeBridgeModule();
      const userDataDir = app.getPath('userData');
      const socketPath = resolveChromeBridgeSocketPath({ userDataDir });
      const tokenPath = resolveChromeBridgeTokenPath({ userDataDir, socketPath });
      const authToken = await ensureChromeBridgeAuthToken(tokenPath);
      chromeBridge = createChromeBridge({
        socketPath,
        authToken,
        emit: (channel, payload) => sendToAllWindows(channel, payload),
      });
      setChromeBridge(chromeBridge);
      await chromeBridge.start().catch((error) => {
        console.error('Failed to start Chrome extension bridge:', error);
      });
      void ensureChromeNativeHostAutoInstalled(chromeBridge);
      return chromeBridge;
    })();
    chromeBridgeInitPromise.catch(() => {
      chromeBridgeInitPromise = null;
    });
  }
  const bridge = await chromeBridgeInitPromise;
  await bridge.start().catch((error) => {
    console.error('Failed to start Chrome extension bridge:', error);
  });
  return bridge;
};
const currentChromeStatus = async () => {
  const { getChromeExtensionStatusAsync } = await loadChromeBridgeModule();
  return getChromeExtensionStatusAsync({
    userDataDir: app.getPath('userData'),
    bridge: chromeBridge,
    extensionDir: await getStableChromeExtensionDir(),
    nativeHostError: lastChromeNativeHostError,
  });
};

ipcMain.handle('browser:chromeStatus', async () => {
  const bridge = await ensureChromeBridge();
  await ensureChromeNativeHostAutoInstalled(bridge);
  return currentChromeStatus();
});
ipcMain.handle('browser:installChromeHost', async () => {
  try {
    const { installChromeNativeHost, resolveChromeBridgeTokenPath } = await loadChromeBridgeModule();
    const userDataDir = app.getPath('userData');
    const bridge = await ensureChromeBridge();
    const tokenPath = resolveChromeBridgeTokenPath({ userDataDir, socketPath: bridge.socketPath });
    const shimSource = await loadChromeNativeHostSource();
    const installed = await installChromeNativeHost({
      userDataDir,
      socketPath: bridge.socketPath,
      tokenPath,
      authToken: bridge.authToken,
      shimSource,
      execPath: process.execPath,
    });
    lastChromeNativeHostError = installed.ok
      ? null
      : installed.error ?? 'Could not install the Native Messaging host.';
    const status = await currentChromeStatus();
    invalidateCodexBrowserIntegrationProbe();
    sendToAllWindows('browser:chromeState', bridge.status());
    if (!installed.ok) {
      return { ok: false, error: lastChromeNativeHostError, status };
    }
    return { ok: true, status };
  } catch (error) {
    lastChromeNativeHostError = error?.message ?? String(error);
    return { ok: false, error: lastChromeNativeHostError };
  }
});
ipcMain.handle('browser:openChromeExtensionFolder', async () => {
  const dir = await getStableChromeExtensionDir();
  if (!existsSync(dir)) {
    return { ok: false, error: `Extension folder not found at ${dir}` };
  }
  // Reveal the folder itself in Finder on macOS so users can drag it directly
  // onto chrome://extensions or drop it into Chrome's Load unpacked picker.
  if (process.platform === 'darwin' && typeof shell.showItemInFolder === 'function') {
    shell.showItemInFolder(dir);
    return { ok: true, path: dir };
  }
  const err = await shell.openPath(dir);
  if (err) return { ok: false, error: err, path: dir };
  return { ok: true, path: dir };
});
ipcMain.handle('browser:listPlaybooks', async (_event, opts = {}) => {
  try {
    const records = await listPlaybooks(opts && typeof opts === 'object' ? opts : {});
    const playbooks = records.map((rec) => ({
      id: rec.id,
      origin: rec.origin,
      name: rec.name,
      slug: rec.slug,
      description: rec.description || '',
      params: Array.isArray(rec.params) ? rec.params : [],
      stepCount: Array.isArray(rec.steps) ? rec.steps.length : 0,
      createdAt: rec.createdAt || '',
      updatedAt: rec.updatedAt || '',
      runCount: Number(rec.runCount) || 0,
      healCount: Number(rec.healCount) || 0,
      lastRunAt: rec.lastRunAt ?? null,
      lastStatus: rec.lastStatus ?? null,
    }));
    return { ok: true, playbooks };
  } catch (error) {
    return { ok: false, playbooks: [], error: error?.message ?? String(error) };
  }
});
ipcMain.handle('browser:deletePlaybook', async (_event, id) => {
  try {
    const deleted = await deletePlaybook(id);
    if (deleted) {
      sendToAllWindows('browser:playbooksChanged', { id: String(id || ''), action: 'deleted' });
    }
    return { ok: true, deleted };
  } catch (error) {
    return { ok: false, deleted: false, error: error?.message ?? String(error) };
  }
});
ipcMain.handle('browser:listGhostDomains', async () => {
  try {
    const domains = await listGhostDomains();
    return { ok: true, domains };
  } catch (error) {
    return { ok: false, domains: [], error: error?.message ?? String(error) };
  }
});
ipcMain.handle('browser:setGhostDomain', async (_event, input = {}) => {
  try {
    const domainInput = typeof input === 'string' ? input : input?.domain;
    const allowed = typeof input === 'object' && input !== null ? input.allowed !== false : true;
    if (allowed) {
      const result = await addGhostDomain(domainInput);
      if (result.ok) {
        sendToAllWindows('browser:ghostDomainsChanged', {
          action: 'added',
          domain: result.domain,
          domains: result.domains,
        });
      }
      return result;
    }
    const result = await removeGhostDomain(domainInput);
    if (result.ok && result.removed) {
      sendToAllWindows('browser:ghostDomainsChanged', {
        action: 'removed',
        domain: result.domain ?? String(domainInput || '').trim().toLowerCase(),
        domains: result.domains,
      });
    }
    return result;
  } catch (error) {
    return { ok: false, domains: [], error: error?.message ?? String(error) };
  }
});
ipcMain.handle('browser:listHandoffs', async () => {
  try {
    return { ok: true, handoffs: getBrowserCopilotHub().listActiveHandoffs() };
  } catch (error) {
    return { ok: false, handoffs: [], error: error?.message ?? String(error) };
  }
});
ipcMain.handle('browser:resolveHandoff', async (_event, input = {}) => {
  try {
    const handoffId = typeof input?.handoffId === 'string' ? input.handoffId : '';
    const action = typeof input?.action === 'string' ? input.action : 'cancel';
    return getBrowserCopilotHub().resolveHandoff(handoffId, action);
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});
ipcMain.handle('browser:listRunTimelines', async (_event, opts = {}) => {
  try {
    const runs = getBrowserCopilotHub().listRuns(opts && typeof opts === 'object' ? opts : {});
    return { ok: true, runs };
  } catch (error) {
    return { ok: false, runs: [], error: error?.message ?? String(error) };
  }
});
ipcMain.handle('browser:promoteRunToPlaybook', async (_event, input = {}) => {
  try {
    const runId = typeof input?.runId === 'string' ? input.runId : '';
    const name = typeof input?.name === 'string' ? input.name : undefined;
    return await getBrowserCopilotHub().promoteRunToPlaybook(runId, { name });
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});

// First-party skills install in the background; only the skills list and
// agent runs (whose CLI reads the skills folder at launch) wait for them.
let ensureBundledSkillsReady = () => Promise.resolve();
// Remote control initializes after the window hydrates (or on first remote IPC).
let ensureRemoteControlReady = () => Promise.resolve();
let startupGate = null;
let remoteAntigravityHealthCollector = null;
let unsubscribeAntigravityPlanTier = null;

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
  markMainBoot('app-ready');
  monitorDesktop();
  // Reinforce the internal app name (helps in some dev launch scenarios). It
  // must stay "Orion": see ./main/app-identity.js.
  app.setName(INTERNAL_APP_NAME);
  // Settings → Themes themes (ui-themes-store.js): agents' theme
  // tools and the renderer share this one store.
  configureThemeStore({
    dir: path.join(app.getPath('userData'), 'themes'),
    send: (snapshot) => sendToAllWindows('themes:changed', snapshot),
  });
  // Load the cached model catalog from disk (no CLI spawns) so the renderer's
  // mount-time agent:listModels answers immediately; background CLI
  // revalidation runs after renderer hydration.
  const agentModelsCacheReady = configureAgentModelsCache(
    path.join(app.getPath('userData'), 'agent-models-cache.json')
  );
  setAntigravityClientVersion(app.getVersion?.());
  onAgentModelsChanged(() => sendToAllWindows('agent:modelsChanged'));
  // Register lazy browser manager factory so the browser subsystem initializes
  // on first IPC/tool use instead of blocking startup.
  setBrowserManager(() => getBrowserManagerInstance(), {
    screenshotsDirectory: browserScreenshotsDirectory(),
  });
  // Register lightweight sync deps before the window opens so renderer
  // hydration IPC (`sync:configure`) never races initialization.
  initWorkspaceSync({
    getWebUrl: () => getDurangoWebUrl(),
    readSession: () => readAccountSession(),
    readStoreState: () => readPersistedStoreState(),
    readThreadsIndex,
    readThreadsByIds,
    readThreadsForSync,
    getSyncLedgerPath: () => getSyncLedgerFilePath(),
    generateSummary: (...args) => generateThreadSummary(...args),
    pushOrionSourceControl: async ({ gitRoot, token, signal }) => {
      const branch = await getCurrentGitBranch(gitRoot);
      if (!branch) throw new Error('Cannot push from a detached HEAD.');
      return await pushOrionSourceControl({ gitRoot, branch, token, signal });
    },
    broadcast: (channel, payload) => sendToAllWindows(channel, payload),
  });

  const startupThemeLink = process.argv.find((arg) => themeInstallLinkSlug(arg, appProtocol));
  if (startupThemeLink) pendingThemeInstall = themeInstallLinkSlug(startupThemeLink, appProtocol);
  const startupThreadLink = process.argv.find((arg) => arg.startsWith(`${appProtocol}://thread/`));
  if (startupThreadLink) threadOpenLinks.handle(startupThreadLink);
  process.argv.some((arg) => buildOpenLinks.handle(arg));

  // Register custom protocols first, then open the main window immediately so
  // first paint never waits on background maintenance, CLI/device setup, or
  // store/account I/O.
  protocol.handle(SOURCE_ATTACHMENT_PROTOCOL, sourceAttachments.handle);
  protocol.handle(MCP_APP_FRAME_PROTOCOL, (request) => handleMcpAppFrameRequest(request));

  protocol.handle(
    attachmentProtocol,
    createAttachmentProtocolHandler({
      getAttachmentDirectoryPath,
      getRemoteAttachmentCacheDir: () => path.join(getAttachmentDirectoryPath(), 'remote'),
      resolveRemoteMedia: async (input) => {
        await ensureRemoteControlReady();
        return fetchRemoteLinkedMedia(input);
      },
    })
  );

  // Lazy single-run tasks: early IPC callers can trigger them on demand before
  // hydration finishes, while the post-hydration gate shares the same promise.
  const bundledSkillsTask = createLazyTask(() => {
    if (appShutdownRequested) return undefined;
    return ensureBundledSkills()
      .then((result) => {
        if (result?.installed?.length || result?.updated?.length || result?.mirrored) {
          return notifySkillChange();
        }
        return undefined;
      })
      .catch((error) => console.error('Could not install bundled agent skills', error));
  });
  ensureBundledSkillsReady = () => bundledSkillsTask.run();

  const remoteControlTask = createLazyTask(async () => {
    if (appShutdownRequested) return undefined;
    // Settle any threads left running on disk by a prior app process before
    // remote control serves listings or transcripts to paired machines.
    await ensureInterruptedThreadsReconciled();
    if (appShutdownRequested) return undefined;
    remoteAntigravityHealthCollector = createAntigravityHealthCollector({
      getStorageThresholdBytes: async () => {
        const state = await readPersistedStoreState().catch(() => null);
        return state?.providerSettings?.antigravity?.options?.antigravityStorageThresholdBytes ?? null;
      },
      onUpdate: (snapshot) => notifyRemoteAntigravityHealthChanged(snapshot),
    });
    unsubscribeAntigravityPlanTier?.();
    unsubscribeAntigravityPlanTier = onCachedAntigravityPlanTierChanged(() => {
      remoteAntigravityHealthCollector?.notifyPlanTierChanged?.();
    });

    const stopRemoteOwnedThreadTurn = async (input) => {
      const targetThreadId =
        typeof input === 'string'
          ? input.trim()
          : typeof input?.threadId === 'string'
            ? input.threadId.trim()
            : '';
      if (!targetThreadId) return false;
      const stopReason =
        typeof input === 'object' && typeof input?.reason === 'string' && input.reason.trim()
          ? input.reason.trim()
          : 'Remote control stopped.';
      let stoppedAny = false;

      for (const starting of startingAgentRuns.values()) {
        if (starting?.threadId !== targetThreadId) continue;
        starting.aborted = true;
        starting.terminateBackground = true;
        starting.abortError = stopReason;
        starting.abortController?.abort(new Error(stopReason));
        stoppedAny = true;
      }

      for (const bridgeSession of mcpBridgeSessions.values()) {
        if (bridgeSession?.threadId !== targetThreadId) continue;
        bridgeSession.turnGeneration = (bridgeSession.turnGeneration ?? 0) + 1;
        if (!bridgeSession.abortController?.signal?.aborted) {
          bridgeSession.abortController?.abort(new Error(stopReason));
        }
        cancelSecretRequests({ owner: bridgeSession });
        stoppedAny = true;
      }

      const tasks = [];

      const claudeSession = claudeSdkSessions.get(targetThreadId);
      if (claudeSession) {
        const claudeRunIds = [
          ...new Set([
            ...(Array.isArray(claudeSession.activeTurns)
              ? claudeSession.activeTurns.map((turn) => turn?.runId).filter(Boolean)
              : []),
            ...(claudeSession.backgroundRunId ? [claudeSession.backgroundRunId] : []),
          ]),
        ];
        stoppedAny = true;
        if (claudeRunIds.length > 0) {
          for (const runId of claudeRunIds) {
            tasks.push(
              interruptClaudeSdkRun(runId, { terminateBackground: true }).catch(() => false)
            );
          }
        } else {
          claudeSession.userInputs?.cancelAll?.();
          tasks.push(disposeClaudeSdkSessionAndWait(targetThreadId).catch(() => false));
        }
      }

      for (const [runId, run] of [...activeAgentRuns.entries()]) {
        if (run?.threadId !== targetThreadId) continue;
        stoppedAny = true;
        stoppedAgentRuns.add(runId);
        activeAgentRuns.delete(runId);
        tasks.push(
          (async () => {
            try {
              await codexSteerableRunDrivers.get(runId)?.dispose?.();
            } catch {}
            codexSteerableRunDrivers.delete(runId);
            fxSteerableRunDrivers.delete(runId);
            if (antigravityRunDrivers.has(runId)) {
              try {
                await cancelAntigravityRun(runId);
              } catch {}
              antigravityRunDrivers.delete(runId);
            }
            const goalDriver = codexGoalRunDrivers.get(runId);
            if (goalDriver) {
              codexGoalRunDrivers.delete(runId);
              try {
                await Promise.race([
                  goalDriver.stopGoalRun(),
                  new Promise((resolve) => setTimeout(resolve, 2000)),
                ]);
              } catch {}
            }
            await killAgentChild(run.child, run.threadId);
          })()
        );
      }

      if (tasks.length > 0) {
        await Promise.allSettled(tasks);
      }
      return stoppedAny;
    };

    return initRemoteControl({
      fleetCli: () => {
        if (!bundledCliEntry()) return null;
        const cli = bundledCliCommand();
        return { argv: [cli.command, ...cli.args], env: cli.env };
      },
      fleetAgent: true,
      fleetActiveThreads: () => activeAgentRuns.size + startingAgentRuns.size,
      fleetAgentState: async id => {
        for (const run of activeAgentRuns.values()) if (run.threadId === id) return 'running';
        for (const run of startingAgentRuns.values()) if (run.threadId === id) return 'running';
        const { entries } = await readThreadsIndex();
        const entry = entries.find(row => (row.shell ?? row).id === id);
        return (entry?.shell ?? entry)?.status;
      },
      readSession: () => readAccountSession(),
      readStoreState: () => readPersistedStoreState(),
      readThreadsIndex,
      readThreadById,
      // Cached-list entry point (same path as agent:listModels without `force`),
      // so a remote `models` request never triggers a CLI re-probe by itself.
      listAgentModels: () => listAgentModelsWithAvailability(),
      getAntigravityHealth: (opts) => remoteAntigravityHealthCollector.getCachedSnapshot(opts),
      broadcast: (channel, payload) => {
        if (channel === 'remote:state') {
          durangoRealtime.updateConsumer('relay', {
            enabled: payload?.connectionMode === 'relay' && canControlRemoteMachines(),
          });
        }
        sendToAllWindows(channel, payload);
      },
      dispatchRendererCommand: (payload) => dispatchRemoteCommand(payload),
      stopTurn: (input) => stopRemoteOwnedThreadTurn(input),
      hasLiveRenderer: () => getAppWindows().length > 0,
      applyRemoteHopRestriction: (threadId, { hopDepth, remoteOriginChain } = {}) => {
        const nextHop = Number.isFinite(Number(hopDepth)) && Number(hopDepth) > 0
          ? Math.floor(Number(hopDepth))
          : 0;
        if (nextHop <= 0) return;
        const incomingChain = Array.isArray(remoteOriginChain)
          ? remoteOriginChain.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
          : [];
        const claudeSession = claudeSdkSessions.get(threadId);
        if (claudeSession) {
          claudeSession.hopDepth = Math.max(Number(claudeSession.hopDepth) || 0, nextHop);
          if (incomingChain.length > 0) {
            claudeSession.remoteOriginChain = [
              ...new Set([...(Array.isArray(claudeSession.remoteOriginChain) ? claudeSession.remoteOriginChain : []), ...incomingChain]),
            ];
          }
        }
        for (const bridgeSession of mcpBridgeSessions.values()) {
          if (bridgeSession?.threadId !== threadId) continue;
          bridgeSession.hopDepth = Math.max(Number(bridgeSession.hopDepth) || 0, nextHop);
          if (incomingChain.length > 0) {
            bridgeSession.remoteOriginChain = [
              ...new Set([...(Array.isArray(bridgeSession.remoteOriginChain) ? bridgeSession.remoteOriginChain : []), ...incomingChain]),
            ];
          }
        }
      },
      // A run a controller follows ended: the renderer saves its threads now
      // (controllers read the finished turn from the saved file).
      flushRendererThreads: () => sendToAllWindows('remote:flushThreads', null),
      // Paired machines may ask this one to clone a Source repository it lacks.
      ...(sourceCheckoutAvailable() ? { checkoutSourceProject: (input) => checkoutSourceProject(input) } : {}),
      createRemotePairingProof,
      verifyRemotePairingProof,
      registerRelayDevice,
      deregisterRelayDevice,
      listRelayDevices,
      mintRelayTicket,
      projectRepoIds,
      getAttachmentDirectoryPath,
      getBrowserScreenshotsDirectory: () => browserScreenshotsDirectory(),
      getDeviceScreenshotsDirectory: () => path.join(app.getPath('userData'), 'devices', 'screenshots'),
      getRemoteAttachmentCacheDir: () => path.join(getAttachmentDirectoryPath(), 'remote'),
      threadGitState: (threadId) => remoteThreadGitState(threadId),
      listAgentQuestions: (threadId) => listAgentQuestions(threadId),
      hasPendingQuestions: (threadId) => listAgentQuestions(threadId).length > 0,
      listSkillsForRemote: (input) => listSkillsForRemote(input),
      setSkillEnabledForRemote: (input) => setSkillEnabledForRemote(input),
      installSkillBundleForRemote: (input) => installSkillBundleForRemote(input),
      inspectDurangoWorkspaceProject: (projectPath) => inspectDurangoWorkspaceProject(projectPath),
      createDurangoWorkspace: (input) => createDurangoWorkspace(input),
      listThreadDurangoWorkspaces: (input) => listThreadDurangoWorkspaces(input),
      findDurangoWorkspace: (input) => findDurangoWorkspace(input),
      workspaceHandoverDestination,
      verifyPendingSourceTarget,
      lookupDurangoWorkspaceTargets: (workspacePath) => lookupDurangoWorkspaceTargets(workspacePath),
      getAppVersion: () => app.getVersion(),
    })
      .then(() => {
        // read_thread reads threads of other machines from them.
        setThreadReaderRemoteFetch(fetchRemoteThread);
      })
      .catch((error) => console.error('Could not start remote control', error));
  });
  ensureRemoteControlReady = () => remoteControlTask.run();
  // Opt-in startup warm-spare seeding (`DURANGO_AUTO_WARM=1`): keeps background
  // disk I/O quiet by default while letting users opt into instant unscoped claims.
  if (process.env.DURANGO_AUTO_WARM === '1') {
    const warmSpareStartupTimer = setTimeout(() => {
      void (async () => {
        try {
          const persisted = (await readPersistedStoreState?.()) ?? {};
          const projects = Array.isArray(persisted.projects) ? persisted.projects : [];
          const selectedId = typeof persisted.selectedProjectId === 'string' ? persisted.selectedProjectId : null;
          const prioritized = [
            ...projects.filter((project) => selectedId && project?.id === selectedId),
            ...projects.filter((project) => !(selectedId && project?.id === selectedId)),
          ];
          const seenPaths = new Set();
          let warmed = 0;
          for (const project of prioritized) {
            if (warmed >= 3) break;
            if (!project?.path || typeof project.path !== 'string') continue;
            if (seenPaths.has(project.path)) continue;
            seenPaths.add(project.path);
            const res = await warmDurangoWorkspaceSpare({ projectPath: project.path }).catch(() => null);
            if (res?.unsupported) break;
            if (res?.ok) warmed += 1;
          }
        } catch {}
      })();
    }, 15_000);
    warmSpareStartupTimer.unref?.();
  }
  // Agents reach the user's other machines through it (machine-tools.js).
  configureMachineTools({
    ready: () => ensureRemoteControlReady(),
    resolveCallerProject: ({ machineId, projectPath }) => resolveCallerProjectOnMachine({ machineId, projectPath }),
  });
  addAgentEventListener((event) => forwardAgentEventToRemote(event));

  // Gate non-critical background initialization on renderer hydration (with a
  // 1.5 s fallback timeout) so login shells, CLI installs, device discovery,
  // and watchers do not contend with Chromium boot and initial hydration.
  const runDeferredStartup = () => {
    if (appShutdownRequested) return;
    markMainBoot('deferred-startup');

    void ensureBundledSkillsReady();
    void ensureRemoteControlReady();
    void ensureChromeBridge();
    if (process.platform === 'darwin') companion.start();

    // Secret files (request_secret) expire after 24 hours: swept now (left
    // over from earlier runs) and hourly while the app runs.
    startSecretFileSweeps();
    startShellPathSync();
    startLegacyMcpCleanup();
    setTimeout(() => {
      void sweepOrphanAntigravityTempSessions().catch(() => {});
    }, 4000).unref?.();
    // Well after startup: it walks the browser's cache folder.
    setTimeout(() => {
      void removeLegacyThreadsTempFiles(app.getPath('userData')).catch(() => {});
      void trimBrowserCodeCache(getBrowserSession()).catch(() => {});
      void trimTurnDiffs().catch(() => {});
    }, 60_000).unref?.();
    void initDevices().catch((error) => console.error('Device setup failed:', error));
    void installBundledCli();
    void installDurangoGitCredentials();
    startDurangoWorkspaceWatch((payload) => sendToAllWindows('durangoWorkspace:changed', payload));

    // Revalidate the model catalog in the background; windows refetch whenever
    // a refresh changes the list.
    void agentModelsCacheReady.then(() => getAgentModels().catch(() => {}));

    // A sign-in changed in a terminal (another account, or signed out) shows up
    // when the user comes back to the window or edits a watched auth/config file:
    // refresh that provider's models, plan tier and status as if it had signed in here.
    providerSignInWatch = createProviderSignInWatch({
      onChange: (providerIds) => {
        companion.providerChanged(providerIds);
        if (providerIds.includes('antigravity')) {
          clearCachedAntigravityAcpInfo({ keepAuthCapabilities: true });
          clearDiscoveredProviderModels('antigravity');
          void antigravitySessionManager.disposeAll();
        }
        if (providerIds.includes('grok')) {
          clearDiscoveredProviderModels('grok');
          void grokSessionManager.disposeAll();
        }
        if (providerIds.includes('codex')) {
          clearDiscoveredProviderModels('codex');
          void codexAppServerManager.recycle();
        }
        if (providerIds.includes('claude')) {
          invalidateClaudeBinaryCache();
        }
        invalidateAgentModelsCache();
        clearProviderUsageLimitsCache(providerIds);
        getAgentModels({ fresh: true, refreshClaude: providerIds.includes('claude') }).catch(() => {});
        for (const providerId of providerIds) sendToAllWindows('providers:authenticated', { providerId });
      },
    });
    void providerSignInWatch.check();
    void providerSignInWatch.start();

    // Seed workspace sync, Durango dispatch, and deploy watcher from the
    // cached persisted store state (single disk read shared across consumers).
    void Promise.all([readPersistedStoreState(), isDispatchSignedIn()])
      .then(async ([state, signedIn]) => {
        // Same consent reconciliation as the renderer store (both sharing and code
        // sync are opt-in and off by default since consent v2). Skip if the
        // renderer already pushed live settings via sync:configure.
        if (workspaceSyncConfigureSeq === 0 && state?.workspaceSyncSettings) {
          configureWorkspaceSync({
            ...migrateWorkspaceSyncSettings(state.workspaceSyncSettings),
            summaries: localSummaryModel(state.workSummarySettings),
          });
        }
        if (getDispatchConfigureSeq() === 0 && state?.durangoSettings) {
          await configureDurango({
            dispatch: state.durangoSettings.dispatch,
            deployWatcher: state.durangoSettings.deployWatcher,
            bots: state.durangoSettings.bots,
            chatInference: state.durangoSettings.chatInference,
            projects: state.projects,
          });
        }
        dispatchWorker.accountChanged(signedIn);
        botReplyWorker.accountChanged(signedIn);
        chatInferenceWorker.accountChanged(signedIn);
        localBots.setActive(!signedIn);
        // A sync that failed last time is retried at start.
        if (signedIn) void syncLocalBotsToDurango();
        deployWatcher.accountChanged(signedIn && !durangoMock);
        durangoRealtime.accountChanged(signedIn && !durangoMock);
      })
      .catch((error) => console.error('Could not start Durango Chat dispatch', error));

    if (getRemoteControlConfigureSeq() === 0) {
      void ensureRemoteControlReady()
        .then(() => (getRemoteControlConfigureSeq() === 0 ? readPersistedStoreState() : null))
        .then((state) => {
          if (getRemoteControlConfigureSeq() !== 0 || !state?.remoteControlSettings) return undefined;
          return configureRemoteControl({
            ...state.remoteControlSettings,
            // Mirror the store's hydration lift (src/store.ts persist merge):
            // the UI has no separate allow-incoming toggle anymore, and this
            // startup path reads the raw persisted JSON before the renderer
            // has hydrated and reconfigured.
            allowIncoming:
              state.remoteControlSettings.enabled === true ||
              state.remoteControlSettings.allowIncoming === true,
          });
        })
        .catch((error) => {
          console.error('Could not restore remote control settings', error);
        });
    }

    void startSnapShot().catch((error) => console.error('Could not start SnapShot', error));
    void loadDesktopControlSettingsFromDisk().catch((error) =>
      console.error('Could not restore Desktop Control settings', error)
    );

    void ensureRemoteControlReady().then(async () => {
      const startupAuthUrl = process.argv.find((arg) => isDesktopAuthCallbackUrl(arg));
      if (startupAuthUrl) {
        void handleDesktopAuthCallback(startupAuthUrl);
      } else {
        void publishAccountState(await readAccountSession());
      }
    });

    scheduleAppUpdateChecks();
    scheduleAccountSessionRechecks();
  };

  startupGate = createStartupGate({
    onRelease: () => {
      setImmediate(runDeferredStartup);
    },
  });

  // Lightweight event listeners registered once at startup (no I/O).
  app.on('browser-window-focus', () => {
    void providerSignInWatch?.check();
  });
  powerMonitor.on('suspend', () => {
    dispatchWorker.suspend();
    botReplyWorker.suspend();
    chatInferenceWorker.suspend();
    // Connections die over sleep, and timers stop: no warm process outlives it.
    botWarmProcesses.closeAll('the computer went to sleep');
    botWarmHarnessProcesses.closeAll('the computer went to sleep');
    deployWatcher.suspend();
    durangoRealtime.suspend();
    suspendWorkspaceSync();
    setOpenFileWatchersSuspended(true);
    handleRemoteControlSystemSuspend();
  });
  powerMonitor.on('resume', () => {
    dispatchWorker.resume();
    botReplyWorker.resume();
    chatInferenceWorker.resume();
    deployWatcher.resume();
    durangoRealtime.resume();
    resumeWorkspaceSync();
    setOpenFileWatchersSuspended(false);
    handleRemoteControlSystemResume();
    // A machine that slept for days/weeks may be close to session expiry on
    // wake; verify/renew right away instead of waiting for the 6h interval.
    void recheckAccountSessionIfSignedIn();
  });

  // Open the window as early as possible right after protocol registration.
  createWindow();
  markMainBoot('window-created');
  startupGate.startFallbackTimer();

  if (process.platform === 'darwin') {
    app.setAboutPanelOptions({
      applicationName: PRODUCT_DISPLAY_NAME,
      applicationVersion: app.getVersion(),
      copyright: '© Complexia',
    });
    // Electron's default menu labels its app-menu items from app.getName(),
    // which stays the internal "Orion" (see ./main/app-identity.js). Mirror
    // the default menu with explicit customer-facing labels instead.
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: PRODUCT_DISPLAY_NAME,
          submenu: [
            { role: 'about', label: `About ${PRODUCT_DISPLAY_NAME}` },
            { type: 'separator' },
            {
              label: 'Use Stock Theme',
              accelerator: 'CmdOrCtrl+Alt+Shift+0',
              click: () => void setActiveTheme(null).catch(() => {}),
            },
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide', label: `Hide ${PRODUCT_DISPLAY_NAME}` },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit', label: `Quit ${PRODUCT_DISPLAY_NAME}` },
          ],
        },
        { role: 'fileMenu' },
        { role: 'editMenu' },
        {
          label: 'View',
          submenu: [
            { label: 'Toggle Companion', click: () => companion.toggle() },
            { type: 'separator' },
            { role: 'reload' },
            { role: 'forceReload' },
            { role: 'toggleDevTools' },
            { type: 'separator' },
            {
              label: 'Actual Size',
              accelerator: 'CmdOrCtrl+0',
              click: (_item, focusedWindow) => {
                const focused = webContents.getFocusedWebContents() ?? focusedWindow?.webContents;
                if (!focused || focused.isDestroyed()) return;
                const owner = BrowserWindow.fromWebContents(focused);
                if (owner && owner.webContents === focused) {
                  const appearance = migrateAppearanceSettings(persistedStoreStateCache?.state?.appearanceSettings);
                  focused.setZoomFactor(zoomFactorForUiScale(appearance.uiScale));
                } else {
                  focused.setZoomLevel(0);
                }
              },
            },
            { role: 'zoomIn' },
            { role: 'zoomOut' },
            { type: 'separator' },
            { role: 'togglefullscreen' },
          ],
        },
        { role: 'windowMenu' },
        { role: 'help', submenu: [] },
      ])
    );
    if (!app.isPackaged) {
      const dockIcon = getCachedAppIcon();
      if (!dockIcon.isEmpty()) {
        app.dock.setIcon(dockIcon);
      }
    }
  }

  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  app.on('activate', () => {
    // A quit may be briefly draining agent persistence after the old window
    // closes. Do not recreate an interactive renderer that can only reject
    // new turns while the process is committed to exiting.
    if (appShutdownRequested || companion.isOpening()) return;
    if (getAppWindows().length === 0) {
      // Closing the previous window can still be pausing a live /goal and
      // patching that state into the separately persisted transcripts. Do not
      // let a quickly reopened renderer hydrate the older active snapshot and
      // enqueue a newer save that overwrites the pause.
      void waitForPendingAgentShutdowns()
        .then(() => threadsSaveQueue.catch(() => {}))
        .then(() => {
          if (getAppWindows().length === 0) createWindow();
        });
    } else {
      // If only a hidden background bot-dispatch window exists, reveal it instead of spawning a duplicate.
      const windows = getAppWindows();
      if (windows.every((win) => !win.isVisible())) {
        windows[0].show();
        windows[0].focus();
      }
    }
  });
}).catch((error) => {
  console.error('Fatal error during app startup:', error);
  if (getAppWindows().length === 0) {
    if (app.isReady() && !process.env.CI) {
      try {
        dialog.showErrorBox(
          `${PRODUCT_DISPLAY_NAME} failed to start`,
          error?.message ?? String(error)
        );
      } catch {}
    }
    app.quit();
  }
});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
// Quit waits for tracked provider termination (including forced escalation)
// plus any /goal pause requested by a reap, so neither can be cut off by main
// process exit.

// A shutdown-time goal pause lands after the renderer (and its unload thread
// flush) is gone: the persisted thread still says goal.status 'active', so a
// relaunch would show an Active goal with no live run and offer Pause
// instead of Resume. Patch the persisted transcripts directly; serialized on
// the threads save queue with a fresh sequence so it cannot fight other
// writers.
const patchPersistedGoalPause = (threadIds) => {
  if (threadIds.length === 0) return;
  hydrationPreload.invalidate();
  const seq = ++threadsWriteSeq;
  threadsSaveQueue = threadsSaveQueue
    .catch(() => {})
    .then(async () => {
      const threads = await readThreadsByIds(threadIds);
      const changed = [];
      for (const thread of threads) {
        if (thread?.goal?.status === 'active') {
          thread.goal.status = 'paused';
          thread.goal.updatedAt = Date.now();
          changed.push(thread);
        }
      }
      if (changed.length === 0 || seq <= threadsCommittedSeq) return;
      await writeThreadsPatch({ version: 2, upserts: changed });
      threadsCommittedSeq = Math.max(threadsCommittedSeq, seq);
    });
};

const reapActiveAgentRuns = () => {
  completedCodexQuestions.clear();
  // A run can still be awaiting model/PATH/git setup and therefore have no
  // child or Claude turn to reap yet. Leave its startup entry in place for
  // the handler's post-await guard, but make that guard terminal: on macOS
  // the main process survives the last window and must not launch invisible
  // work after its renderer has gone away.
  for (const starting of startingAgentRuns.values()) {
    starting.aborted = true;
    starting.abortController?.abort(new Error('Agent startup was cancelled.'));
    starting.terminateBackground = true;
  }
  const shutdowns = [];
  const goalThreadIds = [];
  for (const [runId, run] of activeAgentRuns) {
    // Mark the kill as intentional BEFORE it lands: a resumed one-shot run
    // that dies with no output otherwise satisfies the resume-failure
    // fallback in its close handler, which would startAttempt(null) a fresh
    // invisible agent process after the renderer is gone.
    stoppedAgentRuns.add(runId);
    const goalDriver = codexGoalRunDrivers.get(runId);
    if (goalDriver) {
      codexGoalRunDrivers.delete(runId);
      goalThreadIds.push(run.threadId);
      // Mirror agent:stopTurn: ask the app-server to record the pause before
      // the process goes down — a raw kill leaves codex's goal DB claiming
      // an active goal that nothing is pursuing. Capped so teardown can't
      // hang on a wedged app-server.
      shutdowns.push(
        Promise.race([
          (async () => {
            try {
              await goalDriver.stopGoalRun();
            } catch {}
          })(),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]).then(() => killAgentChild(run.child))
      );
    } else {
      const driver = codexSteerableRunDrivers.get(runId);
      codexSteerableRunDrivers.delete(runId);
      const agyDriver = antigravityRunDrivers.get(runId);
      antigravityRunDrivers.delete(runId);
      shutdowns.push(
        (async () => {
          await driver?.dispose?.();
          if (agyDriver) {
            await agyDriver.closeSession?.().catch(() => {});
            agyDriver.dispose?.();
          }
          await killAgentChild(run.child);
        })()
      );
    }
  }
  activeAgentRuns.clear();
  if (shutdowns.length > 0) {
    trackAgentShutdown(
      Promise.all(shutdowns)
        .then(() => {
          if (goalThreadIds.length === 0) return undefined;
          // Reflect goal pauses in the persisted threads too, and hold the
          // quit barrier open until they are on disk.
          patchPersistedGoalPause(goalThreadIds);
          return threadsSaveQueue.catch(() => {});
        })
    );
  }
};

// Work only a live renderer can follow. Once the renderer is gone (window
// closed, or its process died and the window reloads), tear it down so its
// output is not sent to destroyed webContents and background agents cannot
// keep working invisibly: a fresh renderer cannot reattach to these runs.
const disposeRendererBoundWork = () => {
  computerManager.abortActiveRuns('Application window closed.');
  disposeBrowserManager();
  unwatchUserActions();
  cancelPendingSubagentRequests();
  disposeAllClaudeSdkSessions();
  disposeAllTerminalSessions();
  disposeAllCodexGoalOps();
  disposeAllTitleGenerations();
  reapActiveAgentRuns();
};

app.on('window-all-closed', () => {
  // On macOS the main process remains alive after the last window closes.
  disposeRendererBoundWork();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

let providerSignInWatch = null;

// Persistent claude sessions outlive individual turns; kill their CLI
// processes (and any background subagents inside them) when Orion exits.
const disposeForQuit = (reason = 'quit') => {
  appShutdownRequested = true;
  appShutdownReason ??= reason;
  startupGate?.dispose?.();
  providerSignInWatch?.close?.();
  providerSignInWatch = null;
  disposeBrowserManager({ forQuit: true });
  unwatchUserActions();
  cancelPendingSubagentRequests();
  disposeAllClaudeSdkSessions();
  disposeAllTerminalSessions();
  disposeAllCodexGoalOps();
  disposeAllTitleGenerations();
  cancelActiveProviderUpdate();
  disposeAntigravityLogin();
  disposeProviderLogins();
  void disposeActiveProbeProcesses();
  stopAllDurangoWorkspaceServers();
  stopDurangoWorkspaceWatch();
  // Ends agent-device sessions and stops its daemon; simulators keep running.
  // Idempotent and bounded; waitForPendingQuitWork awaits the same promise.
  void shutdownDevices();
  reapActiveAgentRuns();
  trackAgentShutdown(antigravitySessionManager.shutdown());
  trackAgentShutdown(grokSessionManager.shutdown());
  void chromeBridge?.close();
  void closeMcpBridge();
  if (!codexAppServerShutdownPromise) {
    // Goal runs must record their pause through the shared server before it
    // exits. Once all per-run connections are reaped, stop the server itself.
    // This server owns no Orion persistence, so do not put its process reap in
    // the global quit barrier: a wedged helper must not leave a live renderer
    // permanently rejecting every follow-up as if an update were installing.
    codexAppServerShutdownPromise = waitForPendingAgentShutdowns().then(() =>
      codexAppServerManager.shutdown()
    );
  }
};

// Resolves once active children have exited (including the SIGKILL fallback),
// any /goal pauses are recorded, and the latest transcript queue has settled.
// Waiting for the queue after agent shutdown matters: shutdown can enqueue a
// goal-pause persistence write of its own.
const waitForPendingQuitWork = () =>
  Promise.all([
    waitForPendingAgentShutdowns(),
    waitForPendingProbeShutdowns(),
    waitForProviderUpdateShutdown(),
    waitForRemoteControlPersistence(),
    // agent-device sessions and daemon (bounded; never rejects).
    shutdownDevices(),
  ])
    .then(() =>
      Promise.all([
        storageSaveQueue.catch(() => {}),
        threadsSaveQueue.catch(() => {}),
        flushPendingLiveBlobsAsync().catch(() => {}),
        flushThemeStore().catch(() => {}),
        diagnosticsLog.flushAsync().catch(() => {}),
      ])
    );

const appShutdownError = () =>
  appShutdownReason === 'update'
    ? 'Durango Code is restarting to install an update.'
    : 'Durango Code is shutting down.';

let stopSkillsWatcherRef = () => {};

// Wait until editor beforeunload has accepted the quit before tearing down services.
app.on('will-quit', () => {
  void botReplyWorker.notifyOffline('quit');
  void chatInferenceWorker.notifyOffline();
  getBrowserCopilotHub().cancelAllHandoffs();
  void disposeBrowserReplAll();
  disposeAntigravityLogin();
  disposeProviderLogins();
  void disposeActiveProbeProcesses();
  stopDurangoWorkspaceWatch();
  stopSkillsWatcherRef();
  void flushSkillUsage();
});

app.on('will-quit', (event) => {
  companion.dispose();
  disposeSnapShot();
  computerManager.dispose();
  shutdownWorkspaceSync();
  unsubscribeAntigravityPlanTier?.();
  unsubscribeAntigravityPlanTier = null;
  remoteAntigravityHealthCollector?.dispose?.();
  shutdownRemoteControl();
  dispatchWorker.stop();
  botReplyWorker.stop();
  chatInferenceWorker.stop();
  void localBots.stop();
  botWarmProcesses.closeAll();
  botWarmHarnessProcesses.closeAll();
  deployWatcher.stop();
  durangoRealtime.stop();
  disposeForQuit();
  if (quitBarrierSatisfied) return;

  // Hold quit open until the pending work above has landed.
  event.preventDefault();
  if (!quitAfterPendingWork) {
    quitAfterPendingWork = true;
    void waitForPendingQuitWork().finally(() => {
      quitAfterPendingWork = false;
      quitBarrierSatisfied = true;
      // With only an idle panel left, the barrier can resolve inside the
      // original will-quit event. Electron ignores a reentrant quit there.
      setImmediate(() => app.quit());
    });
  }
});

// The updater installs by quitting the app, and the barrier above answers that
// quit with preventDefault() — which cancels the terminate Squirrel is waiting
// on. Drain the same work up front so the installing quit runs straight
// through instead of being held (and possibly dropped).
const settleQuitBarrierForUpdate = async () => {
  if (quitBarrierSatisfied) return;
  // Stop remote lifecycle work before taking the persistence-queue snapshot.
  // Otherwise a pairing/revoke could start after this pre-drain and be skipped
  // when will-quit sees the already-satisfied updater barrier.
  companion.dispose();
  disposeSnapShot();
  computerManager.dispose();
  shutdownWorkspaceSync();
  unsubscribeAntigravityPlanTier?.();
  unsubscribeAntigravityPlanTier = null;
  remoteAntigravityHealthCollector?.dispose?.();
  shutdownRemoteControl();
  dispatchWorker.stop();
  botReplyWorker.stop();
  chatInferenceWorker.stop();
  void localBots.stop();
  botWarmProcesses.closeAll();
  botWarmHarnessProcesses.closeAll();
  deployWatcher.stop();
  durangoRealtime.stop();
  disposeForQuit('update');
  // If a quit is already draining this same work, waiting on it here settles at
  // the same time; either way the barrier is open once the work has landed.
  await waitForPendingQuitWork().catch(() => {});
  quitBarrierSatisfied = true;
};

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and import them here.

// -------------------- IPC Handlers --------------------

// Settings → Themes (ui-themes-store.js). Each change broadcasts
// 'themes:changed' with the full list, so these only return for errors.
const themeIpc = (channel, run) =>
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return { ok: true, value: await run(...args) };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  });
themeIpc('themes:list', () => listThemes());
themeIpc('themes:setActive', (id) => setActiveTheme(typeof id === 'string' ? id : null));
themeIpc('themes:setSaved', (id, saved) => setThemeSaved(String(id), saved === true));
themeIpc('themes:rename', (id, name) => renameTheme(String(id), String(name ?? '')));
themeIpc('themes:duplicate', (id) => duplicateTheme(String(id)));
themeIpc('themes:delete', (id) => deleteTheme(String(id)));
themeIpc('themes:undo', (id) => undoTheme(String(id)));
themeIpc('themes:canUndo', (id) => canUndoTheme(String(id)));
themeIpc('themes:setValues', (id, values) => setThemeValues(String(id), values && typeof values === 'object' ? values : {}));
themeIpc('themes:resetValues', (id) => resetThemeValues(String(id)));
themeIpc('themes:setAnimate', (animate) => setThemesAnimate(animate !== false));
themeIpc('themes:adoptLegacyAnimate', (animate) => adoptLegacyThemesAnimate(animate !== false));
themeIpc('themes:frost', (id, asset, width, saturate) => makeThemeFrost(String(id), String(asset), Number(width), Number(saturate)));

// Static frost for an image backdrop (ThemeLayer useStaticFrost): a small copy
// of the picture that the renderer stretches behind each panel, so frosted
// panels need no live backdrop-filter. Made once per size and kept with the
// theme's files.
const makeThemeFrost = async (id, asset, width, saturate) => {
  if (!isThemeAssetName(asset) || isVideoAsset(asset)) return null;
  const source = themeAssetPath(id, asset);
  const size = Math.max(16, Math.min(320, Math.round(Number.isFinite(width) ? width : 96)));
  const amount = Math.max(0, Math.min(3, Number.isFinite(saturate) ? saturate : 1));
  const name = `frost-${size}-s${Math.round(amount * 100)}-${asset.replace(/\.[a-z0-9]+$/i, '')}.jpg`;
  const target = isThemeAssetName(name) ? themeAssetPath(id, name) : null;
  if (!source || !target) return null;
  try {
    await fs.access(target);
    return name;
  } catch {}
  const image = nativeImage.createFromPath(source);
  if (image.isEmpty()) return null;
  // Two steps down stays smooth where one big step would alias.
  let small = image.resize({ width: size * 4, quality: 'best' }).resize({ width: size, quality: 'best' });
  if (Math.abs(amount - 1) > 0.005) small = saturateImage(small, amount);
  await fs.writeFile(target, small.toJPEG(85));
  return name;
};

// CSS saturate() (Filter Effects matrix) on a small BGRA bitmap, the way the
// backdrop's own filter and the live panel blur's saturate(1.15) tint it.
const saturateImage = (image, s) => {
  const size = image.getSize();
  const pixels = Buffer.from(image.toBitmap());
  for (let index = 0; index + 3 < pixels.length; index += 4) {
    const b = pixels[index];
    const g = pixels[index + 1];
    const r = pixels[index + 2];
    const clamp = (value) => Math.max(0, Math.min(255, Math.round(value)));
    pixels[index + 2] = clamp((0.213 + 0.787 * s) * r + (0.715 - 0.715 * s) * g + (0.072 - 0.072 * s) * b);
    pixels[index + 1] = clamp((0.213 - 0.213 * s) * r + (0.715 + 0.285 * s) * g + (0.072 - 0.072 * s) * b);
    pixels[index] = clamp((0.213 - 0.213 * s) * r + (0.715 - 0.715 * s) * g + (0.072 + 0.928 * s) * b);
  }
  return nativeImage.createFromBitmap(pixels, size);
};

// manage_app_themes measure: CPU of each Durango Code process over a window.
setThemeToolsMetrics(() =>
  app.getAppMetrics().map((metric) => ({
    pid: metric.pid,
    type: metric.type,
    name: metric.name ?? metric.serviceName ?? '',
    cpu: metric.cpu?.percentCPUUsage ?? 0,
    memoryKb: metric.memory?.workingSetSize ?? 0,
  }))
);
themeIpc('themes:videoForPoster', (id, asset) => videoForPoster(String(id), String(asset)));
themeIpc('themes:savePoster', (id, asset, data) => setVideoPoster(String(id), String(asset), data));
ipcMain.on('themes:sceneError', (_event, id, message) => recordSceneError(id, message));
// Community themes (theme-community.js).
themeIpc('themes:share', async (id, options) => {
  const { shareTheme } = await loadCommunityThemes();
  return shareTheme(String(id), { listed: typeof options?.listed === 'boolean' ? options.listed : undefined });
});
themeIpc('themes:setShareListed', async (id, listed) => {
  const { setSharedThemeListed } = await loadCommunityThemes();
  return setSharedThemeListed(String(id), listed === true);
});
themeIpc('themes:unshare', async (id) => {
  const { unshareTheme } = await loadCommunityThemes();
  return unshareTheme(String(id));
});
themeIpc('themes:previewCommunity', async (slugOrUrl) => {
  const { previewCommunityTheme } = await loadCommunityThemes();
  return previewCommunityTheme(String(slugOrUrl ?? ''));
});
themeIpc('themes:installCommunity', async (slugOrUrl, options) => {
  const { installCommunityTheme } = await loadCommunityThemes();
  return installCommunityTheme(String(slugOrUrl ?? ''), {
    appearance: options?.appearance === 'light' || options?.appearance === 'dark' ? options.appearance : undefined,
  });
});
// T3 Code themes (theme-t3.js): import a file, export one.
themeIpc('themes:importT3File', async () => {
  const [window] = getAppWindows();
  const result = await dialog.showOpenDialog(window, {
    title: 'Import a T3 Code theme',
    properties: ['openFile'],
    filters: [{ name: 'T3 Code theme', extensions: ['json'] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const { importT3Theme } = await loadT3Themes();
  return importT3Theme(result.filePaths[0]);
});
themeIpc('themes:exportT3', async (id) => {
  const theme = await getTheme(String(id));
  if (!theme) throw new Error('That theme no longer exists.');
  const { exportThemeToT3, t3FileName } = await loadT3Themes();
  const [window] = getAppWindows();
  const result = await dialog.showSaveDialog(window, {
    title: 'Export for T3 Code',
    defaultPath: path.join(app.getPath('downloads'), t3FileName(theme.name)),
    filters: [{ name: 'T3 Code theme', extensions: ['json'] }],
  });
  if (result.canceled || !result.filePath) return null;
  // The user picked the file (and agreed to replace it) in the save dialog.
  return exportThemeToT3(theme.id, result.filePath, { allowOverwrite: true });
});
themeIpc('themes:takeInstallRequest', () => {
  const slug = pendingThemeInstall;
  pendingThemeInstall = null;
  return slug;
});
themeIpc('themes:openGallery', async (slug) => {
  const { communityGalleryUrl } = await loadCommunityThemes();
  const url = await communityGalleryUrl();
  const target = typeof slug === 'string' && /^[a-z0-9]{10}$/.test(slug) ? `${url}/${slug}` : url;
  await openExternalWebUrl(target, (safeUrl) => shell.openExternal(safeUrl));
  return url;
});

const writeStoreSnapshotAtomically = async (storagePath, data, seq, { durable = false } = {}) => {
  await writeFileAtomic(storagePath, data, { encoding: 'utf-8', durable });
  if (seq >= storageCommittedSeq) {
    storageCommittedSeq = seq;
    if (storageSyncSnapshot && storageSyncSnapshot.seq <= storageCommittedSeq && storageCommittedSeq === storageWriteSeq) {
      storageSyncSnapshot = null;
    }
    return;
  }
  // A sync flush committed a newer snapshot while our rename was in flight and
  // may have been overwritten by it. Keep reinstalling until no newer sync
  // snapshot arrived while we were writing.
  let installedSeq = seq;
  while (storageSyncSnapshot && storageSyncSnapshot.seq > installedSeq) {
    const snapshot = storageSyncSnapshot;
    await writeFileAtomic(storagePath, snapshot.value, { encoding: 'utf-8', durable: true });
    installedSeq = snapshot.seq;
  }
  if (storageSyncSnapshot && storageSyncSnapshot.seq <= installedSeq && installedSeq === storageWriteSeq) {
    storageSyncSnapshot = null;
  }
};

const readAndSanitizeStore = async () => {
  try {
    const readSeq = storageWriteSeq;
    const readCommittedSeq = storageCommittedSeq;
    const storagePath = getStorageFilePath();
    const value = await fs.readFile(storagePath, 'utf-8');
    const result = sanitizeStoreValue(value);
    if (!result?.parsed?.state || typeof result.parsed.state !== 'object' || Array.isArray(result.parsed.state)) {
      throw new Error('Unreadable settings file.');
    }
    const sanitized = result.raw;
    persistedStoreStateCache = { path: storagePath, state: result.parsed.state };
    if (
      sanitized &&
      sanitized !== value &&
      readCommittedSeq === readSeq &&
      storageWriteSeq === readSeq &&
      storageCommittedSeq === readSeq
    ) {
      const seq = ++storageWriteSeq;
      const rewrite = storageSaveQueue.catch(() => {}).then(async () => {
        if (storageWriteSeq !== seq || seq <= storageCommittedSeq) return;
        await writeStoreSnapshotAtomically(storagePath, sanitized, seq, { durable: true });
      });
      storageSaveQueue = rewrite;
      try {
        await rewrite;
      } catch (error) {
        console.error('storage:load rewrite error', error);
      }
    }
    return { ok: true, value: sanitized, state: result.parsed.state };
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.error('storage:load error', error);
      return { ok: false, value: null, state: null };
    }
    return { ok: true, value: null, state: null };
  }
};

let interruptedThreadsReconciledPromise = null;
const ensureInterruptedThreadsReconciled = () => {
  if (!interruptedThreadsReconciledPromise) {
    const run = threadsSaveQueue
      .catch(() => {})
      .then(() => reconcileInterruptedThreadsOnDisk())
      .catch((error) => {
        console.warn('Could not reconcile interrupted Orion threads on startup', error);
        return [];
      });
    threadsSaveQueue = run;
    interruptedThreadsReconciledPromise = run;
  }
  return interruptedThreadsReconciledPromise;
};

const readThreadShellsOnly = async (ids) => {
  try {
    await ensureInterruptedThreadsReconciled();
    const value = await readThreadShells({ ids });
    return { ok: true, value };
  } catch (error) {
    console.error('storage:loadThreadShells error', error);
    return { ok: false };
  }
};

const readThreadRecoverySafe = () =>
  readThreadRecovery().catch((error) => {
    console.error('Could not read the thread recovery journal', error);
    return false;
  });

const hydrationPreload = createHydrationPreload({
  readStore: readAndSanitizeStore,
  readShells: readThreadShellsOnly,
  readRecovery: readThreadRecoverySafe,
  // Track external store writes (not self-sanitize rewrites inside
  // readAndSanitizeStore) plus committed thread/recovery versions so a queued
  // write that lands during preload invalidates it cleanly.
  getWriteSeqs: () => ({
    storageExternalWriteSeq,
    threadsWriteSeq,
    threadsCommittedSeq,
    recoveryWriteSeq,
  }),
  hasPendingWrites: () =>
    storageWriteSeq !== storageCommittedSeq || threadsWriteSeq !== threadsCommittedSeq,
});

// Single-IPC startup hydration: consumes the snapshot pre-read during
// createWindow() (or reads fresh on reload/retry) so the renderer gets both
// settings and thread shells + open-pane transcripts in one round-trip.
ipcMain.handle('storage:hydrate', async () => {
  const result = await hydrationPreload.consume();
  markMainBoot('first-hydrate');
  return result;
});

ipcMain.on('storage:hydrated', () => {
  markMainBoot('renderer-hydrated');
  startupGate?.release('renderer-hydrated');
});

ipcMain.handle('storage:load', async () => {
  const result = await readAndSanitizeStore();
  if (!result.ok) throw new Error('Could not read settings.');
  return result.value;
});

ipcMain.handle('storage:save', async (_event, value, options) => {
  // Chain on the settled queue (.catch first): a failed write must not leave
  // the queue permanently rejected, or every later save would skip its write
  // callback and fail with the stale error even after storage recovers.
  hydrationPreload.invalidate();
  persistedStoreStateCache = null;
  storageExternalWriteSeq += 1;
  const seq = ++storageWriteSeq;
  const durable = options?.durable === true;
  const save = storageSaveQueue.catch(() => {}).then(async () => {
    if (seq <= storageCommittedSeq || seq < storageWriteSeq) {
      if (storageSyncSnapshot && storageSyncSnapshot.seq <= storageCommittedSeq && storageCommittedSeq === storageWriteSeq) {
        storageSyncSnapshot = null;
      }
      return; // superseded by a newer save or sync flush
    }
    const storagePath = getStorageFilePath();
    const result = sanitizeStoreValue(value);
    const sanitized = result?.raw ?? value;
    await writeStoreSnapshotAtomically(storagePath, sanitized, seq, { durable });
    if (seq === storageWriteSeq) {
      persistedStoreStateCache = result ? { path: storagePath, state: result.parsed?.state ?? null } : null;
    }
  });
  storageSaveQueue = save;

  try {
    await save;
    // Projects/settings changed — nudge the (opt-in) workspace sync.
    notifyWorkspaceChanged();
    notifyRemoteWorkspaceChanged();
    return true;
  } catch (error) {
    persistedStoreStateCache = null;
    console.error('storage:save error', error);
    return false;
  }
});

// Thread hydration (thread-storage.js): every thread's shell plus the
// transcripts of the open panes at startup; other transcripts load when the
// renderer needs them (loadThreadsBatch). Both arrive as JSON text.
ipcMain.handle('storage:loadThreadShells', async (_event, input) => {
  const [shells, recovery] = await Promise.all([
    readThreadShellsOnly(input?.ids),
    readThreadRecoverySafe(),
  ]);
  if (!shells.ok) return { ok: false };
  markMainBoot('first-hydrate');
  return { ok: true, value: shells.value, recovery };
});

ipcMain.on('storage:saveThreadRecoverySync', (event, patch) => {
  try {
    recoveryWriteSeq += 1;
    hydrationPreload.invalidate();
    saveThreadRecoverySync(patch);
    event.returnValue = true;
  } catch (error) {
    console.error('Could not update the thread recovery journal', error);
    event.returnValue = false;
  }
});

// Quit-time read of one stored thread (see storage:saveThreadsSync): changes
// the renderer queued for a transcript it hadn't loaded yet are saved with it.
ipcMain.on('storage:loadThreadSync', (event, id) => {
  try {
    event.returnValue = { ok: true, value: typeof id === 'string' ? readThreadRawSync(id) : null };
  } catch (error) {
    console.error('storage:loadThreadSync error', error);
    event.returnValue = { ok: false };
  }
});

// Full-text thread search runs here against the stored transcripts, so the
// renderer never holds them all (thread-storage.js).
ipcMain.handle('storage:searchThreads', async (_event, input) => {
  try {
    const result = await searchThreadBodies(input);
    // Null: a newer request superseded this one. The renderer's newer request
    // already carries every token its open searches still lack.
    return result ? { ok: true, tokens: result.tokens, scores: result.scores } : { ok: false, superseded: true };
  } catch (error) {
    console.error('storage:searchThreads error', error);
    return { ok: false };
  }
});

ipcMain.handle('storage:threadSearchExcerpts', async (_event, input) => {
  try {
    return { ok: true, excerpts: await searchThreadExcerpts(input) };
  } catch (error) {
    console.error('storage:threadSearchExcerpts error', error);
    return { ok: false };
  }
});

ipcMain.handle('storage:warmThreadSearch', async () => {
  try {
    return await warmThreadSearch();
  } catch (error) {
    console.error('storage:warmThreadSearch error', error);
    return false;
  }
});

ipcMain.handle('storage:loadThreadsBatch', async (_event, input) => {
  try {
    return { ok: true, value: await readThreadsBatch(input) };
  } catch (error) {
    console.error('storage:loadThreadsBatch error', error);
    return { ok: false };
  }
});

ipcMain.handle('storage:readThreadBlob', async (_event, hash) => {
  try {
    const html = typeof hash === 'string' ? await readThreadBlob(hash) : null;
    return { ok: true, html };
  } catch (error) {
    console.error('storage:readThreadBlob error', error);
    return { ok: false };
  }
});

// Import conversations from Claude Code / Codex session stores. Scan returns
// lightweight summaries; the renderer then reads transcripts in small batches
// so no single response carries the whole history.
let sessionImportModulePromise = null;
const loadSessionImport = () => {
  sessionImportModulePromise ??= import('./main/session-import.js').catch((error) => {
    sessionImportModulePromise = null;
    throw error;
  });
  return sessionImportModulePromise;
};
let chatGptSessionImportModulePromise = null;
const loadChatGptSessionImport = () => {
  chatGptSessionImportModulePromise ??= import('./main/chatgpt-session-import.js').catch((error) => {
    chatGptSessionImportModulePromise = null;
    throw error;
  });
  return chatGptSessionImportModulePromise;
};

ipcMain.handle('sessionImport:scan', async (_event, input) => {
  try {
    const { scanImportableSessions } = await loadSessionImport();
    return {
      ok: true,
      ...(await scanImportableSessions({
        excludeSessionIds: input?.excludeSessionIds,
        clientVersion: app.getVersion?.() ?? '0.0.0',
      })),
    };
  } catch (error) {
    console.error('sessionImport:scan error', error);
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

// Hosted chats require a separate, explicit per-conversation Chrome action.
ipcMain.handle('sessionImport:readChatGpt', async (_event, sessionId) => {
  try {
    const home = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
    const { readChatGptSession } = await loadChatGptSessionImport();
    const transcript = await readChatGptSession(home, sessionId, chromeBridge);
    return { ok: true, transcript };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('sessionImport:read', async (_event, input) => {
  try {
    const { readImportableSessions } = await loadSessionImport();
    return { ok: true, sessions: await readImportableSessions({ sessions: input?.sessions }) };
  } catch (error) {
    console.error('sessionImport:read error', error);
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

// Workspace sync surface. Configure carries the renderer's persisted opt-in
// settings; the engine itself no-ops while disabled or signed out.
let workspaceSyncConfigureSeq = 0;
ipcMain.handle('sync:configure', (_event, value) => {
  workspaceSyncConfigureSeq += 1;
  return configureWorkspaceSync(value);
});
ipcMain.handle('sync:now', () => workspaceSyncNow());

// -------------------- Modularized domain IPC registrars --------------------
const {
  disposeAllTerminalSessions,
  disposeTerminalSessionAndWait,
  invalidateTerminalSession,
  terminalSessions,
} = registerTerminalManager({
  appShutdownError,
  isAppShutdownRequested: () => appShutdownRequested,
});

const {
  listAgentQuestions,
  refreshAllProvidersAfterSkillChange,
  refreshAntigravityAfterSkillChange,
  runOneShotForModelId,
} = registerAgentTurnIpc({
  accountConnectors,
  appShutdownError,
  isAppShutdownRequested: () => appShutdownRequested,
  getBundledSkillsReady: () => ensureBundledSkillsReady(),
  codexGoalOpsByThread,
  completedCodexQuestions,
  disposeCodexGoalOpsForThread,
  disposeTitleGenerationsForThread,
  getCodexBrowserIntegrationStatus: (...args) => getCodexBrowserIntegrationStatus(...args),
  getRemoteAntigravityHealthCollector: () => remoteAntigravityHealthCollector,
  titleGenerationsByThread,
  disposeTerminalSessionAndWait,
  invalidateTerminalSession,
});

// A summary turn runs in an empty folder: the transcript is untrusted, and in
// the project the model would load its instructions and start exploring.
const generateThreadSummary = async (prompt, { modelId, reasoningEffort, signal }) => {
  if (appShutdownRequested) return '';
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'durango-summary-'));
  try {
    return await runOneShotForModelId(modelId, prompt, scratch, { signal, threadId: 'work-summary', reasoningEffort });
  } finally {
    void fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
};

const notifySkillChange = (projectDir) =>
  (refreshAllProvidersAfterSkillChange ?? refreshAntigravityAfterSkillChange)(projectDir);

const {
  installBundledCli,
  installDurangoGitCredentials,
  isPathInput,
  signInBundledCli,
  trustedDurangoProjectPaths,
} = registerWorkspacesIpc({
  getDurangoWebUrl,
  readAccountSession,
  readPersistedStoreState,
});

let cloudIpc = null;
const {
  pushBranchToSourceControl,
  setOpenFileWatchersSuspended,
} = registerFsIpc({
  hiddenSystemDirectories,
  readRepositorySession,
  pushOrionSourceControl: (...args) => cloudIpc.pushOrionSourceControl(...args),
  runOneShotForModelId,
  getRemoteAttachmentCacheDir: () => path.join(getAttachmentDirectoryPath(), 'remote'),
  resolveRemoteMedia: async (input) => {
    await ensureRemoteControlReady();
    return fetchRemoteLinkedMedia(input);
  },
});

cloudIpc = registerCloudIpc({
  getDurangoWebUrl,
  readRepositorySession,
  pushBranchToSourceControl,
});
const { cloudErrorMessage, pushOrionSourceControl } = cloudIpc;

let botsIpc = null;
const durangoIpc = registerDurangoIpc({
  accountConnectors,
  buildOpenLinks,
  isBuildWindow: (event) => mainWindowWebContentsIds.has(event.sender.id) && event.senderFrame === event.sender.mainFrame,
  clearAccountSession,
  cloudErrorMessage,
  codexAppServerManager,
  dispatchRemoteCommand,
  durangoClient,
  durangoIpcError,
  durangoMock,
  durangoProfileMemory,
  getDurangoDeviceId,
  getDurangoWebUrl,
  installBundledCli,
  isPathInput,
  publishAccountState,
  readAccountSession,
  recheckAccountSessionIfSignedIn,
  getRemoteCommandRenderer: () => remoteCommandRenderer,
  ensureRemoteCommandRenderer,
  getAntigravityOptions: async () => {
    const state = await readPersistedStoreState().catch(() => null);
    const opts = state?.providerSettings?.antigravity?.options;
    return {
      antigravitySandbox: opts?.antigravitySandbox === true,
      antigravityAgent: typeof opts?.antigravityAgent === 'string' ? opts.antigravityAgent : '',
    };
  },
  getRemoteControlReady: () => ensureRemoteControlReady(),
  signInBundledCli,
  startDesktopAuth,
  verifyAccountSession,
  getBotsIpc: () => botsIpc,
});
const {
  botReplyWorker,
  botWarmHarnessProcesses,
  botWarmProcesses,
  chatInferenceWorker,
  checkoutSourceProject,
  claimDispatchRendererCommand,
  configureDurango,
  deployWatcher,
  dispatchWorker,
  durangoRealtime,
  getConfiguredProjects,
  getDispatchConfigureSeq,
  isDispatchRendererCommand,
  isDispatchSignedIn,
  localBots,
  resolveDispatchRendererCommand,
  sourceCheckoutAvailable,
  syncLocalBotsToDurango,
} = durangoIpc;
let relayWakeTimer;
durangoRealtime.registerConsumer('relay', {
  topics: ['relay'],
  onWake: () => {
    if (relayWakeTimer) return;
    relayWakeTimer = setTimeout(() => {
      relayWakeTimer = null;
      wakeRelayMachines();
    }, 500);
    relayWakeTimer.unref?.();
  },
});

botsIpc = registerBotsIpc({
  LOCAL_BOTS_MACHINE: durangoIpc.LOCAL_BOTS_MACHINE,
  botAttachments: durangoIpc.botAttachments,
  botProjects: durangoIpc.botProjects,
  botRepliesAvailable: durangoIpc.botRepliesAvailable,
  botReplyWorker: durangoIpc.botReplyWorker,
  botSessions: durangoIpc.botSessions,
  botWarmHarnessProcesses: durangoIpc.botWarmHarnessProcesses,
  botWarmProcesses: durangoIpc.botWarmProcesses,
  getAvailableBotProviders: durangoIpc.getAvailableBotProviders,
  getBotAllowedProviders: durangoIpc.getBotAllowedProviders,
  getConfiguredProjects: durangoIpc.getConfiguredProjects,
  durangoAccountKey: durangoIpc.durangoAccountKey,
  getDispatchMachineName: durangoIpc.getDispatchMachineName,
  isBotHarnessDown: durangoIpc.isBotHarnessDown,
  isDispatchSignedIn: durangoIpc.isDispatchSignedIn,
  listDispatchModels: durangoIpc.listDispatchModels,
  localBots: durangoIpc.localBots,
  requestDispatchRendererCommand: durangoIpc.requestDispatchRendererCommand,
  uploadBotProjectFile: durangoIpc.uploadBotProjectFile,
  durangoClient,
  durangoIpcError,
  durangoMock,
  getDurangoDeviceId,
  threadOpenLinks,
  signInBundledCli,
});

const {
  getRemoteControlConfigureSeq,
  projectRepoIds,
  remoteThreadGitState,
  resolveCallerProjectOnMachine,
} = registerRemoteIpc({
  markRemoteCommandRendererReady,
  readPersistedStoreState,
  getRemoteCommandRenderer: () => remoteCommandRenderer,
  getRemoteControlReady: () => ensureRemoteControlReady(),
  claimDispatchRendererCommand,
  getConfiguredProjects,
  isDispatchRendererCommand,
  resolveDispatchRendererCommand,
});

ipcMain.handle('storage:saveThreads', async (_event, value) => {
  // Same settled-queue chaining as storage:save above.
  hydrationPreload.invalidate();
  const seq = ++threadsWriteSeq;
  const save = threadsSaveQueue.catch(() => {}).then(async () => {
    if (seq <= threadsCommittedSeq) {
      if (threadsSyncSnapshot && threadsSyncSnapshot.seq <= threadsCommittedSeq && threadsCommittedSeq === threadsWriteSeq) {
        threadsSyncSnapshot = null;
      }
      return; // superseded by the sync flush
    }
    await writeThreadsPatch(value);
    if (seq >= threadsCommittedSeq) {
      threadsCommittedSeq = seq;
      if (threadsSyncSnapshot && threadsSyncSnapshot.seq <= threadsCommittedSeq && threadsCommittedSeq === threadsWriteSeq) {
        threadsSyncSnapshot = null;
      }
      return;
    }
    // The quit-time sync flush committed a newer patch while our manifest
    // write was in flight and may have been superseded — reinstall it.
    const snapshot = threadsSyncSnapshot;
    if (snapshot && snapshot.seq > seq) {
      await writeThreadsPatch(snapshot.patch);
      if (threadsSyncSnapshot === snapshot && snapshot.seq === threadsWriteSeq) {
        threadsSyncSnapshot = null;
      }
    }
  });
  threadsSaveQueue = save;

  try {
    await save;
    void removeTurnDiffs(value?.deletes).catch(() => {});
    // A stored thread just changed — let the (opt-in) workspace sync
    // engine schedule a debounced pass. Inert while sync is disabled.
    notifyWorkspaceChanged();
    notifyRemoteWorkspaceChanged();
    return true;
  } catch (error) {
    console.error('storage:saveThreads error', error);
    return false;
  }
});

// Quit-time flush: an async save started from beforeunload would race app
// teardown (Electron can exit before the promise settles). The renderer
// blocks in sendSync until this returns, so the write is on disk before the
// window can be destroyed.
ipcMain.on('storage:saveThreadsSync', (event, value) => {
  try {
    hydrationPreload.invalidate();
    const seq = ++threadsWriteSeq;
    writeThreadsPatchSync(value);
    threadsCommittedSeq = seq;
    // Retained only while an in-flight async manifest commit could race it;
    // cleared once the prior queue settles.
    threadsSyncSnapshot = { seq, patch: value };
    const priorQueue = threadsSaveQueue;
    void priorQueue.catch(() => {}).then(() => {
      if (threadsSyncSnapshot?.seq === seq && threadsSaveQueue === priorQueue) {
        threadsSyncSnapshot = null;
      }
    });
    event.returnValue = true;
  } catch (error) {
    console.error('storage:saveThreadsSync error', error);
    event.returnValue = false;
  }
});

// Quit-time store flush (see storage:saveThreadsSync): settings and unsent
// composer drafts changed within the save debounce would otherwise be lost.
ipcMain.on('storage:saveSync', (event, value) => {
  try {
    hydrationPreload.invalidate();
    storageExternalWriteSeq += 1;
    const seq = ++storageWriteSeq;
    const storagePath = getStorageFilePath();
    const result = sanitizeStoreValue(value);
    const sanitized = result?.raw ?? value;
    writeFileAtomicSync(storagePath, sanitized, { encoding: 'utf-8', durable: true });
    storageCommittedSeq = seq;
    persistedStoreStateCache = result ? { path: storagePath, state: result.parsed?.state ?? null } : null;
    storageSyncSnapshot = { seq, value: sanitized };
    const priorQueue = storageSaveQueue;
    void priorQueue.catch(() => {}).then(() => {
      if (storageSyncSnapshot?.seq === seq && storageSaveQueue === priorQueue) {
        storageSyncSnapshot = null;
      }
    });
    event.returnValue = true;
  } catch (error) {
    persistedStoreStateCache = null;
    console.error('storage:saveSync error', error);
    event.returnValue = false;
  }
});

ipcMain.handle('storage:clear', async () => {
  // Clear participates in both save queues so an older pending write cannot
  // recreate either file after this handler reports success. Threads also
  // take a sequence number because the unload-time synchronous flush can
  // jump the async queue.
  hydrationPreload.invalidate();
  persistedStoreStateCache = null;
  const threadsSeq = ++threadsWriteSeq;
  storageExternalWriteSeq += 1;
  const storageSeq = ++storageWriteSeq;
  const clearStorage = storageSaveQueue.catch(() => {}).then(async () => {
    if (storageSeq <= storageCommittedSeq) return;
    await fs.rm(getStorageFilePath(), { force: true });
    persistedStoreStateCache = null;
    storageCommittedSeq = Math.max(storageCommittedSeq, storageSeq);
    if (storageSyncSnapshot && storageSyncSnapshot.seq < storageSeq) storageSyncSnapshot = null;
  });
  storageSaveQueue = clearStorage;

  const clearThreads = threadsSaveQueue.catch(() => {}).then(async () => {
    if (threadsSeq <= threadsCommittedSeq) return;
    await clearThreadsStorage();
    await clearTurnDiffs().catch(() => {});
    if (threadsSeq < threadsCommittedSeq) {
      // A newer synchronous unload flush raced the removal. Reinstall its
      // snapshot in case the rm landed after that flush's rename.
      const snapshot = threadsSyncSnapshot;
      if (snapshot && snapshot.seq > threadsSeq) {
        await writeThreadsPatch(snapshot.patch);
      }
      return;
    }
    threadsCommittedSeq = threadsSeq;
    threadsSyncSnapshot = null;
  });
  threadsSaveQueue = clearThreads;

  try {
    await Promise.all([clearStorage, clearThreads]);
    return true;
  } catch (error) {
    console.error('storage:clear error', error);
    return false;
  }
});

// Fixed local thread route only. The normal web URL handler must never
// accept arbitrary app protocols, new-chat prompts, or plugin installers.
ipcMain.handle('app:openCodexThread', async (_event, id) => {
  const url = codexThreadUrl(id);
  if (!url) return { ok: false, error: 'Invalid Codex session ID.' };
  try {
    await shell.openExternal(url);
    return { ok: true };
  } catch {
    return { ok: false, error: 'Could not open this thread. Check that the ChatGPT desktop app is installed.' };
  }
});

ipcMain.handle('app:openExternalUrl', async (_event, url) => {
  try {
    const externalUrl = externalWebUrl(url);
    if (!externalUrl) return { ok: false, error: 'Only web URLs can be opened.' };
    await shell.openExternal(externalUrl);
    return { ok: true };
  } catch {
    return { ok: false, error: 'Invalid URL.' };
  }
});

// Clicking a thread-finished notification lands here: surface the window
// even if it's minimized or behind another app.
ipcMain.handle('app:isWindowFocused', (event) => BrowserWindow.fromWebContents(event.sender)?.isFocused() ?? true);
ipcMain.handle('app:setBadgeCount', (_event, count) =>
  app.setBadgeCount(Number.isInteger(count) && count > 0 ? Math.min(count, 999) : 0)
);
ipcMain.handle('app:focusWindow', () => {
  const win = getAppWindows()[0];
  if (!win) return false;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
  return true;
});

// Computer use (codex's computer-use plugin and similar) needs macOS TCC
// grants — Accessibility, Screen Recording, Automation. TCC attributes child
// processes to their responsible process, so granting Orion covers every CLI
// it spawns. There is no API to query Automation without prompting, so its
// status is always reported as 'unknown'.
const privacySettingsPanes = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  'screen-recording': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  automation: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
};
const openPrivacySettings = async (kind) => {
  const pane = Object.hasOwn(privacySettingsPanes, kind) ? privacySettingsPanes[kind] : null;
  if (pane && pane.startsWith('x-apple.systempreferences:')) await shell.openExternal(pane);
};

// Automation state can only be learned by sending a real Apple Event: macOS
// prompts on the first-ever send, then answers silently (success or -1743)
// once the (Orion → System Events) pair is determined. So we remember on disk
// that the user requested it once, and only probe after that — the tab never
// pops the system prompt on its own.
const computerUseStateFile = () => path.join(app.getPath('userData'), 'computer-use.json');
const automationProbeCommand = `osascript -e 'tell application id "com.apple.systemevents" to count processes'`;
let automationRequestedCache = null;
let automationProbe = { checkedAt: 0, status: 'unknown' };

const readAutomationRequested = async () => {
  // Only a positive result is cached: markAutomationRequested() sets it in
  // this process, and a missing file is re-read so it stays cheap but correct.
  if (automationRequestedCache !== true) {
    try {
      automationRequestedCache = Boolean(JSON.parse(await fs.readFile(computerUseStateFile(), 'utf8'))?.automationRequested);
    } catch {
      automationRequestedCache = false;
    }
  }
  return automationRequestedCache;
};

const readComputerUseStateJson = async () => {
  try {
    const parsed = JSON.parse(await fs.readFile(computerUseStateFile(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

const writeComputerUseStatePatch = async (patch) => {
  const existing = await readComputerUseStateJson();
  await writeFileAtomic(computerUseStateFile(), `${JSON.stringify({ ...existing, ...patch }, null, 2)}\n`);
};

const markAutomationRequested = async () => {
  automationRequestedCache = true;
  try {
    await writeComputerUseStatePatch({ automationRequested: true });
  } catch {
    // best effort; worst case the row falls back to 'Request access'
  }
};

const probeAutomationStatus = async (timeout = 5000) => {
  if (Date.now() - automationProbe.checkedAt < 15000) return automationProbe.status;
  let status;
  try {
    await runShellCommand(automationProbeCommand, timeout);
    status = 'granted';
  } catch {
    status = 'denied';
  }
  automationProbe = { checkedAt: Date.now(), status };
  return status;
};

// Chrome's remote-debugging server (the chrome://inspect/#remote-debugging
// toggle, Chrome 144+) writes DevToolsActivePort into the profile root while
// it runs. chrome-devtools-mcp --autoConnect attaches to that server so Codex
// controls the user's existing signed-in Chrome rather than another profile.
const chromeDebugPortFile = () =>
  path.join(app.getPath('home'), 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort');
const chromeDebugSetupUrl = 'chrome://inspect/#remote-debugging';
let chromeDebugProbe = { checkedAt: 0, result: null };

const getChromeDebugStatus = async () => {
  if (process.platform !== 'darwin') return { status: 'unsupported' };
  if (Date.now() - chromeDebugProbe.checkedAt < 2500 && chromeDebugProbe.result) {
    return chromeDebugProbe.result;
  }
  let result;
  try {
    const port = Number.parseInt((await fs.readFile(chromeDebugPortFile(), 'utf8')).split('\n')[0], 10);
    if (!Number.isInteger(port) || port <= 0) throw new Error('no port');
    result = await new Promise((resolve) => {
      const request = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout: 1500 }, (response) => {
        let body = '';
        response.on('data', (chunk) => {
          body += chunk;
        });
        response.on('end', () => {
          try {
            resolve({ status: 'enabled', browser: JSON.parse(body)?.Browser });
          } catch {
            resolve({ status: 'enabled' });
          }
        });
      });
      request.on('timeout', () => request.destroy(new Error('timeout')));
      request.on('error', () => resolve({ status: 'stale' }));
    });
  } catch {
    result = { status: 'disabled' };
  }
  chromeDebugProbe = { checkedAt: Date.now(), result };
  return result;
};

const CODEX_BROWSER_INTEGRATION_TTL_MS = 5 * 60 * 1000;
const CODEX_BROWSER_INTEGRATION_UNAVAILABLE_TTL_MS = 15 * 1000;
let codexBrowserIntegrationEpoch = 0;
let codexBrowserIntegrationProbe = { checkedAt: 0, result: null, promise: null };
const invalidateCodexBrowserIntegrationProbe = () => {
  codexBrowserIntegrationEpoch += 1;
  codexBrowserIntegrationProbe = { checkedAt: 0, result: null, promise: null };
};
const getCodexBrowserIntegrationStatus = async () => {
  const cachedResult = codexBrowserIntegrationProbe.result;
  const ttlMs =
    cachedResult?.status === 'unavailable'
      ? CODEX_BROWSER_INTEGRATION_UNAVAILABLE_TTL_MS
      : CODEX_BROWSER_INTEGRATION_TTL_MS;
  if (cachedResult && Date.now() - codexBrowserIntegrationProbe.checkedAt < ttlMs) {
    return cachedResult;
  }
  if (codexBrowserIntegrationProbe.promise) return codexBrowserIntegrationProbe.promise;
  const epoch = codexBrowserIntegrationEpoch;
  const promise = probeCodexBrowserIntegration(runShellCommand)
    .then((result) => {
      if (codexBrowserIntegrationEpoch === epoch) {
        codexBrowserIntegrationProbe = { checkedAt: Date.now(), result, promise: null };
      }
      return result;
    })
    .catch(() => {
      const result = {
        status: 'unavailable',
        ready: false,
        pluginInstalled: false,
        pluginEnabled: false,
        nodeReplEnabled: false,
        browserWorkflowAvailable: false,
        extensionInstalled: null,
        extensionEnabled: null,
        nativeHostReady: null,
        detail:
          'Could not inspect this Codex installation. Use the dedicated MCP browser until Codex browser support is available.',
      };
      if (codexBrowserIntegrationEpoch === epoch) {
        codexBrowserIntegrationProbe = { checkedAt: Date.now(), result, promise: null };
      }
      return result;
    });
  codexBrowserIntegrationProbe.promise = promise;
  return promise;
};

const getComputerUsePermissions = async () => {
  const browserUse = { codex: await getCodexBrowserIntegrationStatus() };
  const chromeDebug = await getChromeDebugStatus();
  if (process.platform !== 'darwin') {
    return {
      supported: false,
      accessibility: 'unsupported',
      screenRecording: 'unsupported',
      automation: 'unsupported',
      browserUse,
      chromeDebug,
    };
  }
  return {
    supported: true,
    accessibility: systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied',
    screenRecording: systemPreferences.getMediaAccessStatus('screen'),
    automation: (await readAutomationRequested()) ? await probeAutomationStatus() : 'not-determined',
    browserUse,
    chromeDebug,
  };
};

ipcMain.handle('computerUse:getPermissions', async () => getComputerUsePermissions());

// Simulator tools: Settings → Devices and the per-thread device card.
registerDeviceIpc(ipcMain);

ipcMain.handle('computerUse:requestPermission', async (_event, kind) => {
  if (process.platform !== 'darwin') {
    return { ok: false, error: 'Computer use permissions only apply on macOS.', state: await getComputerUsePermissions() };
  }
  try {
    if (kind === 'accessibility') {
      // Shows the system dialog and registers Orion in the Accessibility pane
      // (unchecked) so the user has a row to toggle on.
      systemPreferences.isTrustedAccessibilityClient(true);
    } else if (kind === 'screen-recording') {
      // A capture attempt is what registers Orion in the Screen Recording pane
      // and shows the one-time system prompt; the thumbnail is discarded.
      await desktopCapturer
        .getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
        .catch(() => {});
    } else if (kind === 'automation') {
      // Trigger the Automation prompt; the long timeout leaves room for the
      // user to answer the dialog so the returned state reflects their choice.
      await markAutomationRequested();
      automationProbe = { checkedAt: 0, status: 'unknown' };
      await probeAutomationStatus(60000);
    } else {
      return { ok: false, error: `Unknown permission: ${kind}`, state: await getComputerUsePermissions() };
    }
    await openPrivacySettings(kind);
    return { ok: true, state: await getComputerUsePermissions() };
  } catch (error) {
    return { ok: false, error: getProcessErrorMessage(error), state: await getComputerUsePermissions() };
  }
});

// Chrome refuses chrome:// URLs from outside contexts inconsistently, so copy
// the setup URL as a reliable fallback and also ask Chrome to open it.
ipcMain.handle('computerUse:openChromeDebugSetup', async () => {
  if (process.platform !== 'darwin') {
    return { ok: false, error: 'Chrome remote-debugging setup is only wired up on macOS.' };
  }
  try {
    clipboard.writeText(chromeDebugSetupUrl);
    await new Promise((resolve, reject) => {
      const child = spawn('open', ['-a', 'Google Chrome', chromeDebugSetupUrl], { stdio: 'ignore' });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error('Could not open Google Chrome. Is it installed?'));
      });
    });
    chromeDebugProbe = { checkedAt: 0, result: null };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: getProcessErrorMessage(error) };
  }
});

// SnapShot (Settings → Computer Use → SnapShot): a capture taken while no
// window is open opens one; never while the app is quitting.
registerSnapShotIpc({ createWindow: () => (appShutdownRequested ? null : createWindow()) });
const cancelDictation = registerDictation({
  isMain: (event) => mainWindowWebContentsIds.has(event.sender.id) && event.senderFrame === event.sender.mainFrame,
  resolveHelper: resolveSnapShotHelper,
  client: durangoClient,
});
const companion = registerCompanion({
  openPrivacySettings,
  isMain: (event) => mainWindowWebContentsIds.has(event.sender.id) && event.senderFrame === event.sender.mainFrame,
  isQuitting: () => appShutdownRequested,
  resolveHelper: resolveSnapShotHelper,
  runTurn: async ({ input, ...turn }) => {
    const enabled = async () => {
      const store = await readPersistedStoreState().catch(() => null);
      return !turn.signal.aborted && store?.providerSettings?.[turn.provider]?.enabled !== false;
    };
    if (!(await enabled())) {
      return { ok: false, isAuthOrUnavailable: true };
    }
    return durangoIpc.runCompanionTurn({
      ...turn,
      // Recheck after both the local account handshake and the user's
      // request. Either can finish first, minutes apart.
      readInput: async () => {
        const request = await input;
        return request && await enabled() ? request : null;
      },
    });
  },
});

// Desktop Control (Settings → Computer Use → Desktop Control, macOS):
// Durango-owned native Computer Use runtime (`computer_repl` + background AX +
// tagged CGEvent fallback + floating Takeover HUD).
const publishComputerState = (state) => {
  for (const win of getAppWindows()) {
    win.webContents.send('computer:state', state);
  }
};

let computerReplWorkerSourcePromise = null;
const loadComputerReplWorkerSource = () => {
  computerReplWorkerSourcePromise ??= import('./main/computer/repl-worker.cjs?raw')
    .then((mod) => mod.default)
    .catch((error) => {
      computerReplWorkerSourcePromise = null;
      throw error;
    });
  return computerReplWorkerSourcePromise;
};

const computerManager = createComputerManager({
  driver: createHelperClient({
    resolveHelperPath: () => resolveSnapShotHelper(),
  }),
  hud: createComputerHud({
    onTakeover: (reason) => computerManager.triggerTakeover(reason),
    onResume: () => computerManager.resume(),
  }),
  screenshotsDirectory: path.join(getAttachmentDirectoryPath(), 'computer-captures'),
  workerSource: loadComputerReplWorkerSource,
  isChromeBridgeConnected,
  onStateChange: () => {
    publishComputerState(computerManager.getState());
  },
});
setComputerManager(computerManager);

let desktopControlConfiguredByRenderer = false;
const loadDesktopControlSettingsFromDisk = async () => {
  const saved = await readComputerUseStateJson();
  if (desktopControlConfiguredByRenderer || !saved.desktopControl) return;
  computerManager.configure(normalizeDesktopControlSettings(saved.desktopControl));
  publishComputerState(computerManager.getState());
};

ipcMain.handle('computer:getSettings', () => computerManager.getSettings());
ipcMain.handle('computer:setSettings', async (_event, raw) => {
  desktopControlConfiguredByRenderer = true;
  const merged = normalizeDesktopControlSettings({
    ...computerManager.getSettings(),
    ...(raw && typeof raw === 'object' ? raw : {}),
  });
  computerManager.configure(merged);
  invalidateMcpBridgeExtraTools();
  try {
    await writeComputerUseStatePatch({ desktopControl: merged });
  } catch (error) {
    console.error('Could not save Desktop Control settings', error);
  }
  const state = computerManager.getState();
  publishComputerState(state);
  return state;
});
ipcMain.handle('computer:getStatus', () => computerManager.getState());
ipcMain.handle('computer:takeOver', () => {
  computerManager.triggerTakeover('hud');
  const state = computerManager.getState();
  publishComputerState(state);
  return state;
});
ipcMain.handle('computer:resume', () => {
  computerManager.resume();
  const state = computerManager.getState();
  publishComputerState(state);
  return state;
});

ipcMain.handle('app:relaunch', () => {
  relaunchApp(app);
  app.exit(0);
  return true;
});

ipcMain.handle('providers:detect', async (_event, input) => detectInstalledProviders(input));

ipcMain.handle('providers:checkUpdates', async (_event, input) => checkProviderUpdates(input));

ipcMain.handle('providers:getActiveUpdate', () =>
  activeProviderUpdate?.lastProgress ?? null
);

ipcMain.handle('providers:cancelUpdate', (_event, operationId) => {
  const cancelled = cancelActiveProviderUpdate(
    typeof operationId === 'string' ? operationId : null
  );
  return cancelled
    ? { ok: true }
    : { ok: false, error: 'That provider update is no longer running.' };
});

// `repairProviderId` names a CLI the user chose to update because it can't be
// used as installed. One that can't report its version never counts as
// updatable, so it needs saying.
const runProviderUpdates = async (input = {}, { repairProviderId = null } = {}) => {
  invalidateCodexBrowserIntegrationProbe();
  if (activeProviderUpdate) {
    return {
      ok: false,
      busy: true,
      operationId: activeProviderUpdate.id,
      error: 'Provider updates are already running.',
      results: [],
      state: await checkProviderUpdates(input),
    };
  }

  const operationId = crypto.randomUUID();
  const operation = {
    id: operationId,
    controller: new AbortController(),
    promise: null,
    lastProgress: {
      operationId,
      status: 'running',
      phase: 'checking',
      message: 'Checking provider updates…',
      output: '',
      providerId: null,
      providerLabel: null,
      current: 0,
      total: 0,
      percent: null,
      updatedAt: new Date().toISOString(),
    },
  };
  activeProviderUpdate = operation;

  const run = async () => {
    const enabledProviderIds = normalizeEnabledProviderIds(input);
    const results = [];
    publishProviderUpdateProgress(operation, {
      status: 'running',
      phase: 'checking',
      message: 'Checking provider updates…',
      output: '',
      providerId: null,
      providerLabel: null,
      current: 0,
      total: 0,
      percent: null,
    });

    const checkedState = await checkProviderUpdates(input);
    const stateById = new Map(checkedState.providers.map((provider) => [provider.id, provider]));
    const needsUpdate = (id) => {
      const state = stateById.get(id);
      return state?.updateAvailable === true ||
        (id === repairProviderId && (state?.updateRequired === true ||
          (id === 'codex' && state?.installed && !state.currentVersion)));
    };
    const updateConfigs = providerUpdaterConfigs.filter((config) => needsUpdate(config.id));
    let completedUpdates = 0;

    publishProviderUpdateProgress(operation, {
      phase: updateConfigs.length > 0 ? 'starting' : 'complete',
      message:
        updateConfigs.length > 0
          ? `Preparing ${updateConfigs.length} provider update${updateConfigs.length === 1 ? '' : 's'}…`
          : 'Provider CLIs are already up to date.',
      total: updateConfigs.length,
    });

    for (const config of providerUpdaterConfigs) {
      if (operation.controller.signal.aborted) break;

      if (enabledProviderIds && !enabledProviderIds.has(config.id)) {
        results.push({
          id: config.id,
          label: config.label,
          command: config.command,
          ok: true,
          skipped: true,
          message: `${config.label} is disabled.`,
        });
        continue;
      }

      const providerState = stateById.get(config.id);
      if (!needsUpdate(config.id)) {
        results.push({
          id: config.id,
          label: config.label,
          command: config.command,
          ok: true,
          skipped: true,
          message: `${config.label} has no available update.`,
        });
        continue;
      }

      let progressOutput = '';
      let phase = 'updating';
      let lastOutputPublishAt = 0;
      const publishCurrentProvider = (
        message,
        percent = null,
        cleanOutput = cleanProviderUpdateOutput(progressOutput)
      ) =>
        publishProviderUpdateProgress(operation, {
          status: operation.controller.signal.aborted ? 'cancelling' : 'running',
          phase,
          providerId: config.id,
          providerLabel: config.label,
          message,
          output: cleanOutput,
          current: completedUpdates,
          total: updateConfigs.length,
          percent,
        });

      publishCurrentProvider(`Updating ${config.label}…`);
      const result = await updateProviderTool(config, providerState.latestVersion, {
        signal: operation.controller.signal,
        reinstall: config.id === repairProviderId && !providerState.currentVersion,
        onPhase: (nextPhase) => {
          phase = nextPhase;
          const message =
            nextPhase === 'verifying'
              ? `Verifying ${config.label}…`
              : nextPhase === 'installing'
                ? `Installing ${config.label}…`
                : `Updating ${config.label}…`;
          publishCurrentProvider(message);
        },
        onOutput: ({ chunk }) => {
          progressOutput = providerUpdateOutputTail(progressOutput, chunk);
          const now = Date.now();
          if (now - lastOutputPublishAt < PROVIDER_UPDATE_PROGRESS_INTERVAL_MS) return;
          lastOutputPublishAt = now;
          const cleanOutput = cleanProviderUpdateOutput(progressOutput);
          if (/download(?:ing)?|fetching/i.test(cleanOutput)) phase = 'downloading';
          publishCurrentProvider(
            providerUpdateProgressMessage(cleanOutput, `Updating ${config.label}…`),
            providerUpdatePercent(cleanOutput),
            cleanOutput
          );
        },
      });
      results.push(result);

      if (result.cancelled) {
        publishProviderUpdateProgress(operation, {
          status: 'cancelled',
          phase: 'cancelled',
          message: `${config.label} update cancelled.`,
          output: cleanProviderUpdateOutput(result.output || progressOutput),
          percent: null,
        });
        break;
      }

      completedUpdates += 1;
      publishProviderUpdateProgress(operation, {
        status: 'running',
        phase: result.ok ? 'complete' : 'error',
        message: result.ok
          ? `${config.label} updated successfully.`
          : (result.error ?? `${config.label} update failed.`),
        output: cleanProviderUpdateOutput(result.output || progressOutput),
        current: completedUpdates,
        percent: result.ok ? 100 : null,
      });
    }

    const cancelled = operation.controller.signal.aborted || results.some((result) => result.cancelled);
    const updatedProviderIds = new Set(results.filter((result) => result.ok).map((result) => result.id));
    if (updatedProviderIds.has('claude')) invalidateClaudeBinaryCache();
    // A CLI upgrade keeps the same account. Retain its models until the
    // refreshed server supplies a replacement.
    if (updatedProviderIds.has('codex')) void codexAppServerManager.recycle();
    invalidateAgentModelsCache();
    const state = cancelled ? checkedState : await checkProviderUpdates(input);
    const failed = results.filter((result) => !result.ok && !result.cancelled);
    const response = {
      ok: !cancelled && failed.length === 0,
      cancelled,
      operationId: operation.id,
      results,
      state,
      ...(failed.length > 0
        ? { error: failed.map((result) => result.error).filter(Boolean).join('\n') }
        : {}),
    };

    publishProviderUpdateProgress(operation, {
      status: cancelled ? 'cancelled' : failed.length > 0 ? 'failed' : 'completed',
      phase: cancelled ? 'cancelled' : failed.length > 0 ? 'error' : 'complete',
      message: cancelled
        ? 'Provider updates cancelled.'
        : failed.length > 0
          ? (response.error || 'Some provider updates failed.')
          : updateConfigs.length > 0
            ? 'Provider CLIs updated.'
            : 'Provider CLIs are already up to date.',
      current: completedUpdates,
      total: updateConfigs.length,
      percent: cancelled || failed.length > 0 ? null : 100,
    });
    return response;
  };

  operation.promise = run().catch((error) => {
    publishProviderUpdateProgress(operation, {
      status: operation.controller.signal.aborted ? 'cancelled' : 'failed',
      phase: operation.controller.signal.aborted ? 'cancelled' : 'error',
      message: operation.controller.signal.aborted
        ? 'Provider updates cancelled.'
        : getProcessErrorMessage(error),
      percent: null,
    });
    throw error;
  });
  try {
    return await operation.promise;
  } finally {
    if (activeProviderUpdate === operation) activeProviderUpdate = null;
  }
};

ipcMain.handle('providers:updateAll', (_event, input) =>
  runProviderUpdates(input, {
    repairProviderId: typeof input?.repairProviderId === 'string' ? input.repairProviderId : null,
  })
);

ipcMain.handle('providers:authenticate', async (event, input) => {
  const providerId = typeof input === 'string' ? input : input?.providerId;
  const methodId = typeof input === 'object' && input && typeof input.methodId === 'string' ? input.methodId : undefined;
  const headless = typeof input === 'object' && input && input.headless === true;
  const sender = event.sender;
  const { result, completion } = await authenticateProviderTool(providerId, {
    methodId,
    headless,
    ownerId: sender.id,
    onProgress: (payload) => {
      if (sender.isDestroyed()) return;
      const safeProgressUrl = payload?.url ? externalWebUrl(payload.url) : undefined;
      sender.send('providers:authProgress', {
        providerId,
        attemptId: payload?.attemptId,
        methodId: payload?.methodId,
        status: payload?.status,
        message: payload?.message,
        headless: Boolean(payload?.headless),
        noDisplay: Boolean(payload?.noDisplay),
        ssh: Boolean(payload?.ssh),
        ...(safeProgressUrl ? { url: safeProgressUrl } : {}),
        ...(typeof payload?.error === 'string' && payload.error ? { error: payload.error } : {}),
        ...(payload?.superseded ? { superseded: true } : {}),
      });
    },
  });
  // Antigravity's sign-in waits for a code the user pastes from the page
  // this link lands on (submitAuthCode below). Skip auto-launching a browser
  // in headless / SSH environments or when the user chose terminal sign-in.
  const safeAuthUrl = result?.url ? externalWebUrl(result.url) : null;
  if (result?.ok && result.codeRequired && safeAuthUrl && !result.headless && !result.noDisplay) {
    void shell.openExternal(safeAuthUrl).catch(() => {});
  }
  const safeResult =
    result && typeof result === 'object' && 'url' in result
      ? { ...result, url: safeAuthUrl ?? undefined }
      : result;
  if (result?.ok) {
    if (!result.codeRequired) {
      invalidateAgentModelsCache();
    }
    const generation = (providerAuthenticationGenerations.get(providerId) ?? 0) + 1;
    providerAuthenticationGenerations.set(providerId, generation);
    void waitForProviderAuthentication(providerId, completion).then((authenticated) => {
      if (providerAuthenticationGenerations.get(providerId) !== generation) return;
      providerAuthenticationGenerations.delete(providerId);
      if (!authenticated) return;
      if (providerId === 'antigravity') {
        clearCachedAntigravityAcpInfo({ keepAuthCapabilities: true });
        clearDiscoveredProviderModels('antigravity');
        void antigravitySessionManager.disposeAll();
      }
      if (providerId === 'grok') {
        clearDiscoveredProviderModels('grok');
        void grokSessionManager.disposeAll();
      }
      if (providerId === 'codex') {
        clearDiscoveredProviderModels('codex');
        void codexAppServerManager.recycle();
      }
      if (providerId === 'claude') {
        invalidateClaudeBinaryCache();
      }
      invalidateAgentModelsCache();
      clearProviderUsageLimitsCache([providerId]);
      // A focus scan may have sampled this CLI before the browser returned.
      // Never let the post-login refresh join that in-flight snapshot.
      providerDetectPromises.clear();
      providerUpdateCheckPromises.clear();
      sendToAllWindows('providers:authenticated', { providerId, verified: true });
      getAgentModels({ fresh: true, refreshClaude: providerId === 'claude' }).catch(() => {});
    });
  }
  return safeResult;
});

ipcMain.handle('providers:submitAuthCode', async (event, input) => {
  const attemptId = typeof input?.attemptId === 'string' ? input.attemptId : undefined;
  if (input?.providerId !== 'antigravity') {
    // The login process exits once the code is accepted, which completes the
    // wait started by providers:authenticate.
    return submitProviderLoginCode({
      providerId: input?.providerId, attemptId, ownerId: event.sender.id, code: input?.code,
    });
  }
  const result = await submitAntigravityLoginCode(input?.code, {
    attemptId,
    ownerId: event.sender.id,
  });
  if (result.ok) {
    // Supersede the background auth-completion poll so providers:authenticated
    // fires immediately and once across all windows.
    providerAuthenticationGenerations.set(
      'antigravity',
      (providerAuthenticationGenerations.get('antigravity') ?? 0) + 1
    );
    clearCachedAntigravityAcpInfo({ keepAuthCapabilities: true });
    clearDiscoveredProviderModels('antigravity');
    void antigravitySessionManager.disposeAll();
    invalidateAgentModelsCache();
    clearProviderUsageLimitsCache(['antigravity']);
    getAgentModels({ fresh: true }).catch(() => {});
    sendToAllWindows('providers:authenticated', { providerId: 'antigravity' });
  }
  return result;
});

ipcMain.handle('providers:cancelAuth', (event, input) => {
  const providerId = typeof input === 'string' ? input : input?.providerId;
  const attemptId =
    typeof input === 'object' && input && typeof input.attemptId === 'string' ? input.attemptId : undefined;
  return providerId === 'antigravity'
    ? cancelAntigravityLogin({ attemptId, ownerId: event.sender.id })
    : cancelProviderLogin({ providerId, attemptId, ownerId: event.sender.id });
});

ipcMain.handle('providers:logout', async (_event, providerId) => {
  const result = await logoutProviderTool(providerId);
  if (result.ok) {
    clearProviderUsageLimitsCache([providerId]);
  }
  if (result.ok && providerId === 'antigravity') {
    clearCachedAntigravityAcpInfo({ keepAuthCapabilities: true });
    clearDiscoveredProviderModels('antigravity');
    void antigravitySessionManager.disposeAll({ terminateBusy: true });
    invalidateAgentModelsCache();
    getAgentModels({ fresh: true }).catch(() => {});
    sendToAllWindows('providers:authenticated', { providerId: 'antigravity' });
  }
  if (result.ok && providerId === 'grok') {
    clearDiscoveredProviderModels('grok');
    void grokSessionManager.disposeAll({ terminateBusy: true });
    invalidateAgentModelsCache();
    getAgentModels({ fresh: true }).catch(() => {});
    sendToAllWindows('providers:authenticated', { providerId: 'grok' });
  }
  return result;
});

ipcMain.handle('providers:getAntigravityInfo', async (_event, input) => {
  const force = input?.force === true;
  const info = await getAntigravityProviderInfo({ force });
  if (force && info.tierChanged) {
    invalidateAgentModelsCache();
    getAgentModels({ fresh: true }).catch(() => {});
  }
  remoteAntigravityHealthCollector?.notifyPlanTierChanged?.();
  return info;
});

ipcMain.handle('antigravity:getOrchestratorConfig', async () => {
  const models = await getAgentModels().catch(() => []);
  const antigravityModels = models.filter((candidate) => candidate.providerId === 'antigravity');
  return readAntigravityOrchestratorConfig({ models: antigravityModels });
});

ipcMain.handle('antigravity:setOrchestratorConfig', async (_event, input) => {
  const models = await getAgentModels().catch(() => []);
  const antigravityModels = models.filter((candidate) => candidate.providerId === 'antigravity');
  const patch = {};
  if (input && typeof input === 'object') {
    if ('planner' in input && input.planner !== undefined) patch.planner = input.planner;
    if ('executor' in input && input.executor !== undefined) patch.executor = input.executor;
  }
  const result = await writeAntigravityOrchestratorConfig({
    ...patch,
    models: antigravityModels,
  });
  if (result.ok) {
    // Recycle idle warm Antigravity sessions immediately and retire busy ones
    // on release so subsequent sessions pick up the updated Orchestrator config.
    await antigravitySessionManager.disposeAll({ terminateBusy: false }).catch(() => {});
  }
  return result;
});

// fx connections (Settings → Providers → fx): subscription logins run fx's
// own browser sign-in, detached like other provider logins.
const fxLoginTargets = new Set(['codex', 'grok', 'vercel']);
ipcMain.handle('fx:getConnections', async () => {
  try {
    return { ok: true, connections: await readFxConnections() };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});
ipcMain.handle('fx:install', async (event) => {
  const result = await installFx();
  if (result.ok) {
    invalidateAgentModelsCache();
    if (!event.sender.isDestroyed()) event.sender.send('providers:authenticated', { providerId: 'fx' });
  }
  return result;
});
ipcMain.handle('fx:connect', async (event, target) => {
  if (!fxLoginTargets.has(target)) return { ok: false, error: `Unknown fx connection: ${target}` };
  try {
    const child = spawnInShell(['fx', 'login', target], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', FX_AUTO_UPGRADE: '0' },
    });
    const sender = event.sender;
    child.once('exit', (code) => {
      if (code !== 0) return;
      invalidateAgentModelsCache();
      if (!sender.isDestroyed()) sender.send('providers:authenticated', { providerId: 'fx' });
    });
    child.once('error', () => {});
    child.unref();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});
ipcMain.handle('fx:disconnect', async (_event, target) => {
  if (!fxLoginTargets.has(target)) return { ok: false, error: `Unknown fx connection: ${target}` };
  try {
    await runShellCommand(`fx logout ${target} </dev/null`, 15000, { FX_AUTO_UPGRADE: '0' });
    invalidateAgentModelsCache();
    sendToAllWindows('providers:authenticated', { providerId: 'fx' });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: getProcessErrorMessage(error) };
  }
});
ipcMain.handle('fx:setGatewayApiKey', async (_event, key) => {
  const value = typeof key === 'string' ? key.trim() : '';
  if (value && (value.length > 512 || /\s/.test(value))) {
    return { ok: false, error: 'That does not look like an AI Gateway API key.' };
  }
  try {
    await writeFxGatewayApiKey(value || null);
    invalidateAgentModelsCache();
    sendToAllWindows('providers:authenticated', { providerId: 'fx' });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
});

ipcMain.handle('appUpdate:getState', async () => appUpdateState);

ipcMain.handle('appUpdate:check', async (_event, input) =>
  checkForAppUpdate({ force: input?.force === true, background: input?.background === true })
);

ipcMain.handle('appUpdate:download', async () => {
  if (!app.isPackaged) return appUpdateState;
  const autoUpdater = await initializeAppUpdater();
  // downloadUpdate() fetches whatever the last check found, and that check
  // can be hours old — newer releases may have shipped since, and the feed's
  // signed download URLs expire minutes after each check. Re-check first so
  // we always download the latest version from a fresh URL.
  const checkResult = await autoUpdater.checkForUpdates();
  if (!checkResult?.isUpdateAvailable) return appUpdateState;
  const targetVersion = checkResult?.updateInfo?.version ?? null;
  if (targetVersion && targetVersion === appUpdateDownloadedVersion) {
    // This version is already downloaded and staged; go straight back to
    // "Restart to update" instead of fetching the same bytes again.
    return publishAppUpdateState({ status: 'downloaded', availableVersion: targetVersion, progress: null, error: null });
  }
  publishAppUpdateState({ status: 'downloading', progress: { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 }, error: null });
  await autoUpdater.downloadUpdate(checkResult.cancellationToken);
  return appUpdateState;
});

let appUpdateRestartRequested = false;

const restartForAppUpdate = async () => {
  if (appUpdateRestartRequested) return { ok: true };
  appUpdateRestartRequested = true;
  publishAppUpdateState({ status: 'restarting', progress: null, error: null });

  try {
    // "Downloaded" only means the zip is on disk; Squirrel still has to pull it
    // through electron-updater's proxy server and stage it. quitAndInstall()
    // before that finishes is swallowed — the click looks like a no-op — so
    // wait for the update to actually be installable first.
    const staged = await waitForAppUpdateStagedForInstall();
    if (!staged) {
      appUpdateRestartRequested = false;
      invalidateAppUpdateDownload();
      const error =
        appUpdateState.error ??
        'Durango Code could not prepare the update. Try downloading it again.';
      publishAppUpdateState({ status: 'error', progress: null, error });
      return { ok: false, error };
    }

    // Linux packages install before anything shuts down: the password prompt
    // can be dismissed or fail, and then the app keeps running as it was.
    const linuxInstall = await installDownloadedLinuxUpdate();
    if (linuxInstall && !linuxInstall.ok) {
      appUpdateRestartRequested = false;
      if (linuxInstall.cancelled) {
        publishAppUpdateState({ status: 'downloaded', progress: null, error: null });
        return { ok: false, error: 'The update was not installed.' };
      }
      publishAppUpdateState({ status: 'error', progress: null, error: linuxInstall.error });
      return { ok: false, error: linuxInstall.error };
    }

    await settleQuitBarrierForUpdate();
    if (linuxInstall) {
      relaunchApp(app);
      app.quit();
      return { ok: true };
    }
    const autoUpdater = await initializeAppUpdater();
    autoUpdater.quitAndInstall(false, true);
    return { ok: true };
  } catch (error) {
    appUpdateRestartRequested = false;
    publishAppUpdateState({ status: 'downloaded', progress: null, error: null });
    return { ok: false, error: error?.message ?? 'Could not restart to update' };
  }
};

ipcMain.handle('whatsNew:get', async () => getWhatsNew());

ipcMain.handle('whatsNew:dismiss', async () => {
  await markWhatsNewSeen();
  return { ok: true };
});

ipcMain.handle('app:exportDiagnostics', async (event) => {
  const day = new Date().toISOString().slice(0, 10);
  const result = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
    title: 'Export diagnostics',
    defaultPath: path.join(app.getPath('downloads'), `durango-code-diagnostics-${day}.txt`),
    filters: [{ name: 'Text', extensions: ['txt'] }],
  });
  if (result.canceled || !result.filePath) return { ok: true, saved: false };
  try {
    await fs.writeFile(result.filePath, await diagnosticsReport({ log: diagnosticsLog, app }), 'utf8');
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
  shell.showItemInFolder(result.filePath);
  return { ok: true, saved: true };
});

ipcMain.handle('appUpdate:restart', async () => {
  if (appUpdateState.status !== 'downloaded' && appUpdateState.status !== 'restarting') {
    return { ok: false, error: 'No update is ready to install' };
  }
  return restartForAppUpdate();
});

// --- Agent skills (Settings → Skills) -----------------------------------------

const registeredSkillProjectDirs = async () => {
  await storageSaveQueue.catch(() => {});
  const persistedPaths = await trustedDurangoProjectPaths();
  const threadsIndex = await readThreadsIndex().catch(() => null);
  const workspacePaths = Array.isArray(threadsIndex?.entries)
    ? threadsIndex.entries
        .map((entry) => entry?.shell?.durangoWorkspace?.workingDir ?? entry?.shell?.durangoWorkspace?.path)
        .filter(isPathInput)
    : [];
  return [...new Set([...persistedPaths, ...workspacePaths])];
};

const resolveRegisteredSkillProjectDir = async (projectDir, allowedProjectDirs) => {
  if (typeof projectDir !== 'string' || !projectDir.trim()) return undefined;
  const targetReal = await fs.realpath(path.resolve(projectDir.trim())).catch(() => null);
  if (!targetReal) return undefined;
  for (const candidate of allowedProjectDirs) {
    const candidateReal = await fs.realpath(path.resolve(candidate)).catch(() => null);
    if (candidateReal && candidateReal === targetReal) return candidateReal;
  }
  return undefined;
};

const {
  listSkillsForRemote,
  setSkillEnabledForRemote,
  installSkillBundleForRemote,
  stopSkillsWatcher,
} = registerSkillsIpc({
  getBundledSkillsReady: () => ensureBundledSkillsReady(),
  registeredSkillProjectDirs,
  resolveRegisteredSkillProjectDir,
  onSkillsMutated: notifySkillChange,
  sendToAllWindows,
  pushSkillToRemote,
});
stopSkillsWatcherRef = stopSkillsWatcher;

// --- MCP servers (Settings → Skills & MCPs) ----------------------------------

ipcMain.handle('mcps:list', async () => listMcps());

ipcMain.handle('mcps:setEnabled', async (_event, input) =>
  setMcpEnabled({ id: input?.id, enabled: input?.enabled })
);

// MCP servers connected to Orion itself (any provider, @-mentionable).
ipcMain.handle('orionMcps:list', async () => listOrionMcps());
ipcMain.handle('accountConnectors:list', async () => ({
  ...(await accountConnectors.list()),
  manageUrl: new URL('/?settings=connectors', await durangoClient.baseUrl()).toString(),
}));
ipcMain.handle('orionMcps:add', async (_event, input) => addOrionMcp(input));
ipcMain.handle('orionMcps:update', async (_event, input) => updateOrionMcp(input));
ipcMain.handle('orionMcps:remove', async (_event, input) => removeOrionMcp(input));
ipcMain.handle('orionMcps:reconnect', async (_event, input) => reconnectOrionMcp(input));
ipcMain.handle('orionMcps:cancelSignIn', async (_event, input) => cancelOrionMcpSignIn(input?.id, input?.operationId));
// MCP servers connected to Claude Code or Codex directly, and sharing one
// into Orion so every provider loads it.
const codexMcpRuntime = createCodexMcpRuntime({
  manager: codexAppServerManager,
  openExternal: (url) => openExternalWebUrl(url, (target) => shell.openExternal(target)),
  version: app.getVersion(),
});
ipcMain.handle('codexMcp:runtime', async (event, input) => {
  if (!mainWindowWebContentsIds.has(event.sender.id) || event.senderFrame !== event.sender.mainFrame) {
    return { ok: false, error: 'Open MCP settings in the main window.' };
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  event.sender.once('destroyed', stop);
  try {
    return await codexMcpRuntime(input, controller.signal);
  } finally {
    event.sender.off('destroyed', stop);
  }
});
ipcMain.handle('providerMcps:list', async (_event, input) => listProviderMcps(input));
ipcMain.handle('providerMcps:share', async (_event, input) => shareProviderMcp(input));

// MCP Apps (SEP-1865 / io.modelcontextprotocol/ui): fetch `ui://` HTML
// resources, register isolated `durango-mcp-app://` views, and execute
// handle-bound app-initiated `tools/call` actions safely in main.
const resolveAccountConnectorForMcpApp = async (serverName) => {
  const connectors = await accountConnectors.forRun({ taken: [] }).catch(() => []);
  return connectors.find((entry) => entry.name === serverName) ?? null;
};

ipcMain.handle('mcpApps:readResource', async (_event, input) =>
  readMcpAppResource(input, {
    clientVersion: app.getVersion(),
    readFromBridgeSession: readMcpResourceFromBridgeSession,
    resolveOrionServer: resolveOrionMcpServerConnection,
    resolveAccountConnector: resolveAccountConnectorForMcpApp,
    resolveProviderServer: resolveProviderMcpConnection,
    redact: redactSecrets,
  })
);

ipcMain.handle('mcpApps:createFrame', async (_event, input) =>
  createMcpAppFrame(input, { redact: redactSecrets })
);
ipcMain.handle('mcpApps:revokeFrame', async (_event, input) => ({
  ok: revokeMcpAppFrame(input?.viewToken),
}));
ipcMain.handle('mcpApps:revokeToolApproval', async (_event, input) => ({
  ok: revokeMcpAppToolApproval(input),
}));
ipcMain.handle('mcpApps:callTool', async (_event, input) =>
  callMcpAppTool(input, {
    clientVersion: app.getVersion(),
    listFromBridgeSession: listMcpToolsFromBridgeSession,
    callFromBridgeSession: callMcpToolFromBridgeSession,
    resolveOrionServer: resolveOrionMcpServerConnection,
    resolveAccountConnector: resolveAccountConnectorForMcpApp,
    resolveProviderServer: resolveProviderMcpConnection,
    redact: redactSecrets,
  })
);

// --- Dev servers (Settings → Dev Servers) --------------------------------------

ipcMain.handle('devServers:list', async (_event, input) => {
  // Snapshot the live registries here — the scanner module stays free of
  // main.js state. Ancestry roots: agent CLI children and thread PTYs.
  const agentPidThreads = [];
  for (const run of activeAgentRuns.values()) {
    if (run?.child?.pid) agentPidThreads.push({ pid: run.child.pid, threadId: run.threadId });
  }
  const terminalPidThreads = [];
  for (const [threadId, session] of terminalSessions) {
    if (session?.pty?.pid && !session.exited) terminalPidThreads.push({ pid: session.pty.pid, threadId });
  }
  // Claude SDK sessions spawn their CLI internally (no pid we can see), so
  // they contribute a cwd match instead of an ancestry root.
  const sessionThreadCwds = [];
  for (const [threadId, session] of claudeSdkSessions) {
    if (session?.projectPath && !session.ended && !session.disposed) {
      sessionThreadCwds.push({ cwd: session.projectPath, threadId });
    }
  }
  return listDevServers({
    roots: Array.isArray(input?.roots) ? input.roots.filter((root) => typeof root === 'string') : [],
    agentPidThreads,
    terminalPidThreads,
    sessionThreadCwds,
  });
});

ipcMain.handle('devServers:open', async (_event, input) => {
  try {
    await openExternalWebUrl(devServerUrlForPort(input?.port), (target) => shell.openExternal(target));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

ipcMain.handle('devServers:kill', async (_event, input) =>
  killDevServers({ targets: Array.isArray(input?.targets) ? input.targets : [] })
);

// Usage view: token usage from the agents' session logs on this machine,
// priced at API list prices (src/main/usage-stats.js). The first scan reads
// every log (seconds for gigabytes); later ones read only what was appended.
configureUsageLimits(() => app.getPath('userData'));
let usageModulesPromise = null;
const loadUsageModules = () => {
  usageModulesPromise ??= Promise.all([
    import('./main/usage-stats.js'),
    import('./main/usage-pricing.js'),
  ])
    .then(([stats, pricing]) => ({ ...stats, ...pricing }))
    .catch((error) => {
      usageModulesPromise = null;
      throw error;
    });
  return usageModulesPromise;
};
let usageStore = null;
const getUsageStore = async () => {
  if (!usageStore) {
    const { createUsageStore } = await loadUsageModules();
    usageStore ??= createUsageStore({
      cacheFile: path.join(app.getPath('userData'), 'usage-cache.json'),
      onProgress: (progress) => {
        for (const window of getAppWindows()) {
          window.webContents.send('usage:progress', progress);
        }
      },
    });
  }
  return usageStore;
};

const USAGE_RANGES = new Set(['24h', '7d', '30d', '90d']);
const USAGE_SOURCES = new Set(['all', 'durango', 'thread', 'subagent', 'bot', 'other']);

ipcMain.handle('usage:report', async (_event, input) => {
  try {
    const userData = app.getPath('userData');
    const {
      loadUsagePrices,
      refreshUsagePrices,
      buildUsageReport,
      usagePricesInfo,
      latestCodexLimits,
    } = await loadUsageModules();
    await loadUsagePrices(userData);
    void refreshUsagePrices(userData);
    const store = await getUsageStore();
    await store.scan({ force: input?.refresh === true });
    const links = new Map();
    for (const link of Array.isArray(input?.links) ? input.links : []) {
      if (typeof link?.sessionId !== 'string' || !link.sessionId) continue;
      if (link.kind === 'thread' || link.kind === 'subagent') links.set(link.sessionId, link.kind);
    }
    const report = buildUsageReport(store.entries(), {
      range: USAGE_RANGES.has(input?.range) ? input.range : '7d',
      provider: typeof input?.provider === 'string' ? input.provider : 'all',
      source: USAGE_SOURCES.has(input?.source) ? input.source : 'all',
      links,
    });
    return {
      ok: true,
      report: {
        ...report,
        generatedAt: Date.now(),
        prices: usagePricesInfo(),
        limits: { claude: claudeRateLimits(), codex: latestCodexLimits(store.entries()) },
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});

// Limits read live from Claude Code's, Codex's, Antigravity's (`agy usage --json`),
// and Grok's own quota endpoints or CLIs (provider-usage-limits.js).
ipcMain.handle('usage:liveLimits', async (_event, input) => {
  try {
    configureCodexLiveLimits(codexAppServerManager, app.getVersion?.() ?? '0.0.0');
    return {
      ok: true,
      limits: await readProviderUsageLimits({
        force: input?.force === true,
        ...(Array.isArray(input?.providers) ? { providers: input.providers.filter((id) => typeof id === 'string') } : {}),
      }),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
});
