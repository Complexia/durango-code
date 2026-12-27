import { remoteModelEfforts, remoteThreadRuntime } from '../../app/remote-control-policy.ts';
import { app, ipcMain, net, Notification, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { getCloudRepoLink } from '../../cloud-sync.js';
import { withClaudeEnv } from '../claude-env.js';
import { createClaudeInputQueue, loadClaudeSdk, loadZod, resolveClaudeBinary } from '../claude-driver.js';
import { spawnCodexServerProcess } from '../codex-server-process.js';
import { CHAT_TOOLS_SERVER_NAME, registerBotToolsBridge, registerMcpBridgeForRun, writeMuseMcpConfigRoot } from '../mcp-bridge.js';
import { providerDefersMcpToolsNatively } from '../thread-reader-routing.js';
import { DurangoError, accountKeyOf } from '../durango-client.js';
import { activeAgentRuns } from '../run-registry.js';
import { createDispatchWorker, dispatchOrigin, dispatchSourceLabel, dispatchSourceUrl, isProjectAllowed, normalizeDispatchSettings } from '../durango-dispatch.js';
import { BOT_MCP_SERVER, createBotReplyWorker, createBotSessionStore, createClaudeLaneRunner, createClaudeOneShot, createWarmClaudeProcesses, normalizeBotSettings } from '../bot-replies.js';
import { createBotAttachmentManager } from '../bot-attachments.js';
import { BOT_ALL_PROVIDERS, availableLocalBotProviders, grokOrMuseBotEffort, harnessModelFor, isBotProviderAllowed, localBotModelIds } from '../bot-harness-models.js';
import { createAcpBotHarness, createCodexBotHarness, createHarnessLaneRunner, createMuseBotHarness, createWarmHarnessProcesses } from '../bot-harness-lanes.js';
import { activeHarnessCooldowns, computeBotQuotaHealth } from '../bot-quota-health.js';
import {
  CHAT_INFERENCE_PROVIDERS,
  createChatInferenceSessionStore,
  normalizeChatInferenceSettings,
  runChatInferenceTurn,
} from '../chat-inference-harnesses.js';
import { createChatInferenceWorker } from '../chat-inference-worker.js';
import { museAuthFilePath } from '../provider-updates.js';
import { getCachedAntigravityAcpInfo } from '../antigravity-models-probe.js';
import { createDispatchRendererCommandRequester } from '../headless-dispatch.js';
import { getCachedProviderUsageLimits } from '../provider-usage-limits.js';
import { claudeRateLimits } from '../usage-limits.js';
import { createLocalBotEngine } from '../local-bots.js';
import { createBotThreadTools, withThreadReportFooter } from '../bot-thread-tools.js';
import { clipMiddle, compactFileLinks } from '../../report-clip.js';
import { botThreadTitle } from '../bot-thread-title.js';
import { createDeployWatcher, createSourceConfigFetcher, createSourceDeploysFetcher, normalizeDeployWatcherSettings, startBundledDeployRunner } from '../durango-deploy-watcher.js';
import { createDurangoRealtimeClient } from '../durango-realtime.js';
import { readThreadById, readThreadsIndex } from '../thread-storage.js';
import { antigravityReasoningEffortForModel, antigravityWireModelId, clampReasoningEffort, codexReasoningEffortForModel, getAgentModels, listAgentModelsWithAvailability, onAgentModelsChanged, resolveLegacyAntigravityModelId } from '../models.js';
import { killAgentChild } from '../run-registry.js';
import { execFileAsync, shellPathSyncPromise, spawnSpecForArgv, withLoginShellEnv } from '../shell-env.js';
import { readMcpRuntimeConfig } from '../mcps.js';
import { claudeOrionMcpServers, resolveOrionMcpsForRun } from '../orion-mcps.js';
import { readCachedCodexConfigured, withoutClaudeNativeMcps, withoutCodexNativeMcps } from '../provider-mcps.js';
import { sendToAllWindows, getAppWindows } from '../events.js';
import { externalWebUrl } from '../linked-navigation.js';
import { canControlRemoteMachines, fetchRemoteSnapshot, fetchRemoteThread, getRemoteControlState, remoteUserAction, setRemoteThreadState, stopRemoteTurn, steerRemoteTurn } from '../remote-control.js';
import { formatThreadForAgent, readThreadForAgent } from '../thread-reader.js';
import { bundledCliEntry, bundledCliError, bundledCliVersion, cliUsesOrigin, readCliCredential, runBundledCli } from '../bundled-cli.js';
import { openBuildProject } from '../build-links.js';
import { cliSupportsClone, createSourceCheckout } from '../source-checkout.js';
import { durangoWorkspaceStatus } from '../durango-workspaces.js';

export function registerDurangoIpc({
  accountConnectors,
  buildOpenLinks,
  isBuildWindow,
  clearAccountSession,
  cloudErrorMessage,
  codexAppServerManager = null,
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
  recheckAccountSessionIfSignedIn = () => {},
  getRemoteCommandRenderer,
  ensureRemoteCommandRenderer = null,
  getAntigravityOptions = null,
  getRemoteControlReady,
  signInBundledCli,
  startDesktopAuth,
  verifyAccountSession,
  getBotsIpc,
}) {
  // --- Durango Chat dispatch: agents started from chat (Phase 5) -------------------
  // src/main/durango-dispatch.js runs the claim loop; threads are created by
  // the renderer through the remote-control command bridge (same runTurn path
  // as a paired controller), so the renderer stays authoritative.

  const {
    request: requestDispatchRendererCommand,
    isCommand: isDispatchRendererCommand,
    claim: claimDispatchRendererCommand,
    resolve: resolveDispatchRendererCommand,
  } = createDispatchRendererCommandRequester({
    dispatchRemoteCommand,
    ensureRenderer: ensureRemoteCommandRenderer,
    readDispatchThread: readThreadById,
  });

  let dispatchMachineName = null;
  const getDispatchMachineName = async () => {
    if (dispatchMachineName) return dispatchMachineName;
    if (process.platform === 'darwin') {
      try {
        const { stdout } = await execFileAsync('scutil', ['--get', 'ComputerName'], { timeout: 3000 });
        if (stdout.trim()) dispatchMachineName = stdout.trim();
      } catch {}
    }
    dispatchMachineName ??= os.hostname().replace(/\.local$/i, '') || 'Mac';
    return dispatchMachineName;
  };

  // Notifications must stay referenced until clicked or closed, or Electron can
  // garbage-collect them and drop the click handler.
  const dispatchNotifications = new Set();
  const focusThreadInWindow = (threadId) => {
    const win = getAppWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      if (process.platform === 'darwin') app.focus({ steal: true });
    }
    sendToAllWindows('durango:focusThread', { threadId });
  };
  const notifyDispatchStarted = ({ dispatch, project, threadId }) => {
    if (!Notification.isSupported()) return;
    const firstLine = String(dispatch?.prompt ?? '').trim().split('\n')[0] ?? '';
    const notification = new Notification({
      title: `${dispatchSourceLabel(dispatch)} started an agent in ${project?.name ?? 'a project'}`,
      body: firstLine.length > 140 ? `${firstLine.slice(0, 139)}…` : firstLine,
    });
    dispatchNotifications.add(notification);
    const forget = () => dispatchNotifications.delete(notification);
    notification.on('click', () => {
      forget();
      focusThreadInWindow(threadId);
    });
    notification.on('close', forget);
    notification.show();
  };

  const dispatchProjectsWithRepoIds = async (projects) =>
    Promise.all(
      (Array.isArray(projects) ? projects : [])
        .filter((project) => typeof project?.id === 'string' && typeof project?.name === 'string')
        .map(async (project) => ({
          id: project.id,
          name: project.name,
          path: typeof project.path === 'string' ? project.path : null,
          // Published projects carry their Durango Cloud repo id in git config.
          repoId: project.path ? ((await getCloudRepoLink(project.path).catch(() => null))?.repoId ?? null) : null,
        }))
    );

  const isDispatchSignedIn = async () => {
    if (durangoMock) return true;
    const session = await readAccountSession().catch(() => null);
    return Boolean(session?.token) && !(session.expiresAt && Date.parse(session.expiresAt) <= Date.now());
  };

  // Projects as the renderer last reported them (durango:configure), for
  // finding an existing checkout of a Source repository before cloning it.
  let configuredProjects = [];

  const existingSourceProject = async (repoId) =>
    (await dispatchProjectsWithRepoIds(configuredProjects)).find(
      (project) => project.repoId === repoId && project.path && existsSync(project.path)
    ) ?? null;

  const readBuildUser = async () => {
    const session = await readAccountSession().catch(() => null);
    if (!session?.token || (session.expiresAt && Date.parse(session.expiresAt) <= Date.now())) return null;
    return session.user?.id ?? null;
  };
  ipcMain.handle('build:takeOpenRequest', async (event) => {
    if (!isBuildWindow(event) || !buildOpenLinks.hasPending()) return null;
    return buildOpenLinks.take(event.sender, readBuildUser);
  });
  ipcMain.handle('build:answerOpenRequest', async (event, projectId, accepted) => {
    const request = isBuildWindow(event) && buildOpenLinks.answer(event.sender, projectId, accepted);
    if (!request) return { ok: false, error: 'Open the project again from Durango Build.' };
    try {
      const result = await openBuildProject({
        projectId: request.projectId, userId: request.userId,
        readUser: readBuildUser,
        prepareCli: async () => cliUsesOrigin(getDurangoWebUrl().toString()) && (await signInBundledCli()).signedIn,
        readCliUser: async () => (await readCliCredential())?.user?.id ?? null,
        runCli: runBundledCli,
        findProject: existingSourceProject,
        readRepoId: async (dir) => (await getCloudRepoLink(dir).catch(() => null))?.repoId ?? null,
        signal: request.signal,
      });
      return request.signal.aborted ? { ok: false, error: 'Opening the project was cancelled.' } : result;
    } finally {
      request.dispose();
    }
  });

  // Clones a Durango Source repository this machine doesn't have and adds it as
  // a project (main/source-checkout.js), for runs started from Durango or a
  // paired machine. Only with a bundled CLI that has `clone`.
  const checkoutSourceProject = createSourceCheckout({
    runCli: runBundledCli,
    cliError: bundledCliError,
    prepareCli: async () => {
      await installBundledCli();
      const signIn = await signInBundledCli();
      if (!signIn.signedIn && !(await readCliCredential().catch(() => null))) {
        throw new Error(signIn.error || 'Sign in to Durango Code to clone from Durango Source.');
      }
    },
    existingProject: existingSourceProject,
    addProject: async ({ name, path: projectPath }) => {
      const result = await requestDispatchRendererCommand(
        {
          kind: 'addProject',
          projectName: name,
          projectPath,
          source: { machineId: 'durango-source', machineName: 'Durango Source' },
        },
        60_000
      );
      return result?.ok && result.projectId ? { id: result.projectId } : { error: result?.error };
    },
  });
  const sourceCheckoutAvailable = () => Boolean(bundledCliEntry()) && cliSupportsClone(bundledCliVersion());

  // The models dispatched runs may use, with the effort levels each takes. The
  // worker reads this before every claim (to register changes), so it is cached
  // and refreshed every few minutes or when the catalog changes.
  const DISPATCH_MODELS_TTL_MS = 5 * 60_000;
  let dispatchModelsCache = null;
  let onDispatchModelsInvalidated = () => {};
  onAgentModelsChanged(() => {
    dispatchModelsCache = null;
    onDispatchModelsInvalidated();
  });
  const listDispatchModels = async () => {
    if (dispatchModelsCache && Date.now() - dispatchModelsCache.at < DISPATCH_MODELS_TTL_MS) return dispatchModelsCache.models;
    const models = (await listAgentModelsWithAvailability())
      .filter((model) => typeof model?.id === 'string' && remoteThreadRuntime(model.id) === 'agent')
      .map((model) => ({
        id: model.id,
        label: String(model.label || model.id),
        slug: typeof model.slug === 'string' ? model.slug : undefined,
        providerId: typeof model.providerId === 'string' ? model.providerId : undefined,
        provider: String(model.providerLabel || model.providerId || ''),
        efforts: remoteModelEfforts(model),
        available: model.available !== false,
        ...(typeof model.unavailableReason === 'string' ? { unavailableReason: model.unavailableReason } : {}),
      }));
    dispatchModelsCache = { at: Date.now(), models };
    return models;
  };

  // Durango bot replies on this machine's Claude Code (src/main/bot-replies.js):
  // offered while Claude models are available here (the same check the model
  // list uses), and run exactly while dispatch runs.
  const botRepliesAvailable = async () =>
    (await listDispatchModels()).some((model) => model.providerId === 'claude' && model.available !== false);

  // Shared realtime wakeup client: demand-driven (no socket while all
  // consumers are disabled or signed out). Workers slow down polling only when
  // their exact topic is actively subscribed, reverting immediately on drop.
  const durangoRealtime = createDurangoRealtimeClient({
    readSession: () => readAccountSession(),
    baseUrl: () => getDurangoWebUrl().toString(),
    isPackaged: () => app.isPackaged,
    isOnline: () => net.isOnline(),
    onRevoked: () => {
      void recheckAccountSessionIfSignedIn();
    },
  });

  const dispatchWorker = createDispatchWorker({
    client: durangoClient,
    getMachineId: () => getDurangoDeviceId(),
    getMachineName: () => getDispatchMachineName(),
    platform: process.platform,
    isSignedIn: isDispatchSignedIn,
    activeThreadIds: () => Array.from(activeAgentRuns.values(), run => run.threadId),
    isOnline: () => net.isOnline(),
    isRealtimeSubscribed: () => durangoRealtime.isTopicSubscribed('dispatch'),
    canStart: () =>
      Boolean(
        (getRemoteCommandRenderer() && !getRemoteCommandRenderer().isDestroyed()) ||
          typeof ensureRemoteCommandRenderer === 'function'
      ),
    checkoutProject: sourceCheckoutAvailable() ? checkoutSourceProject : null,
    getThread: async (threadId) => {
      const thread = await readThreadById(threadId);
      if (!thread) return undefined;
      return {
        projectId: typeof thread.projectId === 'string' ? thread.projectId : null,
        accessMode: typeof thread.accessMode === 'string' ? thread.accessMode : undefined,
      };
    },
    listModels: listDispatchModels,
    startRun: ({ dispatch, project, threadId, prompt, accessMode, modelId, reasoningEffort, threadAccess, authorized }) =>
      requestDispatchRendererCommand({
        kind: 'runTurn',
        ...(typeof dispatch.persistent === 'boolean' ? { persistent: dispatch.persistent } : {}),
        ...(threadId ? { threadId } : { projectId: project.id }),
        prompt: prompt.slice(0, 200_000),
        ...(modelId ? { modelId } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        accessMode,
        source: { machineId: 'durango-chat', machineName: dispatchSourceLabel(dispatch) },
        durangoDispatch: {
          id: dispatch.id,
          ...(dispatch.claimAttempt ? { claimAttempt: dispatch.claimAttempt } : {}),
          origin: dispatchOrigin(dispatch),
          ...(dispatch.botId ? { botId: dispatch.botId } : {}),
          ...(typeof dispatch.bot === 'string' && dispatch.bot.trim() ? { botName: dispatch.bot.trim().slice(0, 80) } : {}),
          sourceLabel: dispatchSourceLabel(dispatch),
          followUp: Boolean(threadId),
          sourceUrl: dispatchSourceUrl(dispatch),
          hasSourceChat: Boolean(dispatch.sourceChat?.threadId),
          requestedAccessMode: dispatch.accessMode,
          ...(threadAccess ? { threadAccess } : {}),
        },
      }, undefined, authorized),
    steerRun: (command, authorized, commit) =>
      requestDispatchRendererCommand(command, 30_000, authorized, commit),
    setPersistence: (threadId, persistent, applyNow, callerAccessMode, liveDispatchId, authorized) =>
      requestDispatchRendererCommand({ kind: 'setDispatchPersistence', threadId, persistent, applyNow, callerAccessMode, liveDispatchId }, 30_000, authorized),
    stopRun: (threadId, stopDispatchId) =>
      requestDispatchRendererCommand(
        { kind: 'stopTurn', threadId, stopDispatchId, source: { machineId: 'durango-chat', machineName: 'Durango Chat' } },
        30_000
      ),
    notify: notifyDispatchStarted,
    onStateChange: (state) => sendToAllWindows('durango:dispatchState', state),
  });

  // The projects a bot reply here may see and work in: this machine's Durango
  // Code projects, limited to the ones allowed for Durango (Settings → Durango).
  let botAllowedProjectIds = normalizeDispatchSettings(null).allowedProjectIds;
  // Projects whose folder is gone (moved or deleted) are left out: a reply
  // can't work there, and Claude Code refuses a missing extra directory.
  const botProjects = () =>
    configuredProjects.filter(
      (project) =>
        typeof project?.id === 'string' &&
        typeof project?.path === 'string' &&
        isProjectAllowed(project.id, botAllowedProjectIds) &&
        existsSync(project.path)
    );

  // Each bot's Claude Code session, resumed by its next reply here (bot-sessions.js).
  const botSessions = createBotSessionStore({
    dir: () => path.join(app.getPath('userData'), 'bots', '.sessions'),
    log: (...args) => console.warn('[bot sessions]', ...args),
  });
  // A bot's Claude Code process, left running for two minutes after a reply so
  // the bot's next message goes straight into it (bot-replies.js).
  const botWarmProcesses = createWarmClaudeProcesses({ log: (...args) => console.info('[bot replies]', ...args) });
  // Warm process pool for Antigravity (`agy acp`) and Codex (`codex app-server`) bot lanes.
  const botWarmHarnessProcesses = createWarmHarnessProcesses({ log: (...args) => console.info('[bot replies]', ...args) });
  let currentBotSettings = normalizeBotSettings(null);
  let lastAvailableProviders = [];

  // Local staging + background cloud upload for files attached to bot messages.
  // Replies on this Mac read the local copy straight away; cloud/other machines
  // get the background upload.
  const botAttachments = createBotAttachmentManager({
    stagingDir: () => path.join(app.getPath('userData'), 'bots', 'staged-attachments'),
    client: durangoClient,
    onChange: (status) => sendToAllWindows('bots:attachmentStatus', status),
  });
  void app.whenReady().then(() => botAttachments.pruneStagedFiles().catch(() => {}));

  // Same MCP servers a Durango Code thread on this machine gets: Durango Code's
  // enabled servers (orion-mcps.js) plus the Durango account's connectors
  // (account-connectors.js, e.g. durango-notion), minus servers the provider's
  // own config already loads. Best effort: a failing lookup never fails a reply.
  const resolveBotMcpServers = async ({ providerId, cwd, signal } = {}) => {
    const orionMcps = await resolveOrionMcpsForRun([], { signal }).catch(() => ({ servers: [], needsSignIn: [] }));
    const accountMcps = await accountConnectors.forRun({
      taken: orionMcps.servers.map((server) => server.name),
    });
    const combined = [...orionMcps.servers, ...accountMcps].filter(
      (server) => server?.name && server.name !== BOT_MCP_SERVER
    );
    if (combined.length === 0) return [];
    if (providerId === 'claude') {
      return withoutClaudeNativeMcps(combined, cwd).catch(() => combined);
    }
    if (providerId === 'codex') {
      const options = { cwd, shellCwd: os.homedir(), configArgs: [] };
      if (accountMcps.length === 0) return withoutCodexNativeMcps(orionMcps.servers, options).catch(() => orionMcps.servers);
      try {
        return await withoutCodexNativeMcps(combined, options);
      } catch {
        return withoutCodexNativeMcps(orionMcps.servers, options).catch(() => orionMcps.servers);
      }
    }
    return combined;
  };

  const claudeBotLaneRunner = createClaudeLaneRunner({
    loadSdk: loadClaudeSdk,
    loadZod,
    resolveBinary: resolveClaudeBinary,
    createInputQueue: createClaudeInputQueue,
    botsDir: () => path.join(app.getPath('userData'), 'bots'),
    getProjects: botProjects,
    getMcpServers: async ({ cwd, signal }) =>
      claudeOrionMcpServers(await resolveBotMcpServers({ providerId: 'claude', cwd, signal })),
    resolveLocalAttachment: (item) => botAttachments.resolveLocalPath(item),
    sessions: botSessions,
    warmProcesses: botWarmProcesses,
  });

  // Bot replies on a model that isn't Claude run on this machine's harness for
  // it (bot-harness-lanes.js): Codex for GPT, Antigravity for Gemini, Grok and
  // Muse, each through its own supported interface. The bot's tools come from
  // a `durango_bot` MCP server on the app's bridge (mcp-bridge.js).
  // A harness that just failed for a reason a retry won't fix soon (signed out,
  // a usage limit) is left out of this machine's presence for a while, so
  // Durango sends those bots' replies elsewhere meanwhile.
  const BOT_HARNESS_DOWN_MS = 10 * 60_000;
  const botHarnessDownUntil = new Map(); // providerId -> { until, reason }
  const isBotHarnessDown = (providerId) => (botHarnessDownUntil.get(providerId)?.until ?? 0) > Date.now();
  const getBotHarnessCooldowns = () => activeHarnessCooldowns(botHarnessDownUntil);
  // Quota limits are fetched on demand when the user opens Settings → Usage;
  // bots read whatever is already cached in memory plus live rate-limit
  // cooldowns without polling provider CLIs in the background.
  const getBotQuotaHealth = () =>
    computeBotQuotaHealth({
      providerLimits: getCachedProviderUsageLimits(),
      claudeSdkLimits: claudeRateLimits(),
      harnessCooldowns: botHarnessDownUntil,
    });
  const getAvailableBotProviders = async () => {
    const models = await listDispatchModels().catch(() => []);
    const providers = availableLocalBotProviders(models, {
      down: isBotHarnessDown,
      allowedProviders: currentBotSettings.allowedBotProviders,
    });
    lastAvailableProviders = providers;
    return providers;
  };
  // Each harness runs under the supervisor Codex threads use
  // (codex-server-process.js): it owns the whole process group (the native
  // binary behind a JS launcher, the bot tools' MCP shim) and reaps it when the
  // reply ends, and also when this app quits or is killed (its IPC lease closes).
  const spawnBotHarness = (argv, { cwd, env } = {}) => {
    const childEnv = withClaudeEnv(
      withLoginShellEnv(process.env, { overrides: { FORCE_COLOR: '0', NO_COLOR: '1', ...(env ?? {}) } })
    );
    const spec = spawnSpecForArgv(argv, { env: childEnv });
    const child = spawnCodexServerProcess(spec.command, spec.args, {
      cwd: cwd || os.homedir(),
      env: childEnv,
    });
    // SIGTERM to the supervisor (it reaps the group), SIGKILL if it lingers (run-registry.js).
    const kill = child.kill.bind(child);
    child.kill = (signal) => (signal ? kill(signal) : (killAgentChild(child), true));
    return child;
  };
  const resolveBotHarnessModel = async (lane) => {
    const found = harnessModelFor(await listDispatchModels(), lane.modelId, {
      allowedProviders: currentBotSettings.allowedBotProviders,
    });
    if (!found || isBotHarnessDown(found.providerId)) return null;
    const models = await getAgentModels();
    const model = models.find((candidate) => candidate.id === found.model.id);
    if (!model) return null;
    const wanted = lane.reasoningEffort || null;
    switch (found.providerId) {
      case 'codex':
        return { providerId: 'codex', model, effort: codexReasoningEffortForModel(model, wanted) };
      case 'antigravity': {
        const effort = antigravityReasoningEffortForModel(model, wanted) ?? null;
        return { providerId: 'antigravity', model: { ...model, acpModelId: antigravityWireModelId(model, effort) }, effort };
      }
      case 'grok':
      case 'muse':
        return { providerId: found.providerId, model, effort: grokOrMuseBotEffort(found.providerId, model, wanted, clampReasoningEffort) };
      default:
        return null;
    }
  };
  const harnessBotLaneRunner = createHarnessLaneRunner({
    resolveModel: resolveBotHarnessModel,
    harnesses: {
      codex: createCodexBotHarness({
        spawnProcess: spawnBotHarness,
        clientVersion: app.getVersion(),
        getMcpRuntimeConfig: ({ cwd }) =>
          readMcpRuntimeConfig({ cwd, shellCwd: os.homedir(), configArgs: [] }).catch(() => ({})),
      }),
      antigravity: createAcpBotHarness({
        provider: 'antigravity',
        spawnProcess: spawnBotHarness,
        clientVersion: app.getVersion(),
        getAntigravityOptions,
      }),
      grok: createAcpBotHarness({
        provider: 'grok',
        spawnProcess: spawnBotHarness,
        clientVersion: app.getVersion(),
      }),
      muse: createMuseBotHarness({
        spawnProcess: spawnBotHarness,
        // Muse reads MCP servers only from its settings file: a private config root per reply.
        museEnv: async (mcp) => {
          const root = mcp ? await writeMuseMcpConfigRoot(mcp, { serverName: 'durango_bot' }) : null;
          return root ? { XDG_CONFIG_HOME: root } : {};
        },
      }),
    },
    registerTools: ({ tools, call, userServers }) => registerBotToolsBridge({ tools, call, userServers }),
    botsDir: () => path.join(app.getPath('userData'), 'bots'),
    getProjects: botProjects,
    getMcpServers: ({ providerId, cwd, signal }) => resolveBotMcpServers({ providerId, cwd, signal }),
    getAntigravityOptions,
    resolveLocalAttachment: (item) => botAttachments.resolveLocalPath(item),
    sessions: botSessions,
    warmProcesses: botWarmHarnessProcesses,
    onUnavailable: (providerId, reason) => {
      const until = Date.now() + BOT_HARNESS_DOWN_MS;
      const cleanReason = String(reason ?? 'Temporarily unavailable').trim().slice(0, 240);
      botHarnessDownUntil.set(providerId, { until, reason: cleanReason });
      botMachineInfoCache = null;
      botWarmHarnessProcesses.forgetProvider(providerId, cleanReason);
      console.warn(`[bot replies] ${providerId} can't answer bots now (left out for 10 minutes):`, cleanReason);
      botReplyWorker.publish();
      void botReplyWorker.pushHeartbeat();
      return { until, reason: cleanReason };
    },
  });
  // A reply runs on Claude Code for a Claude model (or a Durango that names no
  // modelId), else on the harness for its model.
  const botLaneRunner = (lane, ctx) =>
    lane.modelId && !lane.modelId.startsWith('anthropic/') ? harnessBotLaneRunner(lane, ctx) : claudeBotLaneRunner(lane, ctx);

  // A Durango Code thread a bot started in a project here (delegate_task
  // `project`), opened in the app's window like an agent from Durango Chat. The
  // renderer's dispatch settle watcher reports its outcome under the dispatch id
  // `<prefix><key>` (durango:dispatchSettled below).
  const LOCAL_BOT_DISPATCH_PREFIX = 'localbot:';
  const BOT_TASK_DISPATCH_PREFIX = 'bottask:';
  const startBotProjectThread =
    (prefix) =>
    ({ projectId, prompt, key, botId, botName, title, accessMode, modelId, reasoningEffort, codexServiceTier, claudeContextWindow }) => {
      const cleanBotName = typeof botName === 'string' ? botName.trim().slice(0, 80) : '';
      // A plain thread title, without a "Bots:" style prefix (bot-thread-title.js).
      const threadTitle = botThreadTitle(title, cleanBotName).slice(0, 80);
      return requestDispatchRendererCommand({
        kind: 'runTurn',
        projectId,
        prompt: prompt.slice(0, 200_000),
        ...(modelId ? { modelId } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(codexServiceTier ? { codexServiceTier } : {}),
        ...(claudeContextWindow ? { claudeContextWindow } : {}),
        accessMode,
        source: { machineId: 'durango-bot', machineName: cleanBotName || 'your bot' },
        durangoDispatch: {
          id: `${prefix}${key}`,
          origin: 'bot',
          ...(botId ? { botId } : {}),
          ...(cleanBotName ? { botName: cleanBotName } : {}),
          sourceLabel: cleanBotName ? `your bot ${cleanBotName}` : 'your bot',
          ...(threadTitle ? { title: threadTitle } : {}),
          followUp: false,
          sourceUrl: null,
          requestedAccessMode: accessMode,
        },
      });
    };

  // A bot's follow-up turn (or live steer) in an existing thread here
  // (message_thread), reported like a thread it started.
  const startBotThreadFollowUp =
    (prefix) =>
    async ({ threadId, prompt, key, botName, accessMode, modelId, reasoningEffort, codexServiceTier, claudeContextWindow, steer }) => {
      if (steer) {
        return requestDispatchRendererCommand(
          {
            kind: 'steerTurn',
            threadId,
            prompt: prompt.slice(0, 200_000),
            source: { machineId: 'durango-bot', machineName: botName },
          },
          30_000
        );
      }
      const cleanBotName = typeof botName === 'string' ? botName.trim().slice(0, 80) : '';
      // Bots work with Full access, in their follow-ups too (bot-replies.js normalizeBotSettings).
      const turnAccessMode = accessMode;
      return requestDispatchRendererCommand({
        kind: 'runTurn',
        threadId,
        prompt: prompt.slice(0, 200_000),
        ...(modelId ? { modelId } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(codexServiceTier ? { codexServiceTier } : {}),
        ...(claudeContextWindow ? { claudeContextWindow } : {}),
        accessMode: turnAccessMode,
        source: { machineId: 'durango-bot', machineName: cleanBotName || 'your bot' },
        durangoDispatch: {
          id: `${prefix}${key}`,
          origin: 'bot',
          sourceLabel: cleanBotName ? `your bot ${cleanBotName}` : 'your bot',
          followUp: true,
          sourceUrl: null,
          requestedAccessMode: turnAccessMode,
        },
      });
    };

  // list_thread_models / list_threads / read_thread / manage_thread over this
  // machine's threads in the projects bots may use. manage_thread works on any
  // thread (whether started by a bot or by the person); the renderer still
  // refuses settling or configuring a running turn.
  // The person's other machines this one controls (remote control): their
  // threads are the bots' too, read live from them and driven like this
  // sidebar's mirrors of them.
  const botRemoteThreads = {
    hosts: async () => {
      await getRemoteControlReady().catch(() => {});
      const state = getRemoteControlState();
      return state?.available && canControlRemoteMachines()
        ? (state.machines ?? []).map((machine) => ({ id: machine.id, name: machine.name }))
        : [];
    },
    snapshot: (machineId) => fetchRemoteSnapshot({ machineId }),
    readThread: async ({ machineId, threadId, offset, limit, char_offset }) => {
      const machine = (getRemoteControlState()?.machines ?? []).find((candidate) => candidate.id === machineId);
      const name = machine?.name ?? 'another machine';
      const fetched = await fetchRemoteThread({ machineId, threadId }).catch((error) => ({ ok: false, error: error?.message ?? String(error) }));
      if (!fetched?.ok || !fetched.thread) return `Could not read that thread on ${name}: ${fetched?.error ?? 'no transcript'}.`;
      return formatThreadForAgent(fetched.thread, {
        offset,
        limit,
        charOffset: char_offset,
        extraHeader: [`machine: ${name} (this thread runs there; transcript read from it just now)`],
        link: false,
      });
    },
    steer: ({ machineId, threadId, prompt }) => steerRemoteTurn({ machineId, threadId, prompt }),
    stop: ({ machineId, threadId }) => stopRemoteTurn({ machineId, threadId }),
    setState: ({ machineId, threadId, state }) => setRemoteThreadState({ machineId, threadId, state }),
    userAction: ({ machineId, threadId, actionId, op, reply, botName }) =>
      remoteUserAction({
        machineId,
        threadId,
        actionId,
        op,
        ...(op === 'reply' ? { reply: String(reply ?? '').slice(0, 16_000) } : {}),
        answeredBy: { botName: typeof botName === 'string' && botName.trim() ? botName.trim() : 'your bot' },
      }),
  };

  const botThreadTools = createBotThreadTools({
    readIndex: () => readThreadsIndex(),
    readThread: (args) => readThreadForAgent(args),
    getProjects: () => botProjects(),
    // No allowlist: threads outside a project, and other machines' threads in any project, are the bots' too.
    allProjectsAllowed: () => botAllowedProjectIds === null || botAllowedProjectIds === undefined,
    machineName: () => getDispatchMachineName(),
    remote: botRemoteThreads,
    listModels: listDispatchModels,
    manageThread: ({ threadId, action, title, modelId, reasoningEffort, accessMode, codexServiceTier, claudeContextWindow }) => {
      const source = { machineId: 'durango-bot', machineName: 'your bot' };
      const now = new Date().toISOString();
      switch (action) {
        case 'settle':
          return requestDispatchRendererCommand({ kind: 'threadState', threadId, sidebarState: { settledAt: now }, source }, 30_000);
        case 'unsettle':
          return requestDispatchRendererCommand({ kind: 'threadState', threadId, sidebarState: { settledAt: null }, source }, 30_000);
        case 'snooze':
          return requestDispatchRendererCommand({ kind: 'threadState', threadId, sidebarState: { settledAt: null, snoozedAt: now }, source }, 30_000);
        case 'unsnooze':
          return requestDispatchRendererCommand({ kind: 'threadState', threadId, sidebarState: { snoozedAt: null }, source }, 30_000);
        case 'pin':
          return requestDispatchRendererCommand({ kind: 'threadState', threadId, sidebarState: { pinnedAt: now }, source }, 30_000);
        case 'unpin':
          return requestDispatchRendererCommand({ kind: 'threadState', threadId, sidebarState: { pinnedAt: null }, source }, 30_000);
        case 'rename':
          return requestDispatchRendererCommand({ kind: 'renameThread', threadId, title, source }, 30_000);
        case 'configure':
          return requestDispatchRendererCommand(
            {
              kind: 'configureThread',
              threadId,
              ...(modelId ? { modelId } : {}),
              ...(reasoningEffort ? { reasoningEffort } : {}),
              ...(accessMode ? { accessMode } : {}),
              ...(codexServiceTier ? { codexServiceTier } : {}),
              ...(claudeContextWindow ? { claudeContextWindow } : {}),
              source,
            },
            30_000
          );
        case 'branch':
          return requestDispatchRendererCommand({ kind: 'branchThread', threadId, source }, 30_000);
        case 'stop':
          return requestDispatchRendererCommand({ kind: 'stopTurn', threadId, source }, 30_000);
        case 'delete':
          return requestDispatchRendererCommand({ kind: 'deleteThread', threadId, source }, 30_000);
        default:
          return Promise.resolve({ ok: false, error: `Unsupported thread action "${action}".` });
      }
    },
    // The renderer's live view: a thread counts as waiting on the person, not
    // busy, while a "Needs you" request is pending (message_thread answers it).
    threadTurnState: (threadId) => requestDispatchRendererCommand({ kind: 'threadTurnState', threadId }, 15_000),
    // answer_thread_request: the card's Done / Reply / X, through the same
    // handlers as the person's clicks (and a paired controller's).
    answerRequest: ({ threadId, actionId, op, reply, botName }) => {
      const name = typeof botName === 'string' && botName.trim() ? botName.trim().slice(0, 80) : '';
      return requestDispatchRendererCommand(
        {
          kind: 'userAction',
          threadId,
          actionId,
          op,
          ...(op === 'reply' ? { reply: String(reply ?? '').slice(0, 16_000) } : {}),
          answeredBy: { botName: name || 'your bot' },
          source: { machineId: 'durango-bot', machineName: name || 'your bot' },
        },
        30_000
      );
    },
  });

  // This machine's bot presence (name, projects with their keys, Claude
  // models), sent with each claim poll. Building it reads every project's git
  // config, so it is kept a couple of minutes (and rebuilt when the projects change).
  const BOT_MACHINE_INFO_TTL_MS = 2 * 60_000;
  let botMachineInfoCache = null;
  const botMachineInfo = async () => {
    if (botMachineInfoCache && Date.now() - botMachineInfoCache.at < BOT_MACHINE_INFO_TTL_MS) {
      return {
        ...botMachineInfoCache.info,
        quotaHealth: getBotQuotaHealth(),
        harnessCooldowns: getBotHarnessCooldowns(),
      };
    }
    const dispatchModels = await listDispatchModels().catch(() => []);
    const allowedProviders = currentBotSettings.allowedBotProviders;
    const claudeAllowed = isBotProviderAllowed('claude', allowedProviders) && !isBotHarnessDown('claude');
    const availableProviders = availableLocalBotProviders(dispatchModels, {
      down: isBotHarnessDown,
      allowedProviders,
    });
    lastAvailableProviders = availableProviders;
    const info = {
      name: await getDispatchMachineName(),
      projects: await getBotsIpc().botProjectsWithKeys({ local: false }),
      models: claudeAllowed
        ? dispatchModels
            .filter((model) => model.providerId === 'claude' && model.available !== false)
            .map((model) => model.slug || model.id)
        : [],
      // Every bot model an allowed, healthy harness here answers with (Claude Code: any Claude model).
      localModels: localBotModelIds(dispatchModels, { down: isBotHarnessDown, allowedProviders }),
      allowedProviders: BOT_ALL_PROVIDERS.filter((providerId) => isBotProviderAllowed(providerId, allowedProviders)),
      unattendedLocalTriggers: currentBotSettings.unattendedLocalTriggers,
    };
    botMachineInfoCache = { at: Date.now(), info };
    return {
      ...info,
      quotaHealth: getBotQuotaHealth(),
      harnessCooldowns: getBotHarnessCooldowns(),
    };
  };

  // Signed in, this machine answers the person's Durango bots on its allowed
  // local harnesses (Settings → Durango). Its claim poll & heartbeat advertise
  // its presence, projects, allowed models, quota health, and cooldowns.
  const botReplyWorker = createBotReplyWorker({
    client: durangoClient,
    getMachineId: () => getDurangoDeviceId(),
    platform: process.platform,
    isSignedIn: isDispatchSignedIn,
    isOnline: () => net.isOnline(),
    isRealtimeSubscribed: () => durangoRealtime.isTopicSubscribed('bots'),
    // Any available, allowed, non-cooldown local harness can answer here.
    isAvailable: async () => (await getAvailableBotProviders()).length > 0,
    runLane: botLaneRunner,
    getMachineInfo: () => botMachineInfo(),
    getQuotaHealth: getBotQuotaHealth,
    getHarnessCooldowns: getBotHarnessCooldowns,
    getAvailableProviders: () => lastAvailableProviders,
    onStateChange: (state) => sendToAllWindows('durango:botWorkerState', state),
    onLiveUpdate: (update) => sendToAllWindows('durango:botLiveUpdate', update),
    listModels: listDispatchModels,
    startProjectThread: startBotProjectThread(BOT_TASK_DISPATCH_PREFIX),
    startThreadFollowUp: startBotThreadFollowUp(BOT_TASK_DISPATCH_PREFIX),
    threadTools: botThreadTools,
    // Files a reply attached (attach_files, screenshots it names): to the person's library.
    uploadReplyFile: async (file) => {
      const account = await durangoAccountKey();
      if (!account) throw new Error('Not signed in to Durango.');
      const uploaded = await durangoClient.uploadBotAttachment({
        name: file.name,
        bytes: await fs.readFile(file.path),
        contentType: getBotsIpc().mimeTypeForPath(file.path),
        account,
      });
      const asset = uploaded?.part?.asset;
      if (!asset?.id) throw new Error('Durango did not store the file.');
      return { id: asset.id, name: asset.name ?? file.name, kind: asset.kind ?? 'file' };
    },
    // A task cancelled on Durango: its thread here stops, like a dispatch stopped from Chat.
    stopThread: (threadId, taskId) =>
      requestDispatchRendererCommand(
        {
          kind: 'stopTurn',
          threadId,
          // Only that task's run: a turn started there since is left alone.
          stopDispatchId: `${BOT_TASK_DISPATCH_PREFIX}${taskId}`,
          source: { machineId: 'durango-bot', machineName: 'Durango' },
        },
        30_000
      ),
  });

  // Reports a bot task's thread outcome to Durango, retrying a few times.
  // `retry: true` = it never got through (offline, signed out): the renderer
  // keeps the outcome unreported and tries again later.
  // The report ends with the thread's id (and this machine), so the bot can
  // follow up there with message_thread, e.g. to ship the change it made.
  // `waiting` / `seq`: see durango:dispatchSettled (a turn that ended with the
  // thread still waiting, and the sequence number of a later report).
  const reportBotTaskThread = async ({ taskId, threadId, outcome, summary, error, waiting, seq }) => {
    const machineId = await getDurangoDeviceId().catch(() => null);
    if (!machineId || !taskId) return { ok: false, retry: true };
    if (threadId) {
      const thread = { threadId, machine: await getDispatchMachineName().catch(() => null), cloud: true };
      // Kept short enough that Durango's clip of the report never cuts the footer.
      const head = (text) => clipMiddle(compactFileLinks(String(text ?? '').trim()), 10_000, { threadId });
      if (outcome === 'finished') summary = withThreadReportFooter(head(summary) || 'The Durango Code thread finished without a written summary.', thread);
      else error = withThreadReportFooter(head(error) || 'it stopped.', thread);
    }
    for (const delay of [0, 2_000, 10_000, 30_000]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        return await durangoClient.reportBotTask({
          taskId,
          machineId,
          ...(threadId ? { threadId } : {}),
          outcome,
          ...(summary ? { summary } : {}),
          ...(error ? { error } : {}),
          ...(waiting?.length ? { waiting } : {}),
          ...(seq ? { seq } : {}),
        });
      } catch (failure) {
        console.warn('[durango bots] reporting a bot task failed:', failure?.message ?? failure);
        // Durango answered (not a network or sign-in problem): retrying won't help.
        if (failure instanceof DurangoError && failure.code === 'api' && failure.status && failure.status < 500) return { ok: false };
      }
    }
    return { ok: false, retry: true };
  };

  // Local bots (src/main/local-bots.js): while signed out of Durango, Sidebar v3's
  // bots live on this device and every reply runs on this machine's Claude Code,
  // with the machine's dispatch access mode (Settings → Durango). Signing in
  // uploads them to the Durango account (syncLocalBotsToDurango).
  let localBotsAccessMode = normalizeBotSettings(null).accessMode;
  const localBotNotifications = new Set();
  const notifyLocalBot = ({ title, body }) => {
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title, body: body ?? '' });
    localBotNotifications.add(notification);
    const forget = () => localBotNotifications.delete(notification);
    notification.on('click', () => {
      forget();
      const win = getAppWindows()[0];
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    });
    notification.on('close', forget);
    notification.show();
  };
  const localBots = createLocalBotEngine({
    dir: () => path.join(app.getPath('userData'), 'bots', 'local'),
    runLane: claudeBotLaneRunner,
    summarize: createClaudeOneShot({ loadSdk: loadClaudeSdk, resolveBinary: resolveClaudeBinary }),
    getAccessMode: () => localBotsAccessMode,
    notify: notifyLocalBot,
    listProjects: async () => getBotsIpc().botProjectsWithKeys({ local: true }),
    listModels: listDispatchModels,
    startProjectThread: startBotProjectThread(LOCAL_BOT_DISPATCH_PREFIX),
    startThreadFollowUp: startBotThreadFollowUp(LOCAL_BOT_DISPATCH_PREFIX),
    threadTools: botThreadTools,
  });

  // A file's bytes to a project's files on Durango, by its bot (a bot id) or by
  // the project's key (`{ key }`). Durango's server stores the bytes itself.
  const uploadBotProjectFile = (target, { name, bytes, contentType }, { account } = {}) =>
    durangoClient.uploadProjectFile({
      ...(typeof target === 'string' ? { botId: target } : { key: target.key }),
      name,
      bytes,
      contentType,
      ...(account ? { account } : {}),
    });

  // After an import: local project bots' files go to their Durango project bots.
  const LOCAL_BOTS_MACHINE = 'this-device';
  // Signed out, a project without a Source repo is keyed on 'this-device';
  // on Durango it is this machine's id (as projects opened signed in).
  const syncedProjectKey = (key, deviceId) =>
    key.startsWith(`local:${LOCAL_BOTS_MACHINE}:`) ? `local:${deviceId}:${key.slice(`local:${LOCAL_BOTS_MACHINE}:`.length)}` : key;

  // The account signed in now (its user id, or the token when the session has
  // no user id), so a sync started for one account never writes to another.
  const durangoAccountKey = async () => accountKeyOf(await readAccountSession().catch(() => null));

  class LocalBotsAccountChanged extends Error {
    constructor() {
      super('the Durango account changed during the upload');
    }
  }

  // Every local project library's files go to that project on Durango (by
  // key, with or without a bot). → the names that didn't upload. `stillSameAccount`
  // is checked before each file (signing out or switching accounts stops it).
  const uploadLocalProjectFiles = async (deviceId, account, stillSameAccount) => {
    const failed = [];
    for (const { key, files } of await localBots.projectFilesForSync()) {
      for (const file of files) {
        if (!(await stillSameAccount())) throw new LocalBotsAccountChanged();
        try {
          const bytes = await fs.readFile(file.path);
          await uploadBotProjectFile({ key: syncedProjectKey(key, deviceId) }, { name: file.name, bytes, contentType: file.contentType }, { account });
        } catch (error) {
          if (error instanceof DurangoError && error.code === 'account_changed') throw new LocalBotsAccountChanged();
          failed.push(`${file.name}: ${error?.message ?? error}`);
        }
      }
    }
    return failed;
  };

  // Uploads the bots made on this device while signed out to the Durango account,
  // then moves the local files aside. On failure they stay and the next sign-in
  // or app start tries again.
  let localBotsSync = null;
  const syncLocalBotsToDurango = () => {
    if (durangoMock) return Promise.resolve();
    let rerun = false;
    localBotsSync ??= (async () => {
      try {
        if (!(await isDispatchSignedIn()) || !(await localBots.hasDataToSync())) return;
        // Bound to the account it started for: signing out or into another
        // account midway stops it (and keeps the local data for the next try).
        const account = await durangoAccountKey();
        if (!account) return;
        const stillSameAccount = async () => (await durangoAccountKey()) === account;
        const deviceId = await getDurangoDeviceId();
        if (!deviceId) throw new Error('no device id yet');
        const payload = await localBots.exportForSync();
        // Local project keys become this machine's keys on Durango.
        for (const bot of payload.bots) {
          if (bot.project?.machineId === LOCAL_BOTS_MACHINE) bot.project.machineId = deviceId;
        }
        payload.projects = (payload.projects ?? []).map((project) => ({ ...project, key: syncedProjectKey(project.key, deviceId) }));
        if (!(await stillSameAccount())) throw new LocalBotsAccountChanged();
        const result = await durangoClient.importBots(payload, { account }).catch((error) => {
          throw error instanceof DurangoError && error.code === 'account_changed' ? new LocalBotsAccountChanged() : error;
        });
        if (result.complete === false) {
          // Durango kept part of it for later (a bot with a big unanswered backlog).
          console.warn('[local bots] Durango deferred part of the import; will retry.');
          return;
        }
        const failed = await uploadLocalProjectFiles(deviceId, account, stillSameAccount);
        if (failed.length) {
          // Kept here: the next sign-in or start retries (the import is idempotent).
          console.warn(`[local bots] ${failed.length} project file(s) did not upload; will retry:`, failed.join('; '));
          return;
        }
        if (!(await stillSameAccount())) throw new LocalBotsAccountChanged();
        await localBots.markSynced();
        // This device's bots are now Durango's (other ids): their processes go.
        botWarmProcesses.closeAll('local bots uploaded');
        botWarmHarnessProcesses.closeAll('local bots uploaded');
        console.log(`[local bots] uploaded ${result.bots.length} bot(s) to Durango`);
      } catch (error) {
        if (error instanceof LocalBotsAccountChanged) rerun = true;
        console.warn('[local bots] could not upload this device\'s bots (will retry on the next sign-in or start):', error?.message ?? error);
      }
    })().finally(() => {
      localBotsSync = null;
      // Switched accounts midway: the account signed in now gets them.
      if (rerun) setTimeout(() => void syncLocalBotsToDurango(), 1_000).unref?.();
    });
    return localBotsSync;
  };

  // --- Deploy watcher: deploy changes landed elsewhere ----------------------------------
  // src/main/durango-deploy-watcher.js checks Durango Source for pending deploy
  // targets and starts the bundled CLI's detached `deploys run` (the runner
  // `durango-code land` starts) in the repository's base checkout.

  const deployWatcherProjects = (projects) =>
    (Array.isArray(projects) ? projects : [])
      .filter((project) => typeof project?.path === 'string' && path.isAbsolute(project.path))
      .map((project) => ({ id: String(project.id ?? ''), name: typeof project.name === 'string' ? project.name : '', path: project.path }));

  // Cancellable: turning the setting off, signing out, sleep or quit during the
  // preparation (PATH, CLI install, CLI sign-in) means no runner is spawned.
  const startDeployRunner = (input) =>
    startBundledDeployRunner(input, {
      hasCli: () => Boolean(bundledCliEntry()),
      preparePath: () => shellPathSyncPromise,
      installCli: () => installBundledCli(),
      signInCli: () => signInBundledCli(),
      isSignedIn: async () => !durangoMock && (await isDispatchSignedIn()),
      runCli: (args, { cwd }) => runBundledCli(args, { cwd, timeout: 60_000 }),
      cliError: bundledCliError,
    });

  const deployNotifications = new Set();
  const notifyDeployStarted = ({ name, targets, log }) => {
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: `Deploying ${name} on this Mac`,
      body: `${targets.join(', ')}: landed elsewhere, deploying with this Mac's logins.${log ? ' Click for the log.' : ''}`,
    });
    deployNotifications.add(notification);
    const forget = () => deployNotifications.delete(notification);
    notification.on('click', () => {
      forget();
      if (log) void shell.openPath(log);
    });
    notification.on('close', forget);
    notification.show();
  };

  const deployWatcher = createDeployWatcher({
    fetchDeploys: createSourceDeploysFetcher({
      readSession: () => readAccountSession(),
      baseUrl: () => getDurangoWebUrl().toString(),
    }),
    fetchConfig: createSourceConfigFetcher({
      readSession: () => readAccountSession(),
      baseUrl: () => getDurangoWebUrl().toString(),
    }),
    startRunner: startDeployRunner,
    isSignedIn: async () => !durangoMock && (await isDispatchSignedIn()),
    isOnline: () => net.isOnline(),
    isRealtimeSubscribed: () => durangoRealtime.isTopicSubscribed('deploys'),
    notify: notifyDeployStarted,
    onStateChange: (state) => {
      durangoRealtime.updateConsumer('source-deploys', {
        enabled: state.enabled,
        topics: state.repos.map(repo => `source:${repo.repoId}:deploys`),
      });
      sendToAllWindows('durango:deployWatcherState', state);
    },
  });

  durangoRealtime.registerConsumer('source-deploys', { onWake: () => deployWatcher.wake() });

  // Match the lifetime of the visible Source lists, including renderer reloads.
  const sourceViews = new Map();
  ipcMain.on('durangoWorkspace:watchSource', ({ sender }, repoId, enabled) => {
    if (typeof repoId !== 'string' || !/^[\w.-]{1,128}$/.test(repoId)) return;
    let views = sourceViews.get(sender);
    if (!views) {
      if (!enabled) return;
      views = new Map();
      sourceViews.set(sender, views);
      const cleanup = () => {
        for (const dispose of views.values()) dispose();
        sourceViews.delete(sender);
        sender.removeListener('destroyed', cleanup);
        sender.removeListener('did-start-navigation', navigate);
      };
      const navigate = (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) cleanup(); };
      sender.once('destroyed', cleanup);
      sender.on('did-start-navigation', navigate);
    }
    if (!enabled) {
      views.get(repoId)?.();
      views.delete(repoId);
    } else if (!views.has(repoId) && views.size < 8) {
      views.set(repoId, durangoRealtime.registerConsumer(`source:${sender.id}:${repoId}`, {
        enabled: true,
        topics: [`source:${repoId}:changes`, `source:${repoId}:deploys`],
        onWake: () => { if (!sender.isDestroyed()) sender.send('durangoWorkspace:sourceWake', repoId); },
      }));
    }
  });

  durangoRealtime.registerConsumer('deploys', {
    enabled: false,
    topics: ['deploys'],
    onWake: () => deployWatcher.wake(),
    onConnectedChange: (connected) => {
      if (!connected) deployWatcher.wake();
    },
  });
  durangoRealtime.registerConsumer('dispatch', {
    enabled: false,
    topics: ['dispatch'],
    onWake: () => dispatchWorker.wake(),
    onConnectedChange: (connected) => {
      if (!connected) dispatchWorker.wake();
    },
  });
  durangoRealtime.registerConsumer('bots', {
    enabled: false,
    topics: ['bots'],
    onWake: () => botReplyWorker.wake(),
    onConnectedChange: (connected) => {
      if (!connected) botReplyWorker.wake();
    },
  });

  // --- Durango Chat local inference (chat-inference-worker.js) ----------------
  // Opt-in (off by default); answers Durango Chat turns on this computer using
  // unmodified official local CLI harnesses with full Durango Code + Durango
  // Chat tool capabilities and per-thread warm session reuse.
  const chatInferenceSessions = createChatInferenceSessionStore();
  const spawnChatInferenceHarness = (argv, { cwd, env } = {}, subscriptionEnv = null) => {
    // The macOS Companion already has Durango's synced PATH. Don't reload a
    // login shell that might re-introduce an API key or gateway override.
    const childEnv =
      subscriptionEnv ??
      withClaudeEnv(
        withLoginShellEnv(process.env, { overrides: { FORCE_COLOR: '0', NO_COLOR: '1', ...(env ?? {}) } })
      );
    const spec = subscriptionEnv ? { command: argv[0], args: argv.slice(1) } : spawnSpecForArgv(argv, { env: childEnv });
    const child = spawnCodexServerProcess(spec.command, spec.args, {
      cwd: cwd || (subscriptionEnv ? os.tmpdir() : os.homedir()),
      env: childEnv,
    });
    const kill = child.kill.bind(child);
    child.kill = (signal) => (signal ? kill(signal) : (killAgentChild(child), true));
    return child;
  };
  const resolveAntigravityChatModel = async (modelSlug, reasoningEffort) => {
    const allModels = await getAgentModels().catch(() => []);
    const matched = allModels.find(
      (candidate) =>
        candidate?.providerId === 'antigravity' &&
        (candidate.slug === modelSlug || candidate.id === modelSlug)
    );
    if (!matched) return { wireModelId: modelSlug, thoughtLevelValue: reasoningEffort };
    const effort = antigravityReasoningEffortForModel(matched, reasoningEffort || null) ?? null;
    return {
      wireModelId: antigravityWireModelId(matched, effort),
      thoughtLevelValue: effort ? (matched.antigravityThoughtLevelValues?.[effort] ?? effort) : null,
    };
  };
  const readChatInferenceAuthHints = async () => {
    const hints = {};
    const agyTier = getCachedAntigravityAcpInfo()?.planTier;
    if (agyTier?.name) {
      hints.antigravity = { authMode: 'subscription', planLabel: agyTier.name };
    }
    if (process.env.META_API_KEY) {
      hints.muse = { authMode: 'api_key' };
    } else {
      try {
        const parsed = JSON.parse(await fs.readFile(museAuthFilePath(), 'utf8'));
        const meta = parsed?.providers?.meta;
        if (meta?.access_token) hints.muse = { authMode: 'subscription' };
        else if (meta?.api_key) hints.muse = { authMode: 'api_key' };
      } catch {}
    }
    return hints;
  };
  const runCompanionTurn = async ({ provider, modelId, messages, signal, onProgress, readInput }) => {
    await shellPathSyncPromise;
    const env = { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' };
    for (const key of Object.keys(env)) {
      if (/^(?:OPENAI_|ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN|CODEX_API_KEY|GEMINI_API_KEY|ANTIGRAVITY_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_USE_VERTEXAI|GOOGLE_APPLICATION_CREDENTIALS)/i.test(key)) delete env[key];
    }
    return runChatInferenceTurn({
      isolatedTextOnly: true,
      provider, modelId, messages, signal, onProgress, env,
      companion: { readInput },
      reasoningEffort: 'low',
      loadClaudeSdk,
      resolveClaudeBinary,
      spawnProcess: (argv, options) => spawnChatInferenceHarness(argv, options, env),
      resolveAntigravityModel: resolveAntigravityChatModel,
      clientVersion: app.getVersion(),
      handshakeTimeoutMs: 12_000,
      turnInactivityTimeoutMs: 20_000,
    });
  };
  const NON_CHAT_ORION_TOOLS = Object.freeze([
    'request_user_action',
    'resolve_user_action',
    'request_secret',
    'project_notes',
    'read_project_file',
  ]);
  const SUBAGENT_ORION_TOOLS = Object.freeze(['spawn_subagent', 'stop_subagent', 'wait_subagents']);
  const cachedCodexMcpRuntimeConfig = ({ cwd }) =>
    readMcpRuntimeConfig({
      cwd,
      shellCwd: os.homedir(),
      configArgs: [],
      readConfigured: readCachedCodexConfigured,
    }).catch(() => ({}));
  const acquireWarmCodexAppServer = () => codexAppServerManager?.acquire?.() ?? null;

  let currentChatInferenceSettings = normalizeChatInferenceSettings(null);

  const runHeadlessChatSubagent = async ({
    spawnId,
    model: requestedModel,
    prompt,
    effort,
    cwd,
    accessMode,
    memoryDisabled = false,
    signal,
  }) => {
    const models = (await listDispatchModels().catch(() => [])).filter(
      (candidate) =>
        candidate &&
        candidate.available !== false &&
        candidate.id !== 'claude:claude-code-cli' &&
        CHAT_INFERENCE_PROVIDERS.includes(candidate.providerId) &&
        currentChatInferenceSettings.allowedProviders[candidate.providerId] === true
    );
    const wanted = String(requestedModel ?? '').trim();
    const wantedLower = wanted.toLowerCase();
    const stripVendor = (raw) => {
      const colonIdx = raw.indexOf(':');
      const noProvider = colonIdx > 0 ? raw.slice(colonIdx + 1) : raw;
      const slashMatch = noProvider.match(/^(?:openai|anthropic|google|x-ai|xai|meta)\/(.+)$/i);
      return (slashMatch ? slashMatch[1] : noProvider).trim();
    };
    const strippedWanted = stripVendor(wanted);
    const strippedLower = strippedWanted.toLowerCase();
    let inferredEffort = null;
    let matched =
      models.find((m) => String(m.id ?? '').toLowerCase() === wantedLower) ??
      models.find((m) => String(m.slug ?? '').toLowerCase() === wantedLower) ??
      models.find((m) => String(m.slug ?? '').toLowerCase() === strippedLower) ??
      models.find((m) => String(m.label ?? '').toLowerCase() === wantedLower);
    if (!matched && strippedWanted) {
      const legacyCandidates = [
        ...(wantedLower.startsWith('antigravity:') ? [wanted] : []),
        `antigravity:${strippedWanted}`,
      ];
      for (const candidateId of legacyCandidates) {
        const legacy = resolveLegacyAntigravityModelId(models, candidateId);
        if (legacy?.model) {
          matched = legacy.model;
          if (legacy.effort) inferredEffort = legacy.effort;
          break;
        }
      }
    }
    if (!matched && strippedLower) {
      matched = models.find(
        (m) =>
          String(m.slug ?? '').toLowerCase().includes(strippedLower) ||
          String(m.label ?? '').toLowerCase().includes(wantedLower)
      );
    }
    if (!matched) {
      const available = models
        .slice(0, 10)
        .map((m) => m.slug || m.id)
        .join(', ');
      return { ok: false, result: `Unknown model "${requestedModel}". Available: ${available || 'none'}` };
    }
    const effectiveEffortInput = effort || inferredEffort;
    let resolvedEffort = null;
    if (effectiveEffortInput) {
      const supported = remoteModelEfforts(matched);
      const wantedEffort = String(effectiveEffortInput).trim().toLowerCase();
      const foundEffort = supported.find((candidate) => candidate.toLowerCase() === wantedEffort);
      if (!foundEffort) {
        return {
          ok: false,
          result:
            supported.length > 0
              ? `${matched.label || matched.slug} does not support effort "${effectiveEffortInput}". Available: ${supported.join(', ')}`
              : `${matched.label || matched.slug} has no reasoning effort setting; spawn it without \`effort\``,
        };
      }
      resolvedEffort = foundEffort;
    }
    const subCwd = cwd || os.homedir();
    const subUserServers = await resolveBotMcpServers({
      providerId: matched.providerId,
      cwd: subCwd,
      signal,
    }).catch(() => []);
    const outcome = await runChatInferenceTurn({
      provider: matched.providerId,
      modelId: matched.slug || matched.id,
      reasoningEffort: resolvedEffort,
      accessMode,
      isolatedTextOnly: false,
      memoryDisabled: Boolean(memoryDisabled),
      messages: [{ role: 'user', content: prompt }],
      workDir: subCwd,
      registerOrionMcp: ({ providerId: subProvider, modelId: subModel, cwd: runCwd, accessMode: subAccess }) =>
        registerMcpBridgeForRun({
          getSender: () => getAppWindows()[0]?.webContents ?? null,
          threadId: `sub_${spawnId}`,
          runId: `sub_${spawnId}`,
          projectPath: runCwd,
          projectId: null,
          providerId: subProvider,
          modelId: subModel,
          accessMode: subAccess,
          browserMode: subAccess === 'read-only' ? 'off' : 'durango-chrome',
          memoryDisabled: Boolean(memoryDisabled),
          excludeTools: [...NON_CHAT_ORION_TOOLS, ...SUBAGENT_ORION_TOOLS],
          userServers: subUserServers,
        }),
      getMcpRuntimeConfig: cachedCodexMcpRuntimeConfig,
      getClaudeMcpServers: async () => ({}),
      acquireCodexAppServer: acquireWarmCodexAppServer,
      signal,
      loadClaudeSdk,
      resolveClaudeBinary,
      spawnProcess: spawnChatInferenceHarness,
      resolveAntigravityModel: resolveAntigravityChatModel,
      clientVersion: app.getVersion(),
      museAuthPath: museAuthFilePath(),
    });
    if (outcome?.ok) {
      return { ok: true, result: outcome.text || '(subagent returned no output)' };
    }
    return {
      ok: false,
      stopped: outcome?.cancelled === true,
      result: outcome?.errorMessage || 'Subagent turn failed.',
    };
  };

  const chatInferenceWorker = createChatInferenceWorker({
    client: durangoClient,
    getMachineId: () => getDurangoDeviceId(),
    getMachineName: () => getDispatchMachineName(),
    platform: process.platform,
    isSignedIn: isDispatchSignedIn,
    isOnline: () => net.isOnline(),
    listModels: listDispatchModels,
    getLimits: () => getCachedProviderUsageLimits(),
    getQuotaHealth: () =>
      computeBotQuotaHealth({
        providerLimits: getCachedProviderUsageLimits(),
        claudeSdkLimits: claudeRateLimits(),
        providers: CHAT_INFERENCE_PROVIDERS,
      }),
    getAuthHints: readChatInferenceAuthHints,
    runTurn: ({
      jobId,
      threadId,
      timezone,
      provider,
      modelId,
      reasoningEffort,
      accessMode,
      isolatedTextOnly,
      memoryDisabled,
      memoryExcerpts,
      tools,
      messages,
      callServerTool,
      signal,
      onProgress,
    }) => {
      const resolvedUserServersCache = new Map();
      const getResolvedUserServers = (providerId, cwd, mcpSignal) => {
        const key = `${providerId}:${cwd}`;
        if (!resolvedUserServersCache.has(key)) {
          resolvedUserServersCache.set(
            key,
            resolveBotMcpServers({ providerId, cwd, signal: mcpSignal }).catch(() => [])
          );
        }
        return resolvedUserServersCache.get(key);
      };
      return runChatInferenceTurn({
        provider,
        modelId,
        reasoningEffort,
        accessMode,
        isolatedTextOnly,
        memoryDisabled,
        memoryExcerpts,
        tools,
        messages,
        threadId,
        timezone,
        workDir: os.homedir(),
        sessions: chatInferenceSessions,
        callServerTool,
        registerOrionMcp: async ({
          providerId,
          modelId: resolvedModelId,
          cwd,
          threadId: chatThreadId,
          accessMode: turnAccess,
          memoryDisabled: turnMemoryDisabled,
          excludeTools,
        }) => {
          const userServers = await getResolvedUserServers(providerId, cwd, signal);
          return await registerMcpBridgeForRun({
            getSender: () => getAppWindows()[0]?.webContents ?? null,
            threadId: chatThreadId || jobId,
            runId: jobId,
            projectPath: cwd,
            projectId: null,
            providerId,
            modelId: resolvedModelId,
            accessMode: turnAccess,
            browserMode: turnAccess === 'read-only' ? 'off' : 'durango-chrome',
            memoryDisabled: Boolean(turnMemoryDisabled),
            excludeTools: [...new Set([...(excludeTools ?? []), ...NON_CHAT_ORION_TOOLS])],
            chatAgentTool: tools?.some((t) => t.name === 'start_code_agent') ? callServerTool : null,
            headlessSubagentRunner: (req) =>
              runHeadlessChatSubagent({ ...req, memoryDisabled: Boolean(turnMemoryDisabled) }),
            userServers,
          });
        },
        registerChatTools: ({ providerId, tools: serverTools, call }) =>
          registerBotToolsBridge({
            tools: serverTools,
            call,
            serverName: CHAT_TOOLS_SERVER_NAME,
            compactTools: !providerDefersMcpToolsNatively(providerId),
            describeServer: providerId === 'codex',
          }),
        getMcpRuntimeConfig: cachedCodexMcpRuntimeConfig,
        // Keep user/Durango MCP servers on-demand through `orion.load_tools`
        // rather than double-mounting them eagerly at Claude startup.
        getClaudeMcpServers: async () => ({}),
        acquireCodexAppServer: acquireWarmCodexAppServer,
        signal,
        onProgress,
        loadClaudeSdk,
        resolveClaudeBinary,
        spawnProcess: spawnChatInferenceHarness,
        resolveAntigravityModel: resolveAntigravityChatModel,
        clientVersion: app.getVersion(),
        museAuthPath: museAuthFilePath(),
      });
    },
    onClearSessions: () => chatInferenceSessions.clear(),
    onStateChange: (state) => sendToAllWindows('durango:chatInferenceState', state),
  });
  onDispatchModelsInvalidated = () => {
    void chatInferenceWorker.refreshProviders().catch(() => {});
  };

  let dispatchConfigureSeq = 0;
  const configureDurango = async (input) => {
    const seq = ++dispatchConfigureSeq;
    const settings = normalizeDispatchSettings(input?.dispatch);
    configuredProjects = Array.isArray(input?.projects) ? input.projects : [];
    botMachineInfoCache = null;
    // The deploy watcher reads each project's link and durango.toml itself,
    // and only while it is on.
    const deploySettings = normalizeDeployWatcherSettings(input?.deployWatcher);
    deployWatcher.configure({ settings: deploySettings, projects: deployWatcherProjects(input?.projects) });
    durangoRealtime.updateConsumer('deploys', { enabled: deploySettings.enabled });
    // Resolve repo ids only when they matter (the worker is on).
    const projects = settings.enabled ? await dispatchProjectsWithRepoIds(input?.projects) : [];
    if (seq !== dispatchConfigureSeq) return { ok: true, superseded: true };
    dispatchWorker.configure({ settings, projects });
    durangoRealtime.updateConsumer('dispatch', { enabled: settings.enabled });
    // Bots have their own switch, per-provider switches, and unattended-trigger opt-in;
    // the projects they see are the ones allowed for Durango.
    const previousBotSettings = currentBotSettings;
    const botSettings = normalizeBotSettings(input?.bots);
    currentBotSettings = botSettings;
    botMachineInfoCache = null;
    botReplyWorker.configure({ settings: botSettings });
    durangoRealtime.updateConsumer('bots', { enabled: botSettings.enabled });
    if (!botSettings.enabled) {
      botWarmProcesses.closeAll('bot replies turned off');
      botWarmHarnessProcesses.closeAll('bot replies turned off');
    } else {
      for (const providerId of BOT_ALL_PROVIDERS) {
        if (
          previousBotSettings.allowedBotProviders[providerId] &&
          !botSettings.allowedBotProviders[providerId]
        ) {
          if (providerId === 'claude') botWarmProcesses.closeAll('Claude bot replies disabled');
          else botWarmHarnessProcesses.forgetProvider(providerId, `${providerId} bot replies disabled`);
        }
      }
    }
    localBotsAccessMode = botSettings.accessMode;
    botAllowedProjectIds = settings.allowedProjectIds;
    const chatInferenceSettings = normalizeChatInferenceSettings(input?.chatInference);
    currentChatInferenceSettings = chatInferenceSettings;
    if (!chatInferenceSettings.enabled) {
      chatInferenceSessions.clear();
    }
    chatInferenceWorker.configure({ settings: chatInferenceSettings });
    return {
      ok: true,
      state: dispatchWorker.getState(),
      deployWatcherState: deployWatcher.getState(),
      botWorkerState: botReplyWorker.getState(),
      chatInferenceState: chatInferenceWorker.getState(),
    };
  };

  ipcMain.handle('durango:configure', (_event, input) => configureDurango(input));
  ipcMain.handle('durango:dispatchState', () => dispatchWorker.getState());
  ipcMain.handle('durango:botWorkerState', () => botReplyWorker.getState());
  ipcMain.handle('durango:chatInferenceState', () => {
    void chatInferenceWorker.refreshProviders().catch(() => {});
    return chatInferenceWorker.getState();
  });
  ipcMain.handle('durango:stopBotLane', (_event, input) => botReplyWorker.cancelLane(input ?? {}));
  ipcMain.handle('durango:deployWatcherState', () => deployWatcher.getState());
  ipcMain.handle('durango:openDeployLog', async (_event, input) => {
    // Only logs the watcher itself reported (the runner's log under ~/.durango/deploys/logs).
    const log = typeof input?.log === 'string' ? input.log : '';
    if (!log || !deployWatcher.getState().repos.some((repo) => repo.log === log)) return { ok: false, error: 'Unknown log.' };
    const error = await shell.openPath(log);
    return error ? { ok: false, error } : { ok: true };
  });
  // What a bot task's report carries besides the thread's own words: the thread
  // and the change its workspace holds, so the bot (and its thread view) can put
  // Open thread / View change / Ship buttons on it without guessing ids.
  const botTaskReportRefs = async ({ threadId, workspacePath }) => {
    const lines = [];
    if (typeof threadId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(threadId)) lines.push(`Thread: @thread:${threadId}`);
    if (isPathInput(workspacePath)) {
      const status = await durangoWorkspaceStatus({ path: workspacePath, remote: true }).catch(() => null);
      const change = status?.ok ? status.change : null;
      if (change?.changeId) {
        lines.push(`Change: ${change.changeId}${change.status ? ` (${change.status})` : ''}${change.url ? ` ${change.url}` : ''}`);
      }
      lines.push(`Workspace: ${workspacePath}`);
    }
    return lines.length ? `\n\n---\n${lines.join('\n')}` : '';
  };

  const withReportRefs = async (input) => {
    const summary = typeof input?.summary === 'string' ? input.summary : undefined;
    if (input?.outcome !== 'finished') return summary;
    const compacted = compactFileLinks(summary?.trim() || '', {
      rootPath: input?.workspacePath,
    });
    const refs = await botTaskReportRefs({ threadId: input?.threadId, workspacePath: input?.workspacePath }).catch(() => '');
    if (!refs) return compacted || summary;
    // Reserve room for refs inside reportBotTaskThread's 10,000-char ceiling so the
    // report is never double-clipped with two conflicting middle-trimmed markers.
    const bodyBudget = Math.max(4_000, Math.min(9_000, 10_000 - refs.length));
    return `${clipMiddle(compacted || 'The thread finished without a written summary.', bodyBudget, { threadId: input?.threadId })}${refs}`;
  };

  // The renderer saw a dispatched thread settle (finished / failed / stopped).
  // `waiting`: the turn ended but the thread still waits on background work (or
  // on the person), so it isn't done. `seq`: the report's sequence number (two
  // per agent run, odd while waiting); each later report of the dispatch has a higher one.
  const dispatchWaiting = (input) =>
    input?.outcome === 'finished' && Array.isArray(input?.waiting)
      ? input.waiting.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim().slice(0, 200)).slice(0, 6)
      : [];
  const dispatchSeq = (input) => (Number.isSafeInteger(input?.seq) && input.seq > 0 ? input.seq : undefined);
  ipcMain.handle('durango:dispatchSettled', async (_event, input) =>
    typeof input?.dispatchId === 'string' && input.dispatchId.startsWith(BOT_TASK_DISPATCH_PREFIX)
      ? reportBotTaskThread({
          taskId: input.dispatchId.slice(BOT_TASK_DISPATCH_PREFIX.length),
          threadId: typeof input?.threadId === 'string' ? input.threadId : undefined,
          outcome: input?.outcome === 'finished' ? 'finished' : 'failed',
          summary: await withReportRefs(input),
          error: typeof input?.error === 'string' ? input.error : undefined,
          waiting: dispatchWaiting(input),
          seq: dispatchSeq(input),
        })
      : typeof input?.dispatchId === 'string' && input.dispatchId.startsWith(LOCAL_BOT_DISPATCH_PREFIX)
      ? localBots.threadSettled({
          key: input.dispatchId.slice(LOCAL_BOT_DISPATCH_PREFIX.length),
          threadId: typeof input?.threadId === 'string' ? input.threadId : undefined,
          outcome: input?.outcome === 'finished' ? 'finished' : 'failed',
          summary: await withReportRefs(input),
          error: typeof input?.error === 'string' ? input.error : undefined,
          waiting: dispatchWaiting(input),
          seq: dispatchSeq(input),
        })
      : dispatchWorker.settle({
      claimAttempt: input?.claimAttempt,
      dispatchId: typeof input?.dispatchId === 'string' ? input.dispatchId : '',
      threadId: typeof input?.threadId === 'string' ? input.threadId : undefined,
      outcome: input?.outcome === 'cancelled' ? 'cancelled' : input?.outcome === 'finished' ? 'finished' : 'failed',
      summary: typeof input?.summary === 'string' ? input.summary : undefined,
      error: typeof input?.error === 'string' ? input.error : undefined,
      waiting: dispatchWaiting(input),
      seq: dispatchSeq(input),
    })
  );

  // A thread a bot started still runs but needs the person (`kind: 'input'`) or
  // looks stuck (`'stuck'`, startDurangoDispatchNotices in app/durangoDispatch.ts): its bot hears it now
  // instead of only when the turn ends. Same three routes as dispatchSettled.
  // `seq` is the live run's final report number: a notice that arrives after
  // that report is dropped. Each route tries once and says `{ retry: true }` when
  // it didn't get through; the renderer sends it again only if it still holds,
  // so a notice for a request the person answered meanwhile is never resent.
  const sendBotTaskNotice = async ({ taskId, threadId, kind, key, seq, detail }) => {
    const machineId = await getDurangoDeviceId().catch(() => null);
    if (!machineId || !taskId) return { ok: false, retry: true };
    const thread = threadId ? { threadId, machine: await getDispatchMachineName().catch(() => null), cloud: true } : null;
    const text = clipMiddle(String(detail ?? '').trim(), 3_000, { threadId });
    const notice = { kind, key, seq, detail: thread ? withThreadReportFooter(text, thread) : text };
    try {
      return await durangoClient.noticeBotTask({ taskId, machineId, ...(threadId ? { threadId } : {}), notice });
    } catch (failure) {
      console.warn('[durango bots] a bot task notice failed:', failure?.message ?? failure);
      // 4xx (a Durango without notices answers 404): final.
      if (failure instanceof DurangoError && failure.code === 'api' && failure.status && failure.status < 500) return { ok: false };
      return { ok: false, retry: true };
    }
  };
  ipcMain.handle('durango:dispatchNotice', async (_event, input) => {
    const dispatchId = typeof input?.dispatchId === 'string' ? input.dispatchId : '';
    const threadId = typeof input?.threadId === 'string' ? input.threadId : undefined;
    const kind = input?.kind === 'input' || input?.kind === 'stuck' ? input.kind : null;
    const key = typeof input?.key === 'string' ? input.key.trim().slice(0, 120) : '';
    const seq = dispatchSeq(input);
    const detail = typeof input?.detail === 'string' ? input.detail : '';
    if (!dispatchId || !kind || !key || seq === undefined) return { ok: false };
    if (dispatchId.startsWith(BOT_TASK_DISPATCH_PREFIX)) {
      return sendBotTaskNotice({ taskId: dispatchId.slice(BOT_TASK_DISPATCH_PREFIX.length), threadId, kind, key, seq, detail });
    }
    if (dispatchId.startsWith(LOCAL_BOT_DISPATCH_PREFIX)) {
      return localBots.threadNotice({ key: dispatchId.slice(LOCAL_BOT_DISPATCH_PREFIX.length), threadId, kind, noticeKey: key, seq, detail });
    }
    return dispatchWorker.notice({ dispatchId, threadId, kind, key, seq, detail });
  });

  const botOwnerRefs = (owner) => {
    const botId = typeof owner?.botId === 'string' && owner.botId.trim() ? owner.botId.trim().slice(0, 128) : undefined;
    const botName = typeof owner?.botName === 'string' && owner.botName.trim() ? owner.botName.trim().slice(0, 80) : undefined;
    const origin = typeof owner?.originDispatchId === 'string' ? owner.originDispatchId.trim() : '';
    const taskId = origin.startsWith(BOT_TASK_DISPATCH_PREFIX)
      ? origin.slice(BOT_TASK_DISPATCH_PREFIX.length).slice(0, 128)
      : undefined;
    const dispatchId =
      origin && !origin.startsWith(BOT_TASK_DISPATCH_PREFIX) && !origin.startsWith(LOCAL_BOT_DISPATCH_PREFIX)
        ? origin.slice(0, 128)
        : undefined;
    return {
      ...(botId ? { botId } : {}),
      ...(botName ? { botName } : {}),
      ...(taskId ? { taskId } : {}),
      ...(dispatchId ? { dispatchId } : {}),
    };
  };

  // Reports a non-bot-dispatched turn (Ship button or person typing on any
  // surface) in a bot-started thread back to that bot's inbox on Durango.
  const reportBotThreadTurn = async (input) => {
    const machineId = await getDurangoDeviceId().catch(() => null);
    const refs = botOwnerRefs(input?.owner);
    if (!machineId || (!refs.botId && !refs.taskId && !refs.dispatchId && !refs.botName)) {
      return { ok: false, retry: !machineId };
    }
    const machineName = await getDispatchMachineName().catch(() => null);
    const body = {
      machineId,
      ...refs,
      threadId: input.threadId,
      ...(typeof input.threadTitle === 'string' && input.threadTitle.trim() ? { threadTitle: input.threadTitle.trim().slice(0, 200) } : {}),
      ...(typeof input.projectName === 'string' && input.projectName.trim() ? { project: input.projectName.trim().slice(0, 120) } : {}),
      ...(machineName ? { machineName } : {}),
      trigger: input.trigger,
      ...(typeof input.changeId === 'string' && input.changeId.trim() ? { changeId: input.changeId.trim().slice(0, 64) } : {}),
      ...(typeof input.surface === 'string' && input.surface.trim() ? { surface: input.surface.trim().slice(0, 80) } : {}),
      ...(typeof input.promptPreview === 'string' && input.promptPreview.trim() ? { promptPreview: input.promptPreview.trim().slice(0, 300) } : {}),
      outcome: input.outcome,
      ...(input.summary ? { summary: clipMiddle(compactFileLinks(String(input.summary).trim()), 10_000, { threadId: input.threadId }) } : {}),
      ...(input.error ? { error: clipMiddle(String(input.error).trim(), 10_000, { threadId: input.threadId }) } : {}),
      ...(input.waiting?.length ? { waiting: input.waiting } : {}),
      ...(input.later === true ? { later: true } : {}),
      seq: input.seq,
    };
    for (const delay of [0, 2_000, 10_000, 30_000]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        return await durangoClient.reportBotThreadTurn(body);
      } catch (failure) {
        console.warn('[durango bots] reporting a bot thread turn failed:', failure?.message ?? failure);
        if (
          failure instanceof DurangoError &&
          failure.code === 'api' &&
          failure.status &&
          failure.status < 500 &&
          failure.status !== 429 &&
          failure.status !== 408
        ) {
          return { ok: false };
        }
      }
    }
    return { ok: false, retry: true };
  };

  const sendBotThreadTurnNotice = async (input) => {
    const machineId = await getDurangoDeviceId().catch(() => null);
    const refs = botOwnerRefs(input?.owner);
    if (!machineId || (!refs.botId && !refs.taskId && !refs.dispatchId && !refs.botName)) {
      return { ok: false, retry: !machineId };
    }
    const machineName = await getDispatchMachineName().catch(() => null);
    const body = {
      machineId,
      ...refs,
      threadId: input.threadId,
      ...(typeof input.threadTitle === 'string' && input.threadTitle.trim() ? { threadTitle: input.threadTitle.trim().slice(0, 200) } : {}),
      ...(typeof input.projectName === 'string' && input.projectName.trim() ? { project: input.projectName.trim().slice(0, 120) } : {}),
      ...(machineName ? { machineName } : {}),
      trigger: input.trigger,
      ...(typeof input.changeId === 'string' && input.changeId.trim() ? { changeId: input.changeId.trim().slice(0, 64) } : {}),
      ...(typeof input.surface === 'string' && input.surface.trim() ? { surface: input.surface.trim().slice(0, 80) } : {}),
      notice: { kind: input.kind, key: input.key, seq: input.seq, detail: clipMiddle(String(input.detail ?? '').trim(), 3_000, { threadId: input.threadId }) },
    };
    try {
      return await durangoClient.noticeBotThreadTurn(body);
    } catch (failure) {
      console.warn('[durango bots] a bot thread turn notice failed:', failure?.message ?? failure);
      if (
        failure instanceof DurangoError &&
        failure.code === 'api' &&
        failure.status &&
        failure.status < 500 &&
        failure.status !== 429 &&
        failure.status !== 408
      ) {
        return { ok: false };
      }
      return { ok: false, retry: true };
    }
  };

  // When a thread started by a signed-out local bot settles right after sign-in,
  // wait for the async local-bot upload (syncLocalBotsToDurango) so Convex has
  // its `localImportId` before we post; if unsynced local data remains, defer.
  const waitForLocalBotSyncBeforeDurangoReport = async (owner) => {
    const isLocalOwned = owner?.mode === 'local' || (typeof owner?.botId === 'string' && owner.botId.trim().startsWith('lb'));
    if (!isLocalOwned) return { ready: true };
    if (localBotsSync) await localBotsSync.catch(() => {});
    if (await localBots.hasDataToSync().catch(() => false)) {
      void syncLocalBotsToDurango();
      return { ready: false };
    }
    return { ready: true };
  };

  ipcMain.handle('bots:threadTurnSettled', async (_event, input) => {
    const threadId = typeof input?.threadId === 'string' ? input.threadId.trim() : '';
    const trigger = input?.trigger === 'ship_button' || input?.trigger === 'person' || input?.trigger === 'external' ? input.trigger : null;
    const seq = dispatchSeq(input);
    if (!threadId || !trigger || seq === undefined) return { ok: false };
    const outcome = input?.outcome === 'finished' ? 'finished' : 'failed';
    const summary = await withReportRefs({ ...input, outcome });
    const waiting = dispatchWaiting({ ...input, outcome });
    const error = typeof input?.error === 'string' ? input.error : undefined;
    const payload = {
      owner: input?.owner,
      threadId,
      threadTitle: typeof input?.threadTitle === 'string' ? input.threadTitle : undefined,
      projectName: typeof input?.projectName === 'string' ? input.projectName : undefined,
      trigger,
      changeId: typeof input?.changeId === 'string' ? input.changeId : undefined,
      surface: typeof input?.surface === 'string' ? input.surface : undefined,
      promptPreview: typeof input?.promptPreview === 'string' ? input.promptPreview : undefined,
      outcome,
      summary,
      error,
      waiting,
      later: input?.later === true,
      seq,
    };
    if (await getBotsIpc().localBotsMode()) {
      // Signed out: a thread owned by a Durango bot waits until sign-in; a local bot receives it here.
      if (input?.owner?.mode === 'durango') return { ok: false, retry: true };
      return localBots.threadTurnSettled({
        botId: input?.owner?.botId,
        botName: input?.owner?.botName,
        threadId,
        threadTitle: payload.threadTitle,
        project: payload.projectName,
        trigger,
        changeId: payload.changeId,
        surface: payload.surface,
        promptPreview: payload.promptPreview,
        outcome,
        summary,
        error,
        waiting,
        later: payload.later,
        seq,
      });
    }
    const syncReady = await waitForLocalBotSyncBeforeDurangoReport(input?.owner);
    if (!syncReady.ready) return { ok: false, retry: true };
    return reportBotThreadTurn(payload);
  });

  ipcMain.handle('bots:threadTurnNotice', async (_event, input) => {
    const threadId = typeof input?.threadId === 'string' ? input.threadId.trim() : '';
    const trigger = input?.trigger === 'ship_button' || input?.trigger === 'person' || input?.trigger === 'external' ? input.trigger : null;
    const kind = input?.kind === 'input' || input?.kind === 'stuck' ? input.kind : null;
    const key = typeof input?.key === 'string' ? input.key.trim().slice(0, 120) : '';
    const seq = dispatchSeq(input);
    const detail = typeof input?.detail === 'string' ? input.detail : '';
    if (!threadId || !trigger || !kind || !key || seq === undefined) return { ok: false };
    if (await getBotsIpc().localBotsMode()) {
      if (input?.owner?.mode === 'durango') return { ok: false, retry: true };
      return localBots.threadTurnNotice({
        botId: input?.owner?.botId,
        botName: input?.owner?.botName,
        threadId,
        threadTitle: typeof input?.threadTitle === 'string' ? input.threadTitle : undefined,
        project: typeof input?.projectName === 'string' ? input.projectName : undefined,
        trigger,
        changeId: typeof input?.changeId === 'string' ? input.changeId : undefined,
        surface: typeof input?.surface === 'string' ? input.surface : undefined,
        kind,
        noticeKey: key,
        seq,
        detail,
      });
    }
    const syncReady = await waitForLocalBotSyncBeforeDurangoReport(input?.owner);
    if (!syncReady.ready) return { ok: false, retry: true };
    return sendBotThreadTurnNotice({
      owner: input?.owner,
      threadId,
      threadTitle: typeof input?.threadTitle === 'string' ? input.threadTitle : undefined,
      projectName: typeof input?.projectName === 'string' ? input.projectName : undefined,
      trigger,
      changeId: typeof input?.changeId === 'string' ? input.changeId : undefined,
      surface: typeof input?.surface === 'string' ? input.surface : undefined,
      kind,
      key,
      seq,
      detail,
    });
  });


  ipcMain.handle('account:getSession', async () => verifyAccountSession());

  ipcMain.handle('account:startAuth', async () => {
    try {
      return await startDesktopAuth();
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  });

  // Durango Chat for the renderer (@chat mentions, profile memory). The key
  // never crosses into the renderer; only results and typed errors do.
  ipcMain.handle('durango:searchChats', async (_event, input) => {
    try {
      const query = typeof input?.query === 'string' ? input.query.slice(0, 200) : '';
      const result = await durangoClient.searchChats(query, {
        limit: input?.limit,
        cursor: typeof input?.cursor === 'string' ? input.cursor : undefined,
      });
      return { ok: true, ...result };
    } catch (error) {
      return durangoIpcError(error);
    }
  });


  // @chat links: open the chat's own URL when known (renderer or main saw it
  // in search results), else Durango Chat. Only http(s) URLs ever open.
  ipcMain.handle('durango:openChat', async (_event, input) => {
    const chatId = typeof input?.chatId === 'string' ? input.chatId.slice(0, 200) : '';
    if (!chatId) return { ok: false, error: 'Missing chat id.' };
    try {
      const rendererUrl = typeof input?.url === 'string' ? externalWebUrl(input.url) : null;
      const target = rendererUrl ?? externalWebUrl(await durangoClient.chatUrl(chatId));
      if (!target) return { ok: false, error: 'This chat link cannot be opened.' };
      await shell.openExternal(target);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message ?? 'Could not open the chat.' };
    }
  });

  ipcMain.handle('durango:profileMemory', async () => {
    const session = await readAccountSession();
    if (!durangoMock && !session?.token) return { ok: false, code: 'not_signed_in', block: '' };
    return durangoProfileMemory.get(session?.user?.id ?? 'mock');
  });

  ipcMain.handle('account:signOut', async () => {
    // While still signed in: Durango drops this machine's "Needs you" cards
    // from bot chats (no machine would answer them).
    await getBotsIpc().botThreadRequests.clear().catch(() => undefined);
    await clearAccountSession();
    return publishAccountState(null);
  });


  return {
    LOCAL_BOTS_MACHINE,
    botAttachments,
    botProjects,
    botRepliesAvailable,
    botReplyWorker,
    botSessions,
    botWarmHarnessProcesses,
    botWarmProcesses,
    chatInferenceWorker,
    checkoutSourceProject,
    claimDispatchRendererCommand,
    configureDurango,
    deployWatcher,
    dispatchWorker,
    durangoAccountKey,
    durangoRealtime,
    getAvailableBotProviders,
    getBotAllowedProviders: () => currentBotSettings.allowedBotProviders,
    getConfiguredProjects: () => configuredProjects,
    getDispatchConfigureSeq: () => dispatchConfigureSeq,
    getDispatchMachineName,
    isBotHarnessDown,
    isDispatchRendererCommand,
    isDispatchSignedIn,
    listDispatchModels,
    localBots,
    requestDispatchRendererCommand,
    runCompanionTurn,
    resolveDispatchRendererCommand,
    sourceCheckoutAvailable,
    syncLocalBotsToDurango,
    uploadBotProjectFile,
  };
}
