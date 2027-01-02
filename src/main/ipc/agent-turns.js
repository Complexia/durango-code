import { app, ipcMain, nativeImage } from 'electron';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { approvalExplainPrompt, approvalExplainTruncated, parseApprovalExplanation } from '../approval-explainer.js';
import { withClaudeEnv } from '../claude-env.js';
import { claudeSdkSessions, discardClaudeBackgroundShellTasks, disposeClaudeSdkSession, disposeClaudeSdkSessionAndWait, interruptClaudeSdkRun, listClaudeSlashCommands, notifyClaudeSession, refreshClaudeAfterSkillChange, runClaudeSdkTurn, steerClaudeSdkRun } from '../claude-driver.js';
import { unwatchUserActions, watchUserAction } from '../user-actions.js';
import { computerSettingsForRuntime, computerToolTips, getComputerManager } from '../computer-tools.js';
import { answerSecretRequest, listPendingSecretRequests, redactSecrets } from '../secret-requests.js';
import { codexUtilityPrivacyOptions, splitCodexConfigContextArgs } from '../codex-config.js';
import { resolveCodexBrowserRun } from '../codex-browser-integration.js';
import { startCodexBrowserHost } from '../codex-browser-host.js';
import { codexAppServerManager } from '../codex-app-server-manager.js';
import { spawnCodexServerProcess } from '../codex-server-process.js';
import { codexGoalRunDrivers, codexSteerableRunDrivers, createCodexAppServerDriver, isCodexModelCatalogError, runCodexGoalOp, steerCodexAppServerRun, CODEX_IMAGE_MIME_TYPES } from '../codex-driver.js';
import { antigravityEnvForOptions, commandForModel, resolveAntigravityLayeredOptions } from '../command-for-model.js';
import { durangoAgentEnv } from '../durango-agent-env.js';
import { NO_PROJECT_ID, prepareAgentWorkspace } from '../agent-run-preflight.js';
import { ACP_MAX_IMAGE_BYTES, ACP_MAX_TOTAL_BYTES, NATIVE_IMAGE_MIME_TYPES } from '../acp-prompt-blocks.js';
import { CLAUDE_IMAGE_MIME_TYPES } from '../claude-input.js';
import { DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES, ImageValidationError, SUPPORTED_IMAGE_MIME_TYPES, buildValidatedImageCache, validateAttachmentImages } from '../image-validation.js';
import { listThreadDurangoWorkspaces } from '../durango-workspaces.js';
import { captureTurnSnapshot, summarizeChangedFiles } from '../turn-changes.js';
import { createFxAcpDriver, fxReadOnlyOneShot, fxStatsFromPromptResult, fxSteerableRunDrivers, steerFxRun } from '../fx-driver.js';
import { prepareFxLaunch } from '../fx-provider.js';
import { antigravityChildTranscriptPath, handleAntigravitySubagentLine, resolveAntigravityChild } from '../antigravity-child-work.js';
import { antigravityExtraDirsFromArgs, antigravityRunDrivers, antigravityStatsFromPromptResult, buildAntigravitySystemPromptAppend, cancelAntigravityRun, createAntigravityAcpDriver, steerAntigravityRun } from '../antigravity-driver.js';
import { antigravitySessionManager } from '../antigravity-session-manager.js';
import { getProtectedAntigravitySessionIds } from '../../antigravity-storage-helpers.js';
import { createAntigravityCleanupController, createAntigravityCompactController, deleteSingleAntigravityConversation, listAntigravityConversations, removeAntigravitySessionFiles } from '../antigravity-session-files.js';
import { discoverAntigravitySkills, mergeAntigravitySlashCommands } from '../antigravity-skills.js';
import { listSkills } from '../skills.js';
import { checkDisconnectedCodexTurn } from '../codex-delivery.js';
import { withCodexClient } from '../codex-mcp-runtime.js';
import { codexSkillCommands } from '../codex-inputs.js';
import { createPromptSuggestionStream, promptSuggestionInstruction, promptSuggestionMode } from '../prompt-suggestions.js';
import { createCodexSuggestions } from '../codex-suggestions.js';
import { extractSkillNameFromActivity, normalizeSkillUsageKey, recordSkillUsage } from '../skills-usage.js';
import { createReasoningStream } from '../reasoning-stream.js';
import { createKimiAcpDriver, handleKimiSubagentLine, kimiPlanModeOneShot, kimiStatsFromSessionDisk, watchKimiSubagentSpawns } from '../kimi-driver.js';
import { sanitizeInitialActivities } from '../../subagent-reports.js';
import { ackSubagentReports, discardSubagentReports, handleSubagentResult, handleSubagentStarted, legacyMcpCleanupPromise, listSubagentReportThreads, openCodeMcpConfigContent, orionAcpHttpMcpServers, orionAcpMcpServers, peekSubagentReports, pendingSubagentStops, providerSupportsRunPlugin, providerSupportsThreadReader, registerMcpBridgeForRun, writeMuseMcpConfigRoot } from '../mcp-bridge.js';
import { isEffectiveThreadReaderBridgeReady, isMcpBridgeProvider, isRequiredThreadReaderBridgeMissing } from '../thread-reader-routing.js';
import { titleFromResponseText, utilityReplyFromOutput } from '../utility-reply.js';
import { isUtilityOneShotModelAllowed, resolveUtilityOneShotModel, runDirectGeminiApiOneShot } from '../utility-one-shot.js';
import { readThreadsIndex } from '../thread-storage.js';
import { codexReasoningEffortForModel, getAgentModels, invalidateAgentModelsCache, listAgentModelsWithAvailability, resolveLegacyAntigravityModelId } from '../models.js';
import { getNoProjectDirectoryPath } from '../paths.js';
import { activeAgentRuns, finalizingAgentRuns, killAgentChild, startingAgentRuns, stoppedAgentRuns, trackAgentShutdown, waitForAgentThreadShutdowns } from '../run-registry.js';
import { checkCommandAvailable, spawnInShell, spawnSpecForArgv, withLoginShellEnv } from '../shell-env.js';
import { extractSessionIdFromJsonEvent, isTerminalJsonEvent, jsonAdapterForProvider, sendsJsonEvents, stringifySummary } from '../stream-adapters.js';
import { recordCodexLimitUpdate } from '../provider-usage-limits.js';
import { createAssetLibrary } from '../asset-library.js';
import { readMcpRuntimeConfig } from '../mcps.js';
import { claudeOrionMcpServers, resolveOrionMcpsForRun } from '../orion-mcps.js';
import { readCachedCodexConfigured, withoutClaudeNativeMcps, withoutCodexNativeMcps } from '../provider-mcps.js';
import { issueMcpAppResourceHandle } from '../mcp-apps.js';
import { findKimiSessionIndexEntry, forkSessionOnDisk } from '../session-fork.js';
import { clearRunInitialActivities, emitAgentEvent, flushRunInitialActivities, registerRunInitialActivities, getAppWindows } from '../events.js';
import { browserModeFor, builtinBrowserTips, hasBuiltinBrowser, isChromeBridgeConnected, signedInBrowserFor } from '../browser-tools.js';
import { noteAgentRunOutputMessage, forgetAgentRunOutputMessage, getRemoteControlState } from '../remote-control.js';
import { readThreadForAgent } from '../thread-reader.js';
import { codexSubagentTitle, createSubagentTracker, cursorAgentTranscriptFile, handleCodexRolloutLine, handleCursorSubagentLine, watchCodexSubagentSpawns } from '../subagent-trackers.js';
import { cancelGrokRun, createGrokAcpDriver, GROK_FALLBACK_SLASH_COMMANDS, grokRunDrivers, grokStatsFromPromptResult, grokSubagentUpdatesCandidates, handleGrokSubagentLine } from '../grok-driver.js';
import { grokSessionManager } from '../grok-session-manager.js';

const BUILTIN_SLASH_COMMAND_NAMES = new Set([
  'goal',
  'review',
  'btw',
  'clear',
  'model',
  'compact',
  'plan',
  'help',
  'status',
  'logout',
]);

const discoverCodexSlashCommands = async (projectPath, forceReload = false) => {
  let lease;
  try {
    lease = await codexAppServerManager.acquire();
    const commands = await withCodexClient(lease, { version: app.getVersion(), requestMs: 2500 },
      async ({ request }) => codexSkillCommands(await request('skills/list', {
        cwds: projectPath ? [projectPath] : [], forceReload,
      })));
    if (commands) return commands;
  } catch {
    // Legacy app-servers can still discover local .agents/skills.
  } finally {
    lease?.release();
  }
  try {
    const trimmedProject =
      typeof projectPath === 'string' && projectPath.trim() ? projectPath.trim() : undefined;
    const result = await listSkills({ projectDir: trimmedProject });
    if (!result?.ok) return [];
    // Project scope wins over user scope, matching Codex's `.agents/skills` precedence.
    const ordered = [
      ...(Array.isArray(result.projectSkills) ? result.projectSkills : []),
      ...(Array.isArray(result.userSkills) ? result.userSkills : []),
    ];
    const seen = new Set();
    const commands = [];
    for (const skill of ordered) {
      if (!skill || skill.readOnly || !skill.providerStates?.codex?.enabled) continue;
      const rawName = String(skill.name || skill.id || '')
        .replace(/^\/+/, '')
        .trim();
      if (!rawName) continue;
      const normalized = rawName.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      commands.push({
        name: rawName,
        description: typeof skill.description === 'string' ? skill.description.trim() : '',
        argumentHint: '',
      });
    }
    return commands.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
};

export function registerAgentTurnIpc({
  accountConnectors,
  appShutdownError,
  isAppShutdownRequested,
  getBundledSkillsReady,
  codexGoalOpsByThread,
  completedCodexQuestions,
  disposeCodexGoalOpsForThread,
  disposeTitleGenerationsForThread,
  getCodexBrowserIntegrationStatus,
  getRemoteAntigravityHealthCollector,
  titleGenerationsByThread,
  disposeTerminalSessionAndWait,
  invalidateTerminalSession,
}) {
  const library = createAssetLibrary(app);
  ipcMain.handle('assetLibrary:enabled', () => library.enabled());
  ipcMain.handle('assetLibrary:setEnabled', (_event, enabled) => library.setEnabled(enabled));

  ipcMain.handle('agent:listModels', async (_event, input) => {
    const fresh = input?.force === true;
    return listAgentModelsWithAvailability({ fresh, refreshClaude: input?.refreshClaude === true });
  });

  ipcMain.handle('agent:supportsThreadReader', async (_event, providerId) =>
    providerSupportsThreadReader(providerId)
  );

  // A turn on another machine that @-mentions threads that machine can't read
  // (this machine's own, or a third machine's): read_thread's newest page of
  // each goes along as context (startRemoteTurn in App.tsx).
  ipcMain.handle('agent:readThreadsForMention', async (_event, input) => {
    const threadIds = (Array.isArray(input?.threadIds) ? input.threadIds : [])
      .filter((id) => typeof id === 'string' && id)
      .slice(0, 8);
    return Promise.all(
      threadIds.map(async (threadId) => ({ threadId, text: await readThreadForAgent({ thread_id: threadId }) }))
    );
  });

  const antigravityLiveSlashCommandsByProject = new Map(); // projectPath -> SlashCommandInfo[]
  const antigravityKnownSlashCommandProjects = new Set(); // projectPaths queried or pushed for Antigravity
  const grokLiveSlashCommandsByProject = new Map(); // projectPath -> SlashCommandInfo[]
  grokSessionManager.onDispose(() => {
    grokLiveSlashCommandsByProject.clear();
  });
  const codexKnownSlashCommandProjects = new Set(); // projectPaths queried for Codex
  // Monotonic counter incremented on every skill mutation so retiring `agy acp`
  // turns or overlapping discovery promises cannot overwrite newer slash commands.
  let antigravitySkillsGeneration = 0;
  let codexSkillsGeneration = 0;
  const codexSuggestions = createCodexSuggestions({ manager: codexAppServerManager, version: app.getVersion() });
  const ANTIGRAVITY_FALLBACK_SLASH_COMMANDS = [
    { name: 'compact', description: 'Compact conversation history to free context window', argumentHint: '' },
    { name: 'goal', description: 'Run a long-horizon goal autonomously', argumentHint: '<objective>' },
    { name: 'plan', description: 'Plan carefully before executing', argumentHint: '' },
  ];

  const refreshAntigravityAfterSkillChange = async (extraProjectPath) => {
    const generation = ++antigravitySkillsGeneration;
    const projectPaths = new Set([
      ...antigravityKnownSlashCommandProjects,
      ...antigravityLiveSlashCommandsByProject.keys(),
    ]);
    if (typeof extraProjectPath === 'string' && extraProjectPath.trim()) {
      projectPaths.add(extraProjectPath.trim());
    }
    // Live ACP command snapshots came from pre-mutation `agy acp` processes;
    // drop them so removed/disabled skills don't linger in the slash menu.
    antigravityLiveSlashCommandsByProject.clear();

    await antigravitySessionManager.recycleIdleSessions().catch(() => {});

    const windows = getAppWindows().filter(
      (win) => !win.isDestroyed() && !win.webContents.isDestroyed()
    );
    if (windows.length === 0 || projectPaths.size === 0) return;

    await Promise.all(
      [...projectPaths].map(async (projectPath) => {
        const skills = await discoverAntigravitySkills({ cwd: projectPath }).catch(() => []);
        if (generation !== antigravitySkillsGeneration) return;
        const commands = mergeAntigravitySlashCommands(ANTIGRAVITY_FALLBACK_SLASH_COMMANDS, skills);
        for (const win of windows) {
          if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
          win.webContents.send('agent:slashCommands', {
            projectPath,
            providerId: 'antigravity',
            commands,
          });
        }
      })
    );
  };

  const refreshCodexAfterSkillChange = async (extraProjectPath) => {
    const generation = ++codexSkillsGeneration;
    const projectPaths = new Set([...codexKnownSlashCommandProjects, '']);
    if (typeof extraProjectPath === 'string' && extraProjectPath.trim()) {
      projectPaths.add(extraProjectPath.trim());
    }

    const windows = getAppWindows().filter(
      (win) => !win.isDestroyed() && !win.webContents.isDestroyed()
    );
    if (windows.length === 0) return;

    await Promise.all(
      [...projectPaths].map(async (projectPath) => {
        const commands = await discoverCodexSlashCommands(projectPath || null, true);
        if (generation !== codexSkillsGeneration) return;
        for (const win of windows) {
          if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
          win.webContents.send('agent:slashCommands', {
            projectPath,
            providerId: 'codex',
            commands,
          });
        }
      })
    );
  };

  const refreshAllProvidersAfterSkillChange = async (extraProjectPath) => {
    grokLiveSlashCommandsByProject.clear();
    await Promise.allSettled([
      refreshAntigravityAfterSkillChange(extraProjectPath),
      refreshClaudeAfterSkillChange(extraProjectPath),
      refreshCodexAfterSkillChange(extraProjectPath),
      grokSessionManager.recycleIdleSessions(),
    ]);
  };

  ipcMain.handle('agent:listSlashCommands', async (event, input) => {
    const projectPath = typeof input?.projectPath === 'string' ? input.projectPath : null;
    if (input?.providerId === 'grok') {
      const live = projectPath ? grokLiveSlashCommandsByProject.get(projectPath) ?? [] : [];
      const commands = live.length > 0 ? live : [...GROK_FALLBACK_SLASH_COMMANDS];
      return {
        ok: true,
        commands,
        source: live.length > 0 ? 'live' : 'cache',
      };
    }
    if (input?.providerId === 'antigravity') {
      if (projectPath) antigravityKnownSlashCommandProjects.add(projectPath);
      let generation = antigravitySkillsGeneration;
      let live = projectPath ? antigravityLiveSlashCommandsByProject.get(projectPath) ?? [] : [];
      let skills = await discoverAntigravitySkills({ cwd: projectPath }).catch(() => []);
      if (generation !== antigravitySkillsGeneration) {
        generation = antigravitySkillsGeneration;
        live = projectPath ? antigravityLiveSlashCommandsByProject.get(projectPath) ?? [] : [];
        skills = await discoverAntigravitySkills({ cwd: projectPath }).catch(() => []);
      }
      const base = live.length > 0 ? live : ANTIGRAVITY_FALLBACK_SLASH_COMMANDS;
      const commands = mergeAntigravitySlashCommands(base, skills);
      return {
        ok: true,
        commands,
        source: live.length > 0 ? 'live' : 'cache',
      };
    }
    if (input?.providerId === 'codex') {
      if (projectPath) codexKnownSlashCommandProjects.add(projectPath);
      const commands = await discoverCodexSlashCommands(projectPath);
      return {
        ok: true,
        commands,
        source: 'live',
      };
    }
    return listClaudeSlashCommands({
      sender: event.sender,
      threadId: typeof input?.threadId === 'string' ? input.threadId : null,
      projectPath,
    });
  });

  // `/clear` in the composer: tear down only the thread's persistent Claude SDK
  // session (not the terminal PTY / goal ops that full thread disposal reaps),
  // so the next turn starts a fresh conversation.
  ipcMain.handle('agent:clearClaudeSession', (_event, threadId) =>
    typeof threadId === 'string' && threadId ? disposeClaudeSdkSession(threadId) : false
  );


  // The renderer reports a spawned subagent's outcome here, unblocking the
  // spawn_subagent MCP tool call that requested it.
  ipcMain.handle('orchestration:subagentResult', (_event, payload) => handleSubagentResult(payload));

  // The renderer created a spawned subagent's subthread: a background spawn's
  // call returns now (background-subagents.js).
  ipcMain.handle('orchestration:subagentStarted', (_event, payload) => handleSubagentStarted(payload));

  // A driver thread whose turn ended reads the background subagent reports it
  // never collected, keeping them in main until delivery is acknowledged.
  // Redact persisted metadata fields (title/model) before handing them to the
  // renderer so known secrets never land in Message.subagentReports.
  const serializeSubagentReports = (entries) =>
    entries.map(({ spawnId, childThreadId, title, model, ok, result, childMessageCount }) => ({
      spawnId,
      childThreadId,
      title: redactSecrets(title),
      model: redactSecrets(model),
      ok,
      result,
      ...(typeof childMessageCount === 'number' ? { childMessageCount } : {}),
    }));

  ipcMain.handle('orchestration:peekSubagentReports', (_event, threadId) => ({
    reports: serializeSubagentReports(peekSubagentReports(threadId)),
  }));

  ipcMain.handle('orchestration:ackSubagentReports', (_event, payload) => {
    ackSubagentReports(payload?.threadId, payload?.spawnIds);
    return { ok: true };
  });

  ipcMain.handle('orchestration:listSubagentReportThreads', () => ({
    threadIds: listSubagentReportThreads(),
  }));

  ipcMain.handle('orchestration:discardSubagentReports', (_event, threadIds) => {
    discardSubagentReports(Array.isArray(threadIds) ? threadIds : [threadIds]);
    return { ok: true };
  });

  // The renderer reports a subagent stop's outcome here, unblocking the
  // stop_subagent MCP tool call that requested it.
  ipcMain.handle('orchestration:subagentStopResult', (_event, payload) => {
    const pending = pendingSubagentStops.get(payload?.stopId);
    if (!pending) return { ok: false };
    pendingSubagentStops.delete(payload.stopId);
    pending.resolve(
      payload.ok
        ? payload.result || 'Subagent stopped.'
        : `Could not stop subagent: ${payload.result || 'unknown error'}`
    );
    return { ok: true };
  });

  ipcMain.handle('agent:runTurn', async (event, input) => {
    if (isAppShutdownRequested()) {
      return { ok: false, error: appShutdownError() };
    }
    const runId = input?.runId || crypto.randomUUID();
    if (!input?.aside) codexSuggestions.cancel(input?.threadId);
    // Synchronous, before the first await: IPC handlers start in arrival
    // order, so a stop/steer sent after this runTurn is guaranteed to see the
    // entry (or the fully registered run).
    const startupController = new AbortController();
    startingAgentRuns.set(runId, {
      aborted: false,
      threadId: input?.threadId,
      abortController: startupController,
    });
    // Paired controllers stream the run's events into their copy of this message.
    noteAgentRunOutputMessage(runId, input?.outputMessageId, input?.threadId, input?.aside);
    const initialActivities = sanitizeInitialActivities(input?.initialActivities);
    if (initialActivities.length > 0 && typeof input?.threadId === 'string' && input.threadId) {
      registerRunInitialActivities(runId, input.threadId, initialActivities);
    }
    let turnStarted = false;
    let validatedImages = null;
    try {
      if (
        !input?.threadId ||
        !input?.prompt ||
        !input?.modelId ||
        (!input?.projectPath && input?.projectId !== NO_PROJECT_ID)
      ) {
        return { ok: false, error: 'Missing threadId, projectPath, prompt, or modelId.' };
      }
      // The No project scratch directory is Orion's own; normalize stale
      // persisted paths and recreate it if cleaned up rather than failing.
      const preparedWorkspace = await prepareAgentWorkspace({
        projectId: input.projectId,
        projectPath: input.projectPath,
        noProjectDir: getNoProjectDirectoryPath(),
      });
      await getBundledSkillsReady();
      if (!preparedWorkspace.ok) {
        return { ok: false, error: preparedWorkspace.error };
      }
      if (preparedWorkspace.projectPath !== input.projectPath) {
        input = { ...input, projectPath: preparedWorkspace.projectPath };
      }

      // Kick off the git baseline snapshot at the top of startup so `git status`
      // overlaps with CLI checks, image validation, MCP discovery, session
      // acquisition, and driver handshake instead of sitting on the TTFT path.
      // Protocol drivers await it right before `turn/start` / `session/prompt`;
      // Claude awaits it in parallel with connector readiness; one-shot CLIs
      // await it right before spawn; `summarizeChangedFiles` awaits it safely on
      // early failure.
      // A /btw aside runs next to the thread's turn, whose changes are not its own.
      const beforeSnapshot = input.aside
        ? Promise.resolve(null)
        : captureTurnSnapshot({
            threadId: input.threadId,
            projectPath: input.projectPath,
            listWorkspaces: listThreadDurangoWorkspaces,
          }).catch(() => null);

      // A newly opened window can submit a turn while startup cleanup is still
      // running. Do not let a provider load the stale persistent MCP entries
      // that cleanup is removing.
      await legacyMcpCleanupPromise;

      const models = await getAgentModels();
      const legacyAntigravity = models.some((candidate) => candidate.id === input.modelId)
        ? null
        : resolveLegacyAntigravityModelId(models, input.modelId);
      const model =
        models.find((candidate) => candidate.id === input.modelId) ?? legacyAntigravity?.model;
      if (!model) {
        return { ok: false, error: `Unknown model: ${input.modelId}` };
      }

      if (model.providerId === 'antigravity') {
        const checkedOptions = resolveAntigravityLayeredOptions({
          globalOptions: input.providerOptions,
          projectOverrides: input.antigravityProjectOverrides,
          threadOverrides: input.antigravityThreadOverrides,
          cwd: input.projectPath,
        });
        if (!checkedOptions.ok) {
          return { ok: false, error: checkedOptions.error };
        }
        input = { ...input, providerOptions: checkedOptions.normalized };
      }

      // Safety net: Claude Code CLI threads run in an embedded terminal
      // (terminal:* IPC), never as one-shot turns — its slug is not a model.
      if (input.modelId === 'claude:claude-code-cli') {
        return { ok: false, error: 'Claude Code CLI runs in the embedded terminal, not as agent turns' };
      }

      const available = await checkCommandAvailable(model.command);
      if (!available) {
        return { ok: false, error: `${model.command} is not installed or not on PATH.` };
      }

      // Pre-flight image validation before resolving MCPs, spawning any provider
      // CLI, or touching persistent sessions (Antigravity/Claude/Codex). A corrupt,
      // truncated, empty, or disguised image fails cleanly up front instead of
      // poisoning the active session or subsequent turns. Retain validated
      // buffers only for providers that inline base64 images so prompt builders
      // avoid a second disk read and decode/hash pass.
      const isAcpImageProvider =
        model.providerId === 'antigravity' ||
        model.providerId === 'fx' ||
        model.providerId === 'grok' ||
        model.providerId === 'kimi';
      const needsImageBuffers =
        (model.providerId === 'claude' && !input.aside) || isAcpImageProvider;
      if (Array.isArray(input.attachments) && input.attachments.length > 0) {
        const validationOptions = imageValidationOptionsForProvider(model.providerId);
        try {
          const validatedResults = await validateAttachmentImages(input.attachments, {
            ...validationOptions,
            nativeImage,
            retainBuffer: needsImageBuffers,
            ...(isAcpImageProvider ? { maxRetainTotalBytes: ACP_MAX_TOTAL_BYTES } : {}),
          });
          if (needsImageBuffers && validatedResults.length > 0) {
            validatedImages = buildValidatedImageCache(validatedResults);
          }
        } catch (error) {
          if (error instanceof ImageValidationError) {
            return { ok: false, error: error.message };
          }
          throw error;
        }
      }

      // MCP servers connected to Orion: every enabled one plus any the thread
      // attached with an @-mention. One-shot asides and reviews keep the
      // provider's own configuration only.
      const orionMcps =
        input.aside || input.codexReview
          ? { servers: [], needsSignIn: [] }
          : await resolveOrionMcpsForRun(input.mcpServerIds, { signal: startupController.signal }).catch((error) => {
              // Cancellation is handled below; storage failures must stop startup.
              if (startupController.signal.aborted) return { servers: [], needsSignIn: [] };
              throw error;
            });
      if (startupController.signal.aborted) {
        const aborted = startingAgentRuns.get(runId);
        return aborted?.abortError ? { ok: false, error: aborted.abortError } : { ok: true, runId };
      }
      // Connectors from the Durango account join Durango Code's own servers.
      // Best effort: they never make a turn fail.
      const connectors =
        input.aside || input.codexReview
          ? []
          : await accountConnectors.forRun({ threadMcps: orionMcps });
      if (startupController.signal.aborted) {
        const aborted = startingAgentRuns.get(runId);
        return aborted?.abortError ? { ok: false, error: aborted.abortError } : { ok: true, runId };
      }
      const assets = input.projectId === NO_PROJECT_ID ? null : library.forTurn(input, orionMcps.servers, connectors);
      const accountMcps = assets ? [...connectors, assets] : connectors;
      if (orionMcps.needsSignIn.length > 0) {
        emitAgentEvent(event.sender, {
          runId,
          threadId: input.threadId,
          type: 'chunk',
          chunk: `_${orionMcps.needsSignIn
            .map((name) => `@${name}`)
            .join(', ')} ${
            orionMcps.needsSignIn.length === 1 ? 'needs' : 'need'
          } a new sign-in (Settings → Skills & MCPs), so ${
            orionMcps.needsSignIn.length === 1 ? 'it was' : 'they were'
          } not loaded for this turn._\n\n`,
        });
      }

      // Claude turns run on a persistent Agent SDK session (one CLI process per
      // thread) so background subagents and their task notifications survive
      // turn boundaries. `/btw` asides must not touch the thread's live
      // session, so they keep the one-shot forked-CLI path below.
      if (model.providerId === 'claude' && !input.aside) {
        const claudeResult = await runClaudeSdkTurn({
          sender: event.sender,
          input: {
            ...input,
            // Servers shared from Claude Code already load from its own config.
            orionMcpServers: claudeOrionMcpServers(
              await withoutClaudeNativeMcps([...orionMcps.servers, ...accountMcps], input.projectPath)
            ),
          },
          model,
          runId,
          initialSnapshot: beforeSnapshot,
          validatedImages,
        });
        if (claudeResult?.ok) turnStarted = true;
        return claudeResult;
      }

      const jsonMode = sendsJsonEvents(model.providerId);
      const adapter = jsonAdapterForProvider(model.providerId);
      const REASONING_EMIT_INTERVAL_MS = 150;

      // A branched thread's first turn must not resume the parent's session in
      // place. claude/opencode fork natively via CLI flags and antigravity forks
      // natively over ACP `session/fork`. Codex uses thread/fork. Other sessions are copied
      // on disk here and the copy is resumed instead. If the copy fails, start
      // fresh — never touch the parent's session.
      let initialResumeId =
        typeof input.resumeSessionId === 'string' && input.resumeSessionId
          ? input.resumeSessionId
          : null;
      const forkRequested = Boolean(input.forkSession) && Boolean(initialResumeId);
      const forkWithNativeFlag =
        forkRequested &&
        (model.providerId === 'claude' ||
          model.providerId === 'codex' ||
          model.providerId === 'opencode' ||
          model.providerId === 'antigravity');
      if (forkRequested && !forkWithNativeFlag) {
        initialResumeId = await forkSessionOnDisk(model.providerId, initialResumeId);
        if (!initialResumeId) {
          emitAgentEvent(event.sender, {
            runId,
            threadId: input.threadId,
            type: 'chunk',
            chunk: "_Couldn't copy the parent thread's session; starting this branch fresh._\n\n",
          });
        }
      }

      // One spawn of the provider CLI. If resuming a prior session fails before
      // producing output, close() falls back to a single fresh attempt.
      const useAcp =
        model.providerId === 'grok' ||
        model.providerId === 'kimi' ||
        model.providerId === 'antigravity' ||
        model.providerId === 'fx';
      // Codex goal runs (/goal) are driven over `codex app-server` JSON-RPC —
      // the goal runtime auto-continues turns only inside a live app-server.
      const useCodexGoal =
        model.providerId === 'codex' && Boolean(input.codexGoal) && typeof input.codexGoal === 'object';
      const useCodexReview =
        model.providerId === 'codex' &&
        Boolean(input.codexReview) &&
        typeof input.codexReview === 'object';
      const useCodexAppServer = model.providerId === 'codex';
      // Thread + model for `durango-code change create|amend` (durango-agent-env.js).
      const runAgentEnv = input.aside ? {} : durangoAgentEnv({ threadId: input.threadId, model });
      // Resolve user/plugin MCP definitions before allocating the per-run
      // bridge. If Codex cannot list or parse its MCP configuration, startup
      // fails without leaving a bridge session or temporary plugin directory.
      // Resolve from the turn's workspace and process-level config flags so
      // project .codex/config.toml and selected profiles match the app-server
      // process that consumes the result. Full definitions may contain
      // environment values or headers, so only the app-server path receives
      // them over local JSON-RPC. One-shot /btw execs keep inheriting the user's
      // base Codex MCP configuration unchanged.
      // Customized Codex runs use a project-local process; ordinary runs use
      // the shared app-server whose login shell starts at home.
      const codexHasProcessArgs =
        typeof input.providerOptions?.extraArgs === 'string' &&
        input.providerOptions.extraArgs.trim().length > 0;
      const codexShellCwd = codexHasProcessArgs ? input.projectPath : os.homedir();
      // Reuse equivalent native servers and reject unsafe name collisions. A
      // collision caused by an account connector drops the account connectors
      // instead of failing the turn.
      const codexMcpServers = async () => {
        const options = {
          cwd: input.projectPath,
          shellCwd: codexShellCwd,
          configArgs: splitCodexConfigContextArgs(input.providerOptions).configArgs,
        };
        if (accountMcps.length === 0) return withoutCodexNativeMcps(orionMcps.servers, options);
        try {
          return await withoutCodexNativeMcps([...orionMcps.servers, ...accountMcps], options);
        } catch {
          return withoutCodexNativeMcps(orionMcps.servers, options);
        }
      };
      let runtimeInput =
        useCodexAppServer
          ? {
              ...input,
              // The run's own servers load on demand through the bridge below.
              mcpRuntimeConfig: await readMcpRuntimeConfig({
                cwd: input.projectPath,
                shellCwd: codexShellCwd,
                configArgs: splitCodexConfigContextArgs(input.providerOptions).configArgs,
                readConfigured: readCachedCodexConfigured,
              }),
            }
          : input;
      // fx chooses its route (subscription first, then the billed provider) and
      // credentials before the process starts: its ACP initialize already
      // needs a usable startup provider.
      let fxLaunch = null;
      if (model.providerId === 'fx') {
        try {
          fxLaunch = await prepareFxLaunch({
            interactive: input.humanOrigin === true && !input.aside && !input.spawnedSubagent,
            slug: model.slug,
            providerOptions: input.providerOptions,
            accessMode: input.accessMode || 'full-access',
          });
        } catch (error) {
          if (!startupController.signal.aborted) {
            return { ok: false, error: error?.message ?? String(error) };
          }
        }
        if (startupController.signal.aborted) {
          const aborted = startingAgentRuns.get(runId);
          return aborted?.abortError ? { ok: false, error: aborted.abortError } : { ok: true, runId };
        }
      }
      // spawn_subagent for non-Claude drivers: hand the CLI the bridge shim as
      // an `orion` MCP server. One token per runTurn call — a resume-fallback
      // reattempt reuses it; the last attempt's finalizeRun releases it.
      const bridgeProvider = isMcpBridgeProvider(model.providerId);
      const supportsRunPlugin =
        bridgeProvider && (await providerSupportsRunPlugin(model.providerId));
      if (orionMcps.servers.length > 0 && !supportsRunPlugin) {
        return {
          ok: false,
          error: `This ${model.providerId} installation cannot load Durango Code MCP servers: ${orionMcps.servers.map((server) => `@${server.name}`).join(', ')}. Update the provider CLI or switch providers.`,
        };
      }
      const usePersistentAntigravity =
        model.providerId === 'antigravity' && !input.aside && !input.spawnedSubagent;
      const usePersistentGrok =
        model.providerId === 'grok' && !input.aside && !input.spawnedSubagent;
      const createRunOrionMcp = async () =>
        input.aside || input.codexReview || !bridgeProvider || !supportsRunPlugin
          ? null
          : registerMcpBridgeForRun({
              getSender: () => event.sender,
              threadId: input.threadId,
              runId,
              projectPath: input.projectPath,
              projectId: typeof input.projectId === 'string' ? input.projectId : null,
              providerId: model.providerId,
              modelId: model.id,
              accessMode: input.accessMode || 'full-access',
              hopDepth: input.hopDepth,
              remoteOriginChain: input.remoteOriginChain,
              browserMode: browserModeFor(model.providerId, input.providerOptions, input.accessMode || 'full-access', {
                chromeConnected: isChromeBridgeConnected(),
              }),
              // Not in the provider's config: the bridge connects them when the
              // agent loads them (load_tools / call_app_tool, mcp-on-demand.js).
              // Codex skips servers its own config already runs.
              userServers:
                model.providerId === 'codex'
                  ? await codexMcpServers()
                  : [...orionMcps.servers, ...accountMcps],
              attachedServerIds: Array.isArray(input.mcpServerIds) ? input.mcpServerIds : [],
            });
      const antigravityEnv =
        model.providerId === 'antigravity' ? antigravityEnvForOptions(runtimeInput.providerOptions) : {};
      const turnSkillsGeneration = antigravitySkillsGeneration;
      const acquireAntigravityLease = async ({ resumeSessionIdOverride } = {}) => {
        const effectiveResumeId =
          resumeSessionIdOverride !== undefined
            ? resumeSessionIdOverride
            : forkRequested
              ? null
              : (input.resumeSessionId || null);
        const lease = await antigravitySessionManager.acquire({
          threadId: input.threadId,
          cwd: input.projectPath,
          accessMode: input.accessMode || 'full-access',
          commandArgs: commandForModel(model, {
            ...runtimeInput,
            acp: true,
            resumeSessionId: effectiveResumeId,
          }),
          env: withClaudeEnv({
            ...process.env,
            FORCE_COLOR: '0',
            NO_COLOR: '1',
            ...antigravityEnv,
            ...runAgentEnv,
          }),
          // A warm process keeps its environment: a new model or auto-compact
          // override needs a new one so the env stays right.
          envKey: JSON.stringify([
            runAgentEnv.DURANGO_MODEL ?? '',
            antigravityEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? '',
          ]),
          agent: runtimeInput.providerOptions?.antigravityAgent ?? '',
          additionalDirectories: runtimeInput.providerOptions?.antigravityAdditionalDirectories ?? [],
          mcpKey: JSON.stringify({
            servers: [...orionMcps.servers, ...accountMcps],
            projectId: typeof input.projectId === 'string' ? input.projectId : null,
            interactive: !input.spawnedSubagent,
            remoteHopBucket: Number(input.hopDepth) >= 1 ? 1 : 0,
          }),
          resumeSessionId: effectiveResumeId,
          createMcp: createRunOrionMcp,
          rebindMcp: (mcp) =>
            mcp.rebindTurn?.({
              runId,
              modelId: model.id,
              accessMode: input.accessMode || 'full-access',
              hopDepth: input.hopDepth,
              remoteOriginChain: input.remoteOriginChain,
              browserMode: browserModeFor(model.providerId, input.providerOptions, input.accessMode || 'full-access', {
                chromeConnected: isChromeBridgeConnected(),
              }),
              getSender: () => event.sender,
            }),
        });
        if (lease && !lease.reused) {
          lease.entry.skillsGeneration = turnSkillsGeneration;
        }
        return lease;
      };
      let antigravityLease = usePersistentAntigravity ? await acquireAntigravityLease() : null;
      if (antigravityLease && !antigravityLease.reused) {
        antigravityLease.entry.skillsGeneration = turnSkillsGeneration;
      }
      const acquireGrokLease = async ({ resumeSessionIdOverride } = {}) => {
        const effectiveResumeId =
          resumeSessionIdOverride !== undefined
            ? resumeSessionIdOverride
            : (initialResumeId || null);
        const commandArgs = commandForModel(model, {
          ...runtimeInput,
          acp: true,
          resumeSessionId: effectiveResumeId,
        });
        // Reasoning effort and Speed (Fast) update in-session over ACP
        // `session/set_config_option`, so exclude `--reasoning-effort` from
        // the reuse signature to keep the warm process alive across toggles.
        const signatureArgs = commandForModel(model, {
          ...runtimeInput,
          grokReasoningEffort: undefined,
          acp: true,
          resumeSessionId: effectiveResumeId,
        });
        return grokSessionManager.acquire({
          threadId: input.threadId,
          cwd: input.projectPath,
          accessMode: input.accessMode || 'full-access',
          commandArgs,
          signatureArgs,
          env: withClaudeEnv({
            ...process.env,
            FORCE_COLOR: '0',
            NO_COLOR: '1',
            ...runAgentEnv,
          }),
          envKey: JSON.stringify([runAgentEnv.DURANGO_MODEL ?? '']),
          mcpKey: JSON.stringify({
            servers: [...orionMcps.servers, ...accountMcps],
            projectId: typeof input.projectId === 'string' ? input.projectId : null,
            interactive: !input.spawnedSubagent,
            remoteHopBucket: Number(input.hopDepth) >= 1 ? 1 : 0,
          }),
          resumeSessionId: effectiveResumeId,
          createMcp: createRunOrionMcp,
          rebindMcp: (mcp) =>
            mcp.rebindTurn?.({
              runId,
              modelId: model.id,
              accessMode: input.accessMode || 'full-access',
              hopDepth: input.hopDepth,
              remoteOriginChain: input.remoteOriginChain,
              browserMode: browserModeFor(model.providerId, input.providerOptions, input.accessMode || 'full-access', {
                chromeConnected: isChromeBridgeConnected(),
              }),
              getSender: () => event.sender,
            }),
        });
      };
      let grokLease = usePersistentGrok ? await acquireGrokLease() : null;
      const releaseRunStartupResources = async () => {
        if (antigravityLease) {
          const lease = antigravityLease;
          antigravityLease = null;
          await lease.release({ keepAlive: false });
        } else if (grokLease) {
          const lease = grokLease;
          grokLease = null;
          await lease.release({ keepAlive: false });
        } else {
          orionMcp?.release();
        }
      };
      let orionMcp = antigravityLease
        ? antigravityLease.orionMcp
        : grokLease
          ? grokLease.orionMcp
          : await createRunOrionMcp();
      const openCodeConfig =
        model.providerId === 'opencode'
          ? openCodeMcpConfigContent(orionMcp, process.env.OPENCODE_CONFIG_CONTENT)
          : null;
      // Muse takes the bridge through a synthetic XDG config root (its settings
      // file is the only MCP intake); built once per runTurn so a resume
      // fallback reattempt reuses it, and removed with the token dir on release.
      const museConfigRoot =
        model.providerId === 'muse' ? await writeMuseMcpConfigRoot(orionMcp) : null;
      // The renderer's capability probe only establishes that this provider can
      // accept the bridge. A referenced-thread turn also needs this run's shim,
      // socket token, and provider-specific plugin/config registration to have
      // succeeded. OpenCode registration is not effective unless its inline MCP
      // config could also be merged and passed to the child.
      const effectiveThreadReaderBridgeReady = isEffectiveThreadReaderBridgeReady(
        model.providerId,
        Boolean(orionMcp),
        Boolean(openCodeConfig),
        Boolean(museConfigRoot)
      );
      if (orionMcps.servers.length > 0 && !effectiveThreadReaderBridgeReady) {
        await releaseRunStartupResources();
        return {
          ok: false,
          error: `Durango Code could not load MCP servers for this run: ${orionMcps.servers.map((server) => `@${server.name}`).join(', ')}. Try again or switch providers.`,
        };
      }
      if (
        isRequiredThreadReaderBridgeMissing(
          model.providerId,
          // @chat mentions need read_chat from the same bridge as read_thread.
          input.hasThreadMentions === true || input.hasChatMentions === true,
          effectiveThreadReaderBridgeReady
        )
      ) {
        await releaseRunStartupResources();
        return {
          ok: false,
          error: input.hasThreadMentions
            ? 'Durango Code could not make read_thread available for this run. Try the referenced-thread turn again.'
            : 'Durango Code could not make read_chat available for this run. Try the Durango chat mention again.',
        };
      }
      let browserHost;
      let ownsBrowserTurn;
      if (model.providerId === 'codex') {
        const accessMode = input.accessMode || 'full-access';
        const chromeConnected = isChromeBridgeConnected();
        const route = await resolveCodexBrowserRun({
          options: input.providerOptions,
          accessMode,
          appServer: useCodexAppServer,
          review: useCodexReview,
          builtin: Boolean(orionMcp),
          chromeConnected,
          cuaOverride: runtimeInput.mcpRuntimeConfig?.mcp_servers?.cua_repl,
          probe: getCodexBrowserIntegrationStatus,
        });
        runtimeInput = { ...runtimeInput, providerOptions: route.options, codexDesktopHostMissing: route.unavailable === true };
        if (route.host) {
          // Keep extension sessions off the shared server. The signing key
          // lives in the main process and each endpoint belongs to one run.
          try {
            browserHost = await startCodexBrowserHost((session, turn) =>
              !stoppedAgentRuns.has(runId) && ownsBrowserTurn?.(session, turn) === true
            );
          } catch {
            runtimeInput.codexDesktopHostMissing = true;
          }
        }
        // Advertise the dual route only after this run owns a private host.
        const browserMode = browserModeFor('codex', route.options, accessMode, { chromeConnected });
        orionMcp?.setBrowserMode?.(browserMode === 'dual' && !browserHost ? 'durango-chrome' : browserMode);
      }
      // Per-process Codex flags cannot be isolated on a shared server. Keep
      // those uncommon customized runs on the direct path; ordinary turns use
      // one Orion-owned server and an isolated WebSocket per active run.
      let codexAppServerLease =
        useCodexAppServer && !codexHasProcessArgs && !browserHost
          ? await codexAppServerManager.acquire()
          : null;

      let antigravityProcessRetries = 0;
      const MAX_ANTIGRAVITY_PROCESS_RETRIES = 2;

      const startAttempt = (resumeSessionId, forceDirectCodexAppServer = false, attemptOptions = {}) => {
      const persistentCodexAppServer = Boolean(
        useCodexAppServer &&
          !forceDirectCodexAppServer &&
          codexAppServerLease?.persistent &&
          codexAppServerLease.child
      );
      const persistentAntigravity = Boolean(
        usePersistentAntigravity && antigravityLease?.child
      );
      const persistentGrok = Boolean(
        usePersistentGrok && grokLease?.child
      );
      const suggestionMode = promptSuggestionMode(model.providerId, input, persistentCodexAppServer);
      const prompt = suggestionMode === 'inline' && !useCodexAppServer
        ? `${input.prompt}\n\n${promptSuggestionInstruction}`
        : input.prompt;
      const args = commandForModel(model, {
        ...runtimeInput,
        prompt,
        acp: useAcp,
        codexAppServer: useCodexAppServer,
        resumeSessionId,
        forkSession: forkWithNativeFlag && Boolean(resumeSessionId),
        orionMcp,
      });
      const childEnv = withClaudeEnv(
        withLoginShellEnv(process.env, {
          overrides: {
            FORCE_COLOR: '0',
            NO_COLOR: '1',
            ...(openCodeConfig ? { OPENCODE_CONFIG_CONTENT: openCodeConfig } : {}),
            ...(museConfigRoot ? { XDG_CONFIG_HOME: museConfigRoot } : {}),
            ...(fxLaunch ? fxLaunch.env : {}),
            ...antigravityEnv,
            // A per-run process; the shared Codex app-server gets these as
            // per-thread config instead (codexAgentEnvConfig).
            ...(useCodexAppServer ? {} : runAgentEnv),
          },
        })
      );
      const spawnSpec = spawnSpecForArgv(args, { env: childEnv });
      const child = persistentCodexAppServer
        ? codexAppServerLease.child
        : persistentAntigravity
        ? antigravityLease.child
        : persistentGrok
        ? grokLease.child
        : (useCodexAppServer ? spawnCodexServerProcess : spawn)(spawnSpec.command, spawnSpec.args, {
            ...spawnSpec.options,
            // Shared-server startup/connection failures retry directly. Keep
            // the shell context used by MCP discovery on every attempt; the
            // driver's thread/start or thread/resume supplies the project cwd.
            cwd: useCodexAppServer ? codexShellCwd : input.projectPath,
            ...(browserHost ? { browserHost } : {}),
            env: childEnv,
            // Own process group on POSIX so killAgentChild can reap descendants.
            ...(useCodexAppServer ? {} : { detached: process.platform !== 'win32' }),
            // ACP and app-server runs speak JSON-RPC over stdin; one-shot CLIs
            // take no input.
            stdio: [useAcp || useCodexAppServer ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          });

      if (browserHost) {
        child.once('exit', browserHost.close);
        child.once('error', browserHost.close);
      }

      const MAX_AGENT_STDERR_CHARS = 64 * 1024;
      let stderr = '';
      const appendStderr = (chunk) => {
        const text = typeof chunk === 'string' ? chunk : String(chunk ?? '');
        if (!text) return;
        if (text.length >= MAX_AGENT_STDERR_CHARS) {
          stderr = text.slice(-MAX_AGENT_STDERR_CHARS);
        } else {
          const combined = stderr + text;
          stderr = combined.length > MAX_AGENT_STDERR_CHARS ? combined.slice(-MAX_AGENT_STDERR_CHARS) : combined;
        }
      };
      let stdoutSeen = false;
      let fatalError = null;
      let fatalMeta = null;
      let acceptedCodexSessionId = resumeSessionId;
      let codexActionAccepted = false;
      const stdoutDecoder = new StringDecoder('utf8');
      const jsonChunks = [];
      const streamContext = { textSeen: false };
      const knownToolActivities = new Map();

      // codex's exec --json stream emits no item at all when the model spawns a
      // collaboration subagent — only bare "Waiting for subagents" rows once it
      // waits on them — so the parent's steps never said what was delegated.
      // Mirror each tracked subagent as a step naming it and its task, matching
      // how claude's Task tool_use row reads.
      const emitCodexSubagentStep = (meta) => {
        emitAgentEvent(event.sender, {
          runId,
          threadId: input.threadId,
          type: 'activity',
          activity: {
            key: `subagent:${meta.id}`,
            type: 'tool',
            kind: 'task',
            title: `Subagent - ${meta.title || meta.kind || 'codex agent'}`,
            detail: stringifySummary(meta.prompt ?? '', 300),
            status: meta.status === 'error' ? 'error' : meta.status === 'running' ? 'running' : 'done',
          },
        });
      };

      // Native subagents (codex collaboration spawns, cursor Task tool): tail
      // each spawned subagent's on-disk transcript and stream it to the
      // renderer as its own switchable thread.
      const subagentTracker = createSubagentTracker({
        providerId: model.providerId,
        threadId: input.threadId,
        getSender: () => event.sender,
        getRunId: () => runId,
        onMeta: model.providerId === 'codex' ? emitCodexSubagentStep : undefined,
      });
      // Codex app-server exposes the plaintext spawn prompt live, while the
      // child rollout stores its body encrypted. The app-server item and the
      // filesystem watcher can arrive in either order, so retain metadata until
      // the child tracker exists and update it immediately when it already does.
      const pendingCodexSubagentMetadata = new Map();
      const receiveCodexSubagentMetadata = ({ id, prompt, model: childModel, reasoningEffort }) => {
        if (typeof id !== 'string' || !id) return;
        const previous = pendingCodexSubagentMetadata.get(id) ?? {};
        const metadata = {
          ...previous,
          ...(typeof prompt === 'string' && prompt ? { prompt } : {}),
          ...(typeof childModel === 'string' && childModel ? { model: childModel } : {}),
          ...(typeof reasoningEffort === 'string' && reasoningEffort ? { reasoningEffort } : {}),
        };
        if (subagentTracker.update(id, metadata)) {
          pendingCodexSubagentMetadata.delete(id);
        } else {
          pendingCodexSubagentMetadata.set(id, metadata);
        }
      };
      let codexSpawnWatcher = null;
      let kimiSpawnWatcher = null;
      // Kimi subagents live under the session's own directory; watching can
      // only start once the ACP dialog reports the session id.
      const ensureKimiSpawnWatcher = async (sessionId, baselineExisting) => {
        if (kimiSpawnWatcher || model.providerId !== 'kimi' || !sessionId) return;
        // A brand-new session's index entry may lag the session/new response by
        // a moment — retry briefly before giving up on subagent tracking.
        let entry = null;
        for (let attempt = 0; attempt < 10 && !entry; attempt += 1) {
          entry = await findKimiSessionIndexEntry(sessionId);
          if (!entry) await new Promise((resolve) => setTimeout(resolve, 1000));
          if (finalized) return;
        }
        if (!entry?.sessionDir || kimiSpawnWatcher || finalized) return;
        kimiSpawnWatcher = watchKimiSubagentSpawns({
          sessionDir: entry.sessionDir,
          baselineExisting,
          onSpawn: (spawn) => {
            subagentTracker.start(
              {
                id: spawn.agentId,
                title: 'Kimi subagent',
                kind: 'kimi agent',
              },
              {
                resolveFile: async () => (existsSync(spawn.wirePath) ? spawn.wirePath : null),
                handleLine: handleKimiSubagentLine,
              }
            );
          },
        });
      };
      // provisional cursor agentId -> { realAgentId } (see the completed event)
      const cursorSubagentFileRefs = new Map();
      const ensureCodexSpawnWatcher = (parentThreadId) => {
        if (codexSpawnWatcher || model.providerId !== 'codex' || !parentThreadId) return;
        codexSpawnWatcher = watchCodexSubagentSpawns({
          parentThreadId,
          // A codex subagent can spawn its own subagents; those name the
          // subagent, not the run's thread, as their spawn parent.
          isTrackedThread: (threadId) => subagentTracker.has(threadId),
          onSpawn: (spawn) => {
            const metadata = pendingCodexSubagentMetadata.get(spawn.threadId) ?? {};
            subagentTracker.start(
              {
                id: spawn.threadId,
                title: codexSubagentTitle(spawn),
                kind: spawn.role || 'codex agent',
                ...metadata,
                // Nest under the spawning subagent rather than flattening every
                // descendant onto the run's thread.
                ...(spawn.parentThreadId !== parentThreadId
                  ? { parentSubagentId: spawn.parentThreadId }
                  : {}),
              },
              {
                resolveFile: async () => spawn.filePath,
                handleLine: handleCodexRolloutLine,
              }
            );
            pendingCodexSubagentMetadata.delete(spawn.threadId);
          },
        });
      };
      // Resumed codex runs emit no thread.started — the resumed session id IS
      // the parent thread id.
      if (model.providerId === 'codex' && resumeSessionId && !forkRequested && !input.aside) ensureCodexSpawnWatcher(resumeSessionId);

      const inspectForSubagents = (parsed) => {
        if (model.providerId === 'codex') {
          if (parsed?.type === 'thread.started' && typeof parsed.thread_id === 'string') {
            ensureCodexSpawnWatcher(parsed.thread_id);
          }
          return;
        }
        if (model.providerId !== 'cursor' || parsed?.type !== 'tool_call') return;
        const task = parsed.tool_call?.taskToolCall;
        if (!task) return;
        const args = task.args ?? {};
        const agentId = typeof args.agentId === 'string' ? args.agentId : null;
        if (!agentId) return;
        if (parsed.subtype === 'started') {
          const subagentType =
            args.subagentType && typeof args.subagentType === 'object'
              ? Object.keys(args.subagentType).find((key) => key !== 'unspecified')
              : undefined;
          // The started event's agentId is provisional — the transcript on disk
          // is keyed by the REAL agent id, which only arrives on the completed
          // event (result.success.agentId). Try both.
          const fileRef = { realAgentId: null };
          cursorSubagentFileRefs.set(agentId, fileRef);
          subagentTracker.start(
            {
              id: agentId,
              title: typeof args.description === 'string' && args.description ? args.description : 'Subagent',
              kind: subagentType,
              model: typeof args.model === 'string' ? args.model : undefined,
              prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
            },
            {
              resolveFile: async () =>
                (fileRef.realAgentId
                  ? await cursorAgentTranscriptFile(input.projectPath, fileRef.realAgentId)
                  : null) ?? (await cursorAgentTranscriptFile(input.projectPath, agentId)),
              handleLine: handleCursorSubagentLine,
            }
          );
        } else if (parsed.subtype === 'completed') {
          const result = task.result ?? {};
          const realAgentId = result.success?.agentId;
          const fileRef = cursorSubagentFileRefs.get(agentId);
          if (fileRef && typeof realAgentId === 'string' && realAgentId) {
            fileRef.realAgentId = realAgentId;
          }
          subagentTracker.finish(agentId, { status: result.success ? 'done' : 'error' });
        }
      };
      const seenActivityKeys = new Set();
      const recordedSkillActivityKeys = new Set();
      const activitySkillsThisTurn = new Set();
      const promptSkillRecorded = new Set();

      // Detect explicit `/<skill>` prompts for Antigravity without slowing
      // turn startup (Claude records skill invocations via its `Skill` tool call).
      if (model.providerId === 'antigravity') {
        const slashPromptMatch =
          typeof input.prompt === 'string' ? input.prompt.trim().match(/^\/([a-zA-Z0-9_-]+)(?:\s|$)/) : null;
        const candidateSlashName = slashPromptMatch ? normalizeSkillUsageKey(slashPromptMatch[1]) : '';
        if (candidateSlashName && !BUILTIN_SLASH_COMMAND_NAMES.has(candidateSlashName)) {
          void (async () => {
            const discovered = await discoverAntigravitySkills({ cwd: input.projectPath }).catch(() => []);
            const matched = discovered.find(
              (entry) => normalizeSkillUsageKey(entry?.name) === candidateSlashName
            );
            if (!matched || activitySkillsThisTurn.has(candidateSlashName)) return;
            promptSkillRecorded.add(candidateSlashName);
            recordSkillUsage(matched.name, model.providerId);
          })().catch(() => {});
        }
      }
      let sessionIdReported = false;
      let reportedSessionId = null;
      let antigravityAsideSessionId = null;
      // Codex reports its final model only for completed turns without pending
      // questions. This also covers a model switch applied mid-turn.
      let suggestionModelId = useCodexAppServer ? null : model.id;
      const publishSuggestion = (suggestion) => {
        if (!suggestionModelId || !suggestion || event.sender.isDestroyed() || isAppShutdownRequested()) return;
        emitAgentEvent(event.sender, {
          runId, threadId: input.threadId, type: 'prompt-suggestion', suggestionModelId, suggestion: redactSecrets(suggestion),
        });
      };
      const emitText = (chunk) => emitAgentEvent(event.sender, {
        runId, threadId: input.threadId, type: 'chunk', chunk,
      });
      // A resumed model can repeat the previous turn's metadata after the
      // setting changes. Strip it without offering a stale suggestion.
      const suggestionStream = suggestionMode === 'inline' || (resumeSessionId && model.providerId !== 'claude')
        ? createPromptSuggestionStream(emitText)
        : null;
      const onText = (text) => {
        reasoningStream.finishStep();
        stdoutSeen = true;
        if (suggestionStream) suggestionStream.push(text);
        else emitText(text);
      };

      let finalized = false;
      let exitFallbackTimer = null;
      let terminalEventTimer = null;
      let runStats = null;
      let codexCheckpoint;
      let antigravitySessionBroken = false;
      // Set once the stream signals a completed turn — a nonzero exit after
      // that (e.g. from the SIGTERM that reaps a lingering agent process) must
      // not trigger the resume-failed retry.
      let turnCompleted = false;
      activeAgentRuns.set(runId, { child, threadId: input.threadId });

      const clearFinalizeTimers = () => {
        if (exitFallbackTimer) {
          clearTimeout(exitFallbackTimer);
          exitFallbackTimer = null;
        }
        if (terminalEventTimer) {
          clearTimeout(terminalEventTimer);
          terminalEventTimer = null;
        }
      };

      const finalizeRun = async (exitCode, options = {}) => {
        if (finalized) return;
        finalized = true;
        void browserHost?.close();
        // The run is about to be forgotten while its terminal event still
        // awaits git summarization — advertise the gap so a racing steer can
        // wait for the real outcome (agent:isRunFinalizing).
        finalizingAgentRuns.add(runId);
        try {
          await finalizeRunInner(exitCode, options);
        } finally {
          finalizingAgentRuns.delete(runId);
        }
      };

      const finalizeRunInner = async (exitCode, { wasStopped = stoppedAgentRuns.has(runId) } = {}) => {
        // Stopping a goal run is a successful pause, not a provider failure.
        // The renderer normally untracks explicit stops, but normalizing here
        // keeps any other caller from receiving a false error event.
        const finalExitCode = wasStopped && useCodexGoal ? 0 : exitCode;
        clearFinalizeTimers();
        // A Codex recovery may have rolled back the failed user turn while its
        // compaction is still active. Let the driver restore that prompt before
        // closing its app-server transport.
        if (
          (model.providerId === 'antigravity' && !persistentAntigravity) ||
          (model.providerId === 'grok' && !persistentGrok)
        ) {
          await acpDriver?.closeSession?.().catch(() => {});
        }
        const delivery = !wasStopped && !fatalError && finalExitCode !== 0 && acpDriver?.pendingDelivery?.();
        if (delivery) {
          fatalError = await checkDisconnectedCodexTurn(
            codexAppServerManager, codexAppServerLease?.endpoint, delivery, app.getVersion()
          );
        }
        await acpDriver?.dispose?.();
        // Persistent Antigravity and Grok sessions stay warm across clean turns
        // and own their MCP bridge lease; error/stop/broken turns tear the process down.
        let pendingAsideCleanup = null;
        if (persistentAntigravity && antigravityLease) {
          const keepWarm = finalExitCode === 0 && !wasStopped && !antigravitySessionBroken;
          if (keepWarm) orionMcp?.abortTurn?.();
          await antigravityLease.release({ keepAlive: keepWarm });
          antigravityLease = null;
        } else if (persistentGrok && grokLease) {
          const keepWarm = finalExitCode === 0 && !wasStopped;
          if (keepWarm) orionMcp?.abortTurn?.();
          await grokLease.release({ keepAlive: keepWarm });
          grokLease = null;
        } else {
          // The run owns its CLI process; whatever path finalized the run, the
          // process must not outlive it (ACP servers idle forever on their own).
          // No-op when the process already exited.
          const killPromise = killAgentChild(child, input.threadId);
          orionMcp?.release();
          if (
            input.aside && (wasStopped || finalExitCode !== 0) &&
            model.providerId === 'antigravity' &&
            antigravityAsideSessionId &&
            antigravityAsideSessionId !== input.resumeSessionId &&
            antigravityAsideSessionId !== resumeSessionId
          ) {
            const forkedAsideSessionId = antigravityAsideSessionId;
            antigravityAsideSessionId = null;
            pendingAsideCleanup = { forkedAsideSessionId, killPromise };
          }
        }
        try {
          activeAgentRuns.delete(runId);
          stoppedAgentRuns.delete(runId);
          codexGoalRunDrivers.delete(runId);
          codexSteerableRunDrivers.delete(runId);
          fxSteerableRunDrivers.delete(runId);
          antigravityRunDrivers.delete(runId);
          grokRunDrivers.delete(runId);
          codexAppServerLease?.release();
          codexAppServerLease = null;
          codexSpawnWatcher?.stop();
          kimiSpawnWatcher?.stop();
          subagentTracker.dispose(
            wasStopped ? 'stopped' : finalExitCode === 0 ? 'done' : 'error'
          );
          if (jsonMode) {
            const decodedTail = stdoutDecoder.end();
            if (decodedTail) jsonChunks.push(decodedTail);
            const remaining = jsonChunks.length > 0 ? jsonChunks.join('').trim() : '';
            jsonChunks.length = 0;
            if (remaining) {
              try {
                const parsed = JSON.parse(remaining);
                if (acpDriver) acpDriver.handleMessage(parsed);
                else emitParsedJsonEvent(parsed);
              } catch {}
            }
          }
          const suggestion = suggestionStream?.finish();
          finishReasoningActivity();

          if (finalExitCode !== 0 && stderr.trim() && fatalMeta?.code !== 'codex_writer_busy') {
            emitAgentEvent(event.sender, {
              runId,
              threadId: input.threadId,
              type: 'chunk',
              chunk: `${stdoutSeen ? '\n\n' : ''}${stderr.trim()}\n`,
            });
          }

          // A durable side fork belongs only to its exchange. Never send a
          // session event that could rebind the parent after dismissal.
          const asideSessionId = antigravityAsideSessionId ?? reportedSessionId;
          emitAgentEvent(event.sender, {
            runId,
            threadId: input.threadId,
            ...(input.aside && !wasStopped && finalExitCode === 0 && asideSessionId &&
              asideSessionId !== input.resumeSessionId ? { sessionId: asideSessionId } : {}),
            type: finalExitCode === 0 ? 'done' : 'error',
            exitCode: finalExitCode,
            changedFiles: await summarizeChangedFiles(beforeSnapshot),
            ...(runStats ? { stats: runStats } : {}),
            ...(codexCheckpoint && !wasStopped && finalExitCode === 0 ? { codexCheckpoint } : {}),
            ...(finalExitCode === 0
              ? {}
              : {
                  error: fatalError || `${model.label} exited with code ${finalExitCode}.`,
                  // Lets the renderer offer the right provider's Authenticate
                  // button when the failure text reads as a logged-out CLI.
                  providerId: model.providerId,
                  ...(fatalMeta?.retryable ? { retryable: true } : {}),
                  ...(fatalMeta?.resumeWith ? { resumeWith: fatalMeta.resumeWith } : {}),
                  ...(fatalMeta?.code !== undefined && fatalMeta?.code !== null && fatalMeta?.code !== ''
                    ? { errorCode: fatalMeta.code }
                    : {}),
                  ...(fatalMeta?.suggestModelSwitch ? { suggestModelSwitch: true } : {}),
                  ...(typeof fatalMeta?.actionUrl === 'string' && fatalMeta.actionUrl
                    ? { actionUrl: fatalMeta.actionUrl }
                    : {}),
                  ...(typeof fatalMeta?.actionLabel === 'string' && fatalMeta.actionLabel
                    ? { actionLabel: fatalMeta.actionLabel }
                    : {}),
                }),
          });
          if (suggestionMode === 'inline' && !wasStopped && !fatalError && finalExitCode === 0) {
            publishSuggestion(suggestion);
          }
        } finally {
          if (
            pendingAsideCleanup &&
            pendingAsideCleanup.forkedAsideSessionId &&
            pendingAsideCleanup.forkedAsideSessionId !== input.resumeSessionId &&
            pendingAsideCleanup.forkedAsideSessionId !== resumeSessionId
          ) {
            const { forkedAsideSessionId, killPromise } = pendingAsideCleanup;
            const cleanupPromise = Promise.resolve(killPromise)
              .catch(() => {})
              .then(() =>
                removeAntigravitySessionFiles({
                  sessionId: forkedAsideSessionId,
                  cwd: input.projectPath,
                }).catch(() => {})
              );
            trackAgentShutdown(cleanupPromise);
          }
        }
      };

      const maybeEmitSessionId = (parsed) => {
        if (sessionIdReported) return;
        const sessionId = extractSessionIdFromJsonEvent(model.providerId, parsed);
        if (!sessionId) return;
        if (input.aside && sessionId === input.resumeSessionId) return;
        sessionIdReported = true;
        reportedSessionId = sessionId;
        if (input.aside) return;
        emitAgentEvent(event.sender, {
          runId,
          threadId: input.threadId,
          type: 'session',
          providerId: model.providerId,
          sessionId,
        });
      };

      const reasoningStream = createReasoningStream({
        runId,
        intervalMs: REASONING_EMIT_INTERVAL_MS,
        emit: (activity) => {
          emitAgentEvent(event.sender, {
            runId,
            threadId: input.threadId,
            type: 'activity',
            activity,
          });
        },
      });
      const finishReasoningActivity = () => reasoningStream.finishStep();

      const boundMcpAppHandles = new Map(); // `${key}:${serverName}:${resourceUri}` -> handle
      const emitActivity = (rawActivity) => {
        let activity = rawActivity;
        if (activity?.mcpApp && !activity.mcpApp.resourceHandle) {
          const safeMcpApp = redactSecrets(activity.mcpApp);
          const cacheKey = activity.key
            ? `${activity.key}:${safeMcpApp.serverName}:${safeMcpApp.resourceUri}`
            : null;
          let handle = cacheKey ? boundMcpAppHandles.get(cacheKey) : null;
          if (!handle) {
            const inBridge = Boolean(orionMcp?.hasOnDemandServer?.(safeMcpApp.serverName));
            const bridgeMeta = inBridge ? orionMcp?.getOnDemandServerMeta?.(safeMcpApp.serverName) : null;
            handle = issueMcpAppResourceHandle(
              {
                runId,
                threadId: input.threadId,
                providerId: model.providerId,
                serverKind: inBridge ? 'bridge' : safeMcpApp.serverId ? 'orion' : null,
                serverName: safeMcpApp.serverName,
                serverId: bridgeMeta?.id ?? safeMcpApp.serverId,
                serverFingerprint: bridgeMeta?.fingerprint ?? null,
                resourceUri: safeMcpApp.resourceUri,
                projectPath: input.projectPath,
                bridgeToken: inBridge ? orionMcp.token : null,
                accessMode: input.accessMode ?? null,
                attachedServerIds: input.mcpServerIds,
                inlineHtml: safeMcpApp.inlineHtml ?? null,
                inlineCsp: safeMcpApp.csp ?? null,
                inlineMimeType: safeMcpApp.mimeType ?? null,
              },
              { redact: redactSecrets }
            );
            if (handle && cacheKey) boundMcpAppHandles.set(cacheKey, handle);
          }
          if (handle) {
            activity = { ...activity, mcpApp: { ...safeMcpApp, resourceHandle: handle } };
          } else {
            activity = { ...activity, mcpApp: safeMcpApp };
          }
        }
        const isNewStep =
          activity.type !== 'thought' &&
          activity.type !== 'plan' &&
          (!activity.key || !seenActivityKeys.has(activity.key));
        const shouldCheckSkillUsage =
          activity.type !== 'thought' &&
          activity.type !== 'plan' &&
          activity.type !== 'result' &&
          (activity.key ? !recordedSkillActivityKeys.has(activity.key) : isNewStep);
        if (shouldCheckSkillUsage) {
          const skillName = extractSkillNameFromActivity(rawActivity);
          if (skillName) {
            if (activity.key) recordedSkillActivityKeys.add(activity.key);
            activitySkillsThisTurn.add(skillName);
            if (!promptSkillRecorded.delete(skillName)) {
              recordSkillUsage(skillName, model.providerId);
            }
          }
        }
        if (activity.key) seenActivityKeys.add(activity.key);
        if (isNewStep) reasoningStream.finishStep();
        emitAgentEvent(event.sender, {
          runId,
          threadId: input.threadId,
          type: 'activity',
          activity,
        });
      };

      const emitParsedJsonEvent = (parsed) => {
        maybeEmitSessionId(parsed);
        inspectForSubagents(parsed);

        const reasoningDelta = adapter.reasoning(parsed, streamContext);
        if (reasoningDelta) reasoningStream.push(reasoningDelta);

        for (const { updateForKey, ...activity } of adapter.activities(parsed)) {
          if (updateForKey) {
            // A tool result: flip the original step to done/error in place
            // instead of appending a detached "Tool result" row. What the tool
            // returned only appears here, so fold it onto that row — the
            // expanded step shows the call and its output together.
            const known = knownToolActivities.get(updateForKey);
            if (known) {
              if (activity.output) known.output = activity.output;
              emitActivity({
                ...known,
                key: updateForKey,
                status: activity.status === 'error' || activity.type === 'error' ? 'error' : 'done',
              });
              continue;
            }
          }
          if (activity.key) {
            const { key, status, ...rest } = activity;
            knownToolActivities.set(key, rest);
          }
          emitActivity(activity);
        }

        const text = adapter.text(parsed, streamContext);
        if (text) {
          streamContext.textSeen = true;
          onText(text);
        }

        if (!terminalEventTimer && !finalized && isTerminalJsonEvent(model.providerId, parsed)) {
          // Give the process a moment to exit on its own; if it (or something
          // holding its pipes) lingers, complete the run from the stream event.
          turnCompleted = true;
          terminalEventTimer = setTimeout(() => {
            terminalEventTimer = null;
            killAgentChild(child);
            finalizeRun(0);
          }, 2000);
        }
      };

      // ACP and app-server runs bypass the pure-function adapters: the driver
      // owns the JSON-RPC dialog (it must answer requests over stdin) and feeds
      // the same emit helpers the adapter path uses.
      const sharedDriverCallbacks = {
        onSessionId: (sessionId) => {
          if (input.aside && model.providerId === 'codex') {
            reportedSessionId = sessionId;
            return;
          }
          if (persistentCodexAppServer) codexAppServerLease?.rememberSession(sessionId);
          acceptedCodexSessionId = sessionId;
          ensureCodexSpawnWatcher(sessionId);
          if (input.aside && model.providerId === 'antigravity') {
            if (
              typeof sessionId === 'string' &&
              sessionId &&
              sessionId !== input.resumeSessionId &&
              sessionId !== resumeSessionId
            ) {
              antigravityAsideSessionId = sessionId;
            }
            return;
          }
          if (reportedSessionId === sessionId) return;
          reportedSessionId = sessionId;
          sessionIdReported = true;
          emitAgentEvent(event.sender, {
            runId,
            threadId: input.threadId,
            type: 'session',
            providerId: model.providerId,
            sessionId,
          });
        },
        onReasoning: (delta) => reasoningStream.push(delta),
        onText,
        // A steer supersedes the preceding reply, even if no more text arrives.
        onResponseBoundary: () => { suggestionStream?.finish(); },
        onNotice: (notice) => {
          if (finalized) return;
          suggestionStream?.finish();
          emitText(notice);
        },
        onActivity: emitActivity,
        onActionAccepted: () => {
          codexActionAccepted = true;
        },
        onResumeFallback: () => {
          emitAgentEvent(event.sender, {
            runId,
            threadId: input.threadId,
            type: 'chunk',
            chunk: '_Could not resume the previous session; starting a fresh one._\n\n',
          });
        },
        onFatal: (message, meta) => {
          if (finalized) return;
          const text =
            typeof message === 'string'
              ? message.trim()
              : typeof message?.message === 'string'
                ? message.message.trim()
                : '';
          fatalError = text || null;
          fatalMeta = meta && typeof meta === 'object' ? meta : null;
          if (
            model.providerId === 'antigravity' &&
            fatalMeta?.recycleProcess === true &&
            antigravityProcessRetries < MAX_ANTIGRAVITY_PROCESS_RETRIES &&
            !stoppedAgentRuns.has(runId)
          ) {
            // Upstream Antigravity model-catalog blips poison a worker's in-memory
            // catalog (`Unknown model ID` during setup or `unknown model key` mid-turn).
            // Tear down the poisoned worker, spawn a fresh one so it reloads its
            // model catalog, and seamlessly retry this turn.
            finalized = true;
            clearFinalizeTimers();
            antigravityProcessRetries += 1;
            const retryAttempt = antigravityProcessRetries;
            const retryKey = `antigravity-catalog-retry-${retryAttempt}`;
            const promptSent = fatalMeta.promptSent === true;
            const shouldContinue = promptSent && (fatalMeta.resumeWith === 'continue' || stdoutSeen);
            const activeSession =
              (input.aside ? antigravityAsideSessionId : reportedSessionId) ?? reportedSessionId ?? null;
            const cleanupEmptySessionId =
              !shouldContinue && !resumeSessionId && activeSession
                ? activeSession
                : input.aside &&
                    !shouldContinue &&
                    antigravityAsideSessionId &&
                    antigravityAsideSessionId !== input.resumeSessionId &&
                    antigravityAsideSessionId !== resumeSessionId
                  ? antigravityAsideSessionId
                  : null;
            const nextResumeId = shouldContinue
              ? (activeSession || resumeSessionId || null)
              : resumeSessionId || null;
            const nextAttemptOptions = shouldContinue
              ? {
                  promptOverride: 'Continue.',
                  attachmentsOverride: [],
                  forkOverride: false,
                  suppressSystemPromptAppend: true,
                }
              : {};
            antigravityRunDrivers.delete(runId);
            subagentTracker.dispose('error');
            emitActivity({
              key: retryKey,
              type: 'result',
              status: 'running',
              title: shouldContinue
                ? 'Antigravity model catalog dropped — continuing on a fresh worker…'
                : 'Antigravity model catalog incomplete — retrying on a fresh worker…',
              detail: text || undefined,
            });
            void (async () => {
              try {
                if (persistentAntigravity && antigravityLease) {
                  const staleLease = antigravityLease;
                  antigravityLease = null;
                  await acpDriver?.dispose?.();
                  await staleLease.release({ keepAlive: false });
                } else {
                  await acpDriver?.closeSession?.().catch(() => {});
                  await acpDriver?.dispose?.();
                  await killAgentChild(child, input.threadId);
                }
                if (cleanupEmptySessionId) {
                  await removeAntigravitySessionFiles({
                    sessionId: cleanupEmptySessionId,
                    cwd: input.projectPath,
                  }).catch(() => {});
                }
                await new Promise((resolve) => {
                  const timer = setTimeout(resolve, promptSent ? 500 : 300);
                  timer.unref?.();
                });
                if (stoppedAgentRuns.has(runId)) {
                  activeAgentRuns.delete(runId);
                  stoppedAgentRuns.delete(runId);
                  if (!usePersistentAntigravity) orionMcp?.release();
                  emitAgentEvent(event.sender, {
                    runId,
                    threadId: input.threadId,
                    type: 'error',
                    exitCode: 1,
                    changedFiles: await summarizeChangedFiles(beforeSnapshot),
                    error: text || 'Stopped.',
                    providerId: model.providerId,
                  });
                  return;
                }
                if (usePersistentAntigravity) {
                  antigravityLease = await acquireAntigravityLease({
                    resumeSessionIdOverride: nextResumeId,
                  });
                  orionMcp = antigravityLease.orionMcp;
                  if (stoppedAgentRuns.has(runId)) {
                    const lease = antigravityLease;
                    antigravityLease = null;
                    await lease.release({ keepAlive: false });
                    activeAgentRuns.delete(runId);
                    stoppedAgentRuns.delete(runId);
                    emitAgentEvent(event.sender, {
                      runId,
                      threadId: input.threadId,
                      type: 'error',
                      exitCode: 1,
                      changedFiles: await summarizeChangedFiles(beforeSnapshot),
                      error: text || 'Stopped.',
                      providerId: model.providerId,
                    });
                    return;
                  }
                }
                emitActivity({
                  key: retryKey,
                  type: 'result',
                  status: 'done',
                  title: shouldContinue
                    ? 'Recycled Antigravity worker (continued turn)'
                    : 'Recycled Antigravity worker',
                  detail: text || undefined,
                });
                startAttempt(nextResumeId, false, nextAttemptOptions);
              } catch (retryError) {
                activeAgentRuns.delete(runId);
                stoppedAgentRuns.delete(runId);
                if (antigravityLease) {
                  const lease = antigravityLease;
                  antigravityLease = null;
                  await lease.release({ keepAlive: false }).catch(() => {});
                } else {
                  orionMcp?.release();
                }
                emitAgentEvent(event.sender, {
                  runId,
                  threadId: input.threadId,
                  type: 'error',
                  exitCode: 1,
                  changedFiles: await summarizeChangedFiles(beforeSnapshot),
                  error: retryError?.message || text || `${model.label} failed to restart.`,
                  providerId: model.providerId,
                  retryable: true,
                });
              }
            })();
            return;
          }
          if (model.providerId === 'codex' && isCodexModelCatalogError(text)) {
            // One rejected slug does not invalidate every other model on the account.
            invalidateAgentModelsCache();
            void getAgentModels({ fresh: true }).catch(() => {});
          }
          // Non-persistent Antigravity and Grok runs send bounded `session/close`
          // inside finalizeRun before killing the child so ACP workers exit cleanly.
          if (!persistentAntigravity && !persistentGrok && model.providerId !== 'antigravity' && model.providerId !== 'grok') killAgentChild(child);
          finalizeRun(1);
        },
      };
      // The driver's completion signal: its per-run protocol connection idles
      // once the work resolves, so close it shortly after and finalize as done.
      // Persistent Antigravity and Grok runs keep their warm process alive via
      // their lease released inside `finalizeRun` rather than killing the child here.
      const finishDriverRun = () => {
        turnCompleted = true;
        if (!terminalEventTimer && !finalized) {
          terminalEventTimer = setTimeout(async () => {
            terminalEventTimer = null;
            if (
              (model.providerId === 'antigravity' && !persistentAntigravity) ||
              (model.providerId === 'grok' && !persistentGrok)
            ) {
              await acpDriver?.closeSession?.().catch(() => {});
            }
            if (!persistentAntigravity && !persistentGrok) killAgentChild(child);
            finalizeRun(0);
          }, 400);
        }
      };

      const finishDriverWithStats = (extractStats) => (result) => {
        const stats = extractStats(result);
        if (stats) runStats = stats;
        finishDriverRun();
      };
      const emitDriverUserInput = () => {
        emitAgentEvent(event.sender, { runId, threadId: input.threadId, type: 'user-input' });
      };

      const acpDriver =
        model.providerId === 'fx'
          ? createFxAcpDriver({
              child,
              cwd: input.projectPath,
              promptText: prompt,
              attachments: input.attachments,
              validatedImages,
              beforePrompt: () => beforeSnapshot,
              resumeSessionId,
              accessMode: input.accessMode || 'full-access',
              routes: fxLaunch?.routes ?? [],
              budget: fxLaunch?.budget,
              mcpServers: orionAcpMcpServers(orionMcp),
              callbacks: {
                ...sharedDriverCallbacks,
                onTurnEnd: finishDriverWithStats(fxStatsFromPromptResult),
              },
            })
          : model.providerId === 'antigravity'
          ? createAntigravityAcpDriver({
              child,
              cwd: input.projectPath,
              model,
              reasoningEffort: input.antigravityReasoningEffort ?? legacyAntigravity?.effort,
              promptText:
                attemptOptions.promptOverride !== undefined ? attemptOptions.promptOverride : prompt,
              systemPromptAppend: attemptOptions.suppressSystemPromptAppend
                ? undefined
                : buildAntigravitySystemPromptAppend({
                    baseSystemPromptAppend: input.systemPromptAppend,
                    onDemandAppNames: orionMcp?.onDemandAppNames,
                    accessMode: input.accessMode || 'full-access',
                    browserTips: (() => {
                      if (!orionMcp) return '';
                      const browserMode = browserModeFor(
                        model.providerId,
                        runtimeInput.providerOptions,
                        input.accessMode || 'full-access',
                        { chromeConnected: isChromeBridgeConnected() }
                      );
                      return hasBuiltinBrowser(browserMode)
                        ? builtinBrowserTips(signedInBrowserFor(browserMode))
                        : '';
                    })(),
                    computerTips:
                      orionMcp && computerSettingsForRuntime().enabled
                        ? computerToolTips(computerSettingsForRuntime())
                        : '',
                  }),
              attachments:
                attemptOptions.attachmentsOverride !== undefined
                  ? attemptOptions.attachmentsOverride
                  : input.attachments,
              validatedImages: attemptOptions.attachmentsOverride !== undefined ? null : validatedImages,
              beforePrompt: () => beforeSnapshot,
              resumeSessionId,
              forkSession:
                attemptOptions.forkOverride === false
                  ? false
                  : forkWithNativeFlag && Boolean(resumeSessionId),
              requireFork: Boolean(input.aside && forkWithNativeFlag) && attemptOptions.forkOverride !== false,
              accessMode: input.accessMode || 'full-access',
              extraWorkspaceDirs: antigravityExtraDirsFromArgs(args),
              additionalDirectories: runtimeInput.providerOptions?.antigravityAdditionalDirectories ?? [],
              mcpServers: orionAcpMcpServers(orionMcp),
              httpMcpServers: orionAcpHttpMcpServers(orionMcp),
              threadId: input.threadId,
              sessionState: persistentAntigravity ? antigravityLease.entry : null,
              nextRequestId: persistentAntigravity ? antigravityLease.nextRequestId : null,
              callbacks: {
                ...sharedDriverCallbacks,
                // Each invoke_subagent child shows as a live subagent thread
                // fed by its own transcript (antigravity-child-work.js).
                onSubagentSpawn: ({ id, role, prompt, parentSessionId, isWorkflow }) => {
                  if (input.aside) return;
                  let childId = null;
                  subagentTracker.start(
                    {
                      id,
                      title: role,
                      kind: isWorkflow ? 'antigravity workflow' : 'antigravity agent',
                      ...(prompt ? { prompt } : {}),
                    },
                    {
                      resolveFile: async () => {
                        childId ??= await resolveAntigravityChild(parentSessionId, id);
                        const file = childId ? antigravityChildTranscriptPath(childId) : null;
                        return file && existsSync(file) ? file : null;
                      },
                      handleLine: handleAntigravitySubagentLine,
                    }
                  );
                },
                onSubagentDone: (id, info) => {
                  if (input.aside) return;
                  subagentTracker.finish(id, info);
                },
                onSessionBroken: () => {
                  if (input.aside) return;
                  antigravitySessionBroken = true;
                  emitAgentEvent(event.sender, {
                    runId,
                    threadId: input.threadId,
                    type: 'session-broken',
                    providerId: 'antigravity',
                  });
                },
                onSessionTitle: (title) => {
                  if (input.aside) return;
                  const cleaned = titleFromResponseText(title);
                  if (!cleaned) return;
                  // Cancel any redundant title-generation subprocess for this thread.
                  for (const generation of titleGenerationsByThread.get(input.threadId) ?? []) {
                    if (generation.kind === 'title') generation.controller.abort();
                  }
                  emitAgentEvent(event.sender, {
                    runId,
                    threadId: input.threadId,
                    type: 'session-title',
                    providerId: 'antigravity',
                    title: cleaned,
                  });
                },
                onSlashCommands: (commands) => {
                  if (typeof input.projectPath !== 'string' || !input.projectPath) return;
                  const sessionGeneration = persistentAntigravity
                    ? antigravityLease.entry.skillsGeneration
                    : turnSkillsGeneration;
                  if (sessionGeneration !== antigravitySkillsGeneration) return;
                  antigravityKnownSlashCommandProjects.add(input.projectPath);
                  antigravityLiveSlashCommandsByProject.set(input.projectPath, commands);
                  void discoverAntigravitySkills({ cwd: input.projectPath })
                    .catch(() => [])
                    .then((skills) => {
                      if (sessionGeneration !== antigravitySkillsGeneration) return;
                      if (event.sender.isDestroyed()) return;
                      event.sender.send('agent:slashCommands', {
                        projectPath: input.projectPath,
                        providerId: 'antigravity',
                        commands: mergeAntigravitySlashCommands(commands, skills),
                      });
                    });
                },
                // A spawn_subagent child asks whoever spawned it, and a `/btw`
                // aside runs detached from the main thread's prompt cards: omit
                // `onUserInput` so `initialize` never advertises `elicitation`
                // and `interaction_*` questions auto-cancel instead of deadlocking.
                ...(input.spawnedSubagent || input.aside
                  ? {}
                  : { onUserInput: emitDriverUserInput }),
                onStats: (stats) => {
                  if (!stats || finalized) return;
                  runStats = stats;
                  if (!input.aside) {
                    emitAgentEvent(event.sender, {
                      runId,
                      threadId: input.threadId,
                      type: 'turn-stats',
                      stats,
                    });
                  }
                },
                onPlanTier: (_tier, meta) => {
                  if (meta?.changed) {
                    invalidateAgentModelsCache();
                    void getAgentModels({ fresh: true }).catch(() => {});
                  }
                },
                onTurnEnd: finishDriverWithStats(antigravityStatsFromPromptResult),
              },
            })
          : model.providerId === 'kimi'
          ? createKimiAcpDriver({
              child,
              cwd: input.projectPath,
              model,
              promptText: prompt,
              attachments: input.attachments,
              validatedImages,
              beforePrompt: () => beforeSnapshot,
              resumeSessionId,
              accessMode: input.accessMode || 'full-access',
              mcpServers: orionAcpMcpServers(orionMcp),
              callbacks: {
                ...sharedDriverCallbacks,
                onSessionId: (sessionId, sessionMeta) => {
                  sharedDriverCallbacks.onSessionId(sessionId);
                  void ensureKimiSpawnWatcher(sessionId, sessionMeta?.resumed === true);
                },
                onTurnEnd: (_result, sessionId) => {
                  // The ACP prompt response carries no usage metadata — pull
                  // cumulative session totals from the on-disk wire log before
                  // the run finalizes. kimi flushes the turn's final
                  // usage.record right around the prompt response, so give the
                  // write a moment to land before reading.
                  void (async () => {
                    await new Promise((resolve) => setTimeout(resolve, 350));
                    const stats = await kimiStatsFromSessionDisk(sessionId);
                    if (stats) runStats = stats;
                    finishDriverRun();
                  })();
                },
              },
            })
          : useAcp
        ? createGrokAcpDriver({
            child,
            cwd: input.projectPath,
            model,
            reasoningEffort: runtimeInput.grokReasoningEffort ?? null,
            fast:
              runtimeInput.grokServiceTier === 'fast'
                ? true
                : runtimeInput.grokServiceTier === 'default'
                  ? false
                  : null,
            promptText: prompt,
            attachments: input.attachments,
            validatedImages,
            beforePrompt: () => beforeSnapshot,
            resumeSessionId,
            accessMode: input.accessMode || 'full-access',
            mcpServers: orionAcpMcpServers(orionMcp),
            httpMcpServers: orionAcpHttpMcpServers(orionMcp),
            sessionState: persistentGrok ? grokLease.entry : null,
            nextRequestId: persistentGrok ? grokLease.nextRequestId : null,
            callbacks: {
              ...sharedDriverCallbacks,
              onSlashCommands: (commands) => {
                if (typeof input.projectPath !== 'string' || !input.projectPath) return;
                grokLiveSlashCommandsByProject.set(input.projectPath, commands);
                if (event.sender.isDestroyed()) return;
                event.sender.send('agent:slashCommands', {
                  projectPath: input.projectPath,
                  providerId: 'grok',
                  commands,
                });
              },
              onStats: (stats) => {
                if (!stats || finalized) return;
                runStats = { ...(runStats ?? {}), ...stats };
                if (!input.aside) {
                  emitAgentEvent(event.sender, {
                    runId,
                    threadId: input.threadId,
                    type: 'turn-stats',
                    stats: runStats,
                  });
                }
              },
              onTurnEnd: finishDriverWithStats((result) => {
                const stats = grokStatsFromPromptResult(result);
                if (!stats) return runStats;
                return runStats ? { ...runStats, ...stats } : stats;
              }),
              onSubagent: (update) => {
                const childId =
                  (typeof update.child_session_id === 'string' && update.child_session_id) ||
                  (typeof update.subagent_id === 'string' && update.subagent_id) ||
                  null;
                if (!childId) return;
                if (update.sessionUpdate === 'subagent_spawned') {
                  subagentTracker.start(
                    {
                      id: childId,
                      title:
                        typeof update.description === 'string' && update.description
                          ? update.description
                          : 'Subagent',
                      kind:
                        typeof update.subagent_type === 'string' ? update.subagent_type : undefined,
                      model: typeof update.model === 'string' ? update.model : undefined,
                    },
                    {
                      resolveFile: async () =>
                        grokSubagentUpdatesCandidates(input.projectPath, childId).find((file) =>
                          existsSync(file)
                        ) ?? null,
                      handleLine: handleGrokSubagentLine,
                    }
                  );
                } else if (update.sessionUpdate === 'subagent_finished') {
                  subagentTracker.finish(childId, {
                    status: update.status === 'completed' ? 'done' : 'error',
                    stats:
                      typeof update.tokens_used === 'number'
                        ? { totalTokens: update.tokens_used }
                        : undefined,
                    summary:
                      typeof update.output === 'string' ? update.output.slice(0, 4000) : undefined,
                  });
                }
              },
            },
          })
        : useCodexAppServer
          ? createCodexAppServerDriver({
              child,
              suggestionInstruction: suggestionMode === 'inline' ? promptSuggestionInstruction : '',
              queueContexts: persistentCodexAppServer ? codexAppServerLease?.codexQueueContexts : undefined,
              cwd: input.projectPath,
              model,
              input: { ...runtimeInput, orionMcp, forkSession: forkRequested && resumeSessionId === initialResumeId },
              goal: input.codexGoal,
              review: input.codexReview,
              resumeSessionId,
              accessMode: input.accessMode || 'full-access',
              beforePrompt: () => beforeSnapshot,
              preValidatedImages: true,
              callbacks: {
                ...sharedDriverCallbacks,
                onWriterConflict: (sessionId) => {
                  if (!persistentCodexAppServer) codexAppServerManager.releaseWriterWhenIdle(sessionId);
                },
                onStats: (stats) => {
                  runStats = stats;
                  if (!input.aside && !finalized) emitAgentEvent(event.sender, {
                    runId, threadId: input.threadId, type: 'codexStats', stats,
                  });
                },
                onCheckpoint: checkpoint => { codexCheckpoint = checkpoint; },
                onRateLimits: recordCodexLimitUpdate,
                onPlan: (text, streamed) => emitAgentEvent(event.sender, {
                  runId, threadId: input.threadId, type: 'codexPlan', planMarkdown: text,
                  ...(streamed && text ? { planRevision: { streamed, text } } : {}),
                }),
                onSubagent: receiveCodexSubagentMetadata,
                onGoal: (goal) => {
                  emitAgentEvent(event.sender, {
                    runId,
                    threadId: input.threadId,
                    type: 'goal',
                    goal,
                  });
                },
                onRunEnd: finishDriverRun,
                // Use the actual resolved inputs so /skill doesn't require a
                // second discovery RPC or record an unrelated fallback path.
                onPromptSkills: (inputs) => {
                  for (const item of inputs) {
                    if (item.type !== 'skill') continue;
                    const key = normalizeSkillUsageKey(item.name);
                    if (!key || activitySkillsThisTurn.has(key) || promptSkillRecorded.has(key)) continue;
                    promptSkillRecorded.add(key);
                    recordSkillUsage(item.name, 'codex');
                  }
                },
                onSuggestionSource: (sessionId, turnId, modelId) => {
                  suggestionModelId = modelId;
                  if (suggestionMode !== 'sample' || stoppedAgentRuns.has(runId) || isAppShutdownRequested()) return;
                  void codexSuggestions.start({
                    threadId: input.threadId, runId, sessionId, turnId, endpoint: codexAppServerLease?.endpoint,
                    publish: publishSuggestion,
                  });
                },
                onRetainUserInputs: (requests) => completedCodexQuestions.retain(runId, requests),
                onUserInput: useCodexReview ? undefined : emitDriverUserInput,
              },
            })
          : null;
      if (browserHost) {
        ownsBrowserTurn = (session, turn) => !finalized &&
          activeAgentRuns.get(runId)?.child === child && acpDriver?.ownsBrowserTurn(session, turn);
      }
      if (useCodexGoal && acpDriver) codexGoalRunDrivers.set(runId, acpDriver);
      if (model.providerId === 'fx' && acpDriver) fxSteerableRunDrivers.set(runId, acpDriver);
      if (model.providerId === 'antigravity' && acpDriver) {
        acpDriver.aside = Boolean(input.aside);
        antigravityRunDrivers.set(runId, acpDriver);
      }
      if (model.providerId === 'grok' && acpDriver) {
        grokRunDrivers.set(runId, acpDriver);
      }
      // Stop needs the live driver even for review and compaction. Closing
      // a shared socket alone leaves those turns running. The driver rejects
      // steering and settings changes for both kinds of turn.
      if (useCodexAppServer && !useCodexGoal && acpDriver) {
        codexSteerableRunDrivers.set(runId, acpDriver);
      }

      emitAgentEvent(event.sender, {
        runId,
        threadId: input.threadId,
        type: 'started',
        // App-server runs have no trailing prompt to strip.
        command: persistentCodexAppServer
          ? `${model.command} app-server (persistent)`
          : persistentAntigravity
          ? `${model.command} acp (persistent)`
          : persistentGrok
          ? `${model.command} agent stdio (persistent)`
          : `${model.command} ${(
              useCodexAppServer ? args.slice(1) : args.slice(1, -1)
            ).join(' ')}`,
      });

      if (persistentAntigravity && antigravityLease) {
        antigravityLease.attachHandlers({
          onMessage: (parsed) => {
            if (finalized) return;
            stdoutSeen = true;
            acpDriver?.handleMessage(parsed);
          },
          onStderr: (chunk) => {
            appendStderr(chunk);
          },
          onClose: (exitCode) => {
            activeAgentRuns.delete(runId);
            const wasStopped = stoppedAgentRuns.delete(runId);
            if (finalized) return;
            void finalizeRun(exitCode ?? 1, { wasStopped });
          },
        });
      } else if (persistentGrok && grokLease) {
        grokLease.attachHandlers({
          onMessage: (parsed) => {
            if (finalized) return;
            stdoutSeen = true;
            acpDriver?.handleMessage(parsed);
          },
          onStderr: (chunk) => {
            appendStderr(chunk);
          },
          onClose: (exitCode) => {
            activeAgentRuns.delete(runId);
            const wasStopped = stoppedAgentRuns.delete(runId);
            if (finalized) return;
            const code = exitCode ?? 1;
            if (!wasStopped && !turnCompleted && code === 0) {
              fatalError = fatalError ?? 'Grok agent exited before finishing the turn.';
              void finalizeRun(1, { wasStopped: false });
              return;
            }
            void finalizeRun(code, { wasStopped });
          },
        });
      } else {
      child.stdout.on('data', (data) => {
        if (finalized) return;
        const raw = typeof data === 'string' ? data : stdoutDecoder.write(data);
        if (!jsonMode) {
          stdoutSeen = stdoutSeen || raw.trim().length > 0;
          emitAgentEvent(event.sender, {
            runId,
            threadId: input.threadId,
            type: 'chunk',
            chunk: raw,
          });
          return;
        }

        let lineStart = 0;
        let newlineIdx = raw.indexOf('\n');
        if (newlineIdx === -1) {
          if (raw) jsonChunks.push(raw);
          return;
        }
        while (newlineIdx !== -1) {
          let line;
          if (jsonChunks.length > 0) {
            jsonChunks.push(raw.slice(lineStart, newlineIdx));
            line = jsonChunks.join('');
            jsonChunks.length = 0;
          } else {
            line = raw.slice(lineStart, newlineIdx);
          }
          lineStart = newlineIdx + 1;
          newlineIdx = raw.indexOf('\n', lineStart);
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (acpDriver) acpDriver.handleMessage(parsed);
            else emitParsedJsonEvent(parsed);
          } catch {
            stdoutSeen = true;
            // Never leak raw agent protocol JSON (e.g. {"type":"thought",...}) into the chat transcript
            const looksLikeProtocol =
              /^\s*[{[]/.test(trimmed) &&
              (/"type"\s*:/i.test(trimmed) ||
                /"data"\s*:/i.test(trimmed) ||
                /"thought"/i.test(trimmed) ||
                /"jsonrpc"/i.test(trimmed));
            if (!looksLikeProtocol) {
              emitAgentEvent(event.sender, {
                runId,
                threadId: input.threadId,
                type: 'chunk',
                chunk: `${trimmed}\n`,
              });
            }
          }
        }
        if (lineStart < raw.length) {
          jsonChunks.push(raw.slice(lineStart));
        }
      });

      child.stderr.on('data', (data) => {
        appendStderr(data.toString());
      });

      child.on('error', (error) => {
        activeAgentRuns.delete(runId);
        const wasStopped = stoppedAgentRuns.delete(runId);
        if (finalized) return;
        fatalError = error?.message || String(error);
        void finalizeRun(1, { wasStopped });
      });

      const finishProcess = (exitCode, wasStopped) => {
        // Both a clean socket close and an exit with inherited pipes can
        // arrive without a terminal turn event.
        const disconnected = useCodexAppServer && !wasStopped && !turnCompleted;
        if (disconnected && !fatalError && !acpDriver?.pendingDelivery?.()) {
          fatalError = 'Codex disconnected before the turn finished. Check the conversation before sending again.';
        }
        return finalizeRun(disconnected ? 1 : exitCode, { wasStopped });
      };

      // 'close' waits for the stdio pipes to drain, not just process exit. An
      // agent-spawned background process (e.g. a dev server left running for
      // the user) inherits those pipes and can hold them open forever, so
      // finalize from 'exit' if 'close' doesn't follow shortly.
      child.on('exit', (exitCode, signal) => {
        if (finalized || exitFallbackTimer) return;
        exitFallbackTimer = setTimeout(() => {
          exitFallbackTimer = null;
          void finishProcess(exitCode ?? (signal ? 1 : 0), stoppedAgentRuns.has(runId));
        }, 2000);
      });

      child.on('close', async (exitCode) => {
        activeAgentRuns.delete(runId);
        const wasStopped = stoppedAgentRuns.delete(runId);
        if (finalized) return;

        // A failed shared-server connection is infrastructure failure, not a
        // missing Codex thread. Preserve the same resume id and retry once
        // against a direct app-server instead of silently throwing the
        // conversation away.
        if (
          exitCode !== 0 &&
          persistentCodexAppServer &&
          !stdoutSeen &&
          !codexActionAccepted &&
          !wasStopped &&
          !turnCompleted
        ) {
          finalized = true;
          clearFinalizeTimers();
          codexSteerableRunDrivers.delete(runId);
          fxSteerableRunDrivers.delete(runId);
          antigravityRunDrivers.delete(runId);
          grokRunDrivers.delete(runId);
          await acpDriver?.dispose?.();
          codexSpawnWatcher?.stop();
          kimiSpawnWatcher?.stop();
          subagentTracker.dispose('error');
          codexAppServerLease?.release();
          codexAppServerLease = null;
          emitAgentEvent(event.sender, {
            runId,
            threadId: input.threadId,
            type: 'chunk',
            chunk: resumeSessionId
              ? '_Codex service connection restarted; resuming the previous session._\n\n'
              : '_Codex service connection restarted; retrying this turn._\n\n',
          });
          // thread/start may have succeeded before the socket failed. Resume
          // the reported thread so retrying cannot fork an unrelated session.
          startAttempt(acceptedCodexSessionId, true);
          return;
        }

        // Legacy providers can retry a missing session fresh. Codex must retain
        // its session id on all failures, including an exit before RPC output.
        if (
          exitCode !== 0 &&
          model.providerId !== 'codex' &&
          !input.aside &&
          resumeSessionId &&
          !stdoutSeen &&
          !codexActionAccepted &&
          !wasStopped &&
          !turnCompleted
        ) {
          finalized = true;
          clearFinalizeTimers();
          codexSteerableRunDrivers.delete(runId);
          fxSteerableRunDrivers.delete(runId);
          antigravityRunDrivers.delete(runId);
          grokRunDrivers.delete(runId);
          await acpDriver?.dispose?.();
          codexSpawnWatcher?.stop();
          kimiSpawnWatcher?.stop();
          subagentTracker.dispose('error');
          emitAgentEvent(event.sender, {
            runId,
            threadId: input.threadId,
            type: 'chunk',
            chunk: '_Could not resume the previous session; starting a fresh one._\n\n',
          });
          startAttempt(null);
          return;
        }

        await finishProcess(exitCode, wasStopped);
      });
      }

      if (acpDriver) {
        const handleAcpStartError = (error) => {
          console.error('acpDriver.start error', error);
          if (!finalized) {
            sharedDriverCallbacks.onFatal(error?.message ?? String(error));
          }
        };
        try {
          Promise.resolve(acpDriver.start()).catch(handleAcpStartError);
        } catch (error) {
          handleAcpStartError(error);
        }
      }
      };

      // One-shot CLIs begin executing immediately on spawn, so finish the
      // baseline snapshot here before spawning (still overlapped with all setup
      // above). Protocol drivers (Codex app-server / ACP) await it right before
      // `turn/start` / `session/prompt`, overlapping handshake too.
      if (!useAcp && !useCodexAppServer) {
        await beforeSnapshot;
      }

      // A stop/steer raced the startup above and aborted the run before any
      // process existed — honor it instead of launching a run the renderer
      // already settled and untracked.
      const abortedStartup = startingAgentRuns.get(runId);
      if (abortedStartup?.aborted) {
        await browserHost?.close();
        codexAppServerLease?.release();
        codexAppServerLease = null;
        if (antigravityLease) {
          await antigravityLease.release({ keepAlive: antigravityLease.reused });
          antigravityLease = null;
        } else if (grokLease) {
          await grokLease.release({ keepAlive: grokLease.reused });
          grokLease = null;
        } else {
          orionMcp?.release();
        }
        // A normal stop is already settled by the renderer and retains the
        // historical successful-startup result. Runtime disposal can also come
        // directly from workspace removal, though, so report that distinct
        // abort as a startup failure and let hidden renderer runs settle even
        // when no terminal event can be emitted.
        if (abortedStartup.abortError) {
          return { ok: false, error: abortedStartup.abortError };
        }
        return { ok: true, runId };
      }

      try {
        startAttempt(initialResumeId);
      } catch (error) {
        await browserHost?.close();
        codexAppServerLease?.release();
        codexAppServerLease = null;
        await releaseRunStartupResources();
        throw error;
      }

      turnStarted = true;
      return {
        ok: true, runId,
        ...(model.providerId === 'codex'
          ? { codexReasoningEffort: codexReasoningEffortForModel(model, input.codexReasoningEffort) }
          : {}),
      };
    } catch (error) {
      console.error('agent:runTurn error', error);
      return { ok: false, error: error?.message ?? String(error) };
    } finally {
      if (!turnStarted) {
        validatedImages?.clear?.();
        forgetAgentRunOutputMessage(runId);
        if (!startupController.signal.aborted && !isAppShutdownRequested()) {
          flushRunInitialActivities(event.sender, runId);
        } else {
          clearRunInitialActivities(runId);
        }
      }
      startingAgentRuns.delete(runId);
    }
  });

  const imageValidationOptionsForProvider = (providerId) => {
    if (providerId === 'claude') {
      return {
        nativeImageMimeTypes: CLAUDE_IMAGE_MIME_TYPES,
        maxBytes: DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES,
        rejectOversize: true,
      };
    }
    if (providerId === 'codex') {
      return {
        nativeImageMimeTypes: CODEX_IMAGE_MIME_TYPES,
        maxBytes: DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES,
        rejectOversize: true,
      };
    }
    if (
      providerId === 'antigravity' ||
      providerId === 'kimi' ||
      providerId === 'grok' ||
      providerId === 'fx'
    ) {
      return {
        nativeImageMimeTypes: NATIVE_IMAGE_MIME_TYPES,
        maxBytes: ACP_MAX_IMAGE_BYTES,
        rejectOversize: false,
      };
    }
    return {
      nativeImageMimeTypes: SUPPORTED_IMAGE_MIME_TYPES,
      maxBytes: DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES,
      rejectOversize: false,
    };
  };

  const steerImageValidationOptionsForRun = (runId) => {
    if (codexSteerableRunDrivers.has(runId) || codexGoalRunDrivers.has(runId)) return imageValidationOptionsForProvider('codex');
    if (fxSteerableRunDrivers.has(runId)) return imageValidationOptionsForProvider('fx');
    if (antigravityRunDrivers.has(runId)) return imageValidationOptionsForProvider('antigravity');
    return imageValidationOptionsForProvider('claude');
  };

  // Deliver a message into the provider's active turn. Codex has a native
  // turn/steer RPC, fx a steering session/prompt; Claude interrupts its
  // blocking SDK loop and immediately continues it. False preserves the message as an ordinary queued follow-up.
  ipcMain.handle('agent:steerTurn', async (_event, runId, text, attachments, options) => {
    if (typeof runId !== 'string' || typeof text !== 'string' || !text) return false;
    const isCodexSteer = codexSteerableRunDrivers.has(runId) || codexGoalRunDrivers.has(runId);
    const isFxSteer = fxSteerableRunDrivers.has(runId);
    const isAntigravitySteer = antigravityRunDrivers.has(runId);
    const isAcpSteer = isFxSteer || isAntigravitySteer;
    const validationOptions = steerImageValidationOptionsForRun(runId);
    let steerValidatedImages = null;
    try {
      if (Array.isArray(attachments) && attachments.length > 0) {
        const validatedResults = await validateAttachmentImages(attachments, {
          ...validationOptions,
          nativeImage,
          retainBuffer: !isCodexSteer,
          ...(isAcpSteer ? { maxRetainTotalBytes: ACP_MAX_TOTAL_BYTES } : {}),
        });
        if (!isCodexSteer && validatedResults.length > 0) {
          steerValidatedImages = buildValidatedImageCache(validatedResults);
        }
      }
      // A steered turn may continue in a new transcript message.
      forgetAgentRunOutputMessage(runId);
      const codexResult = await steerCodexAppServerRun(runId, text, attachments, {
        ...(typeof options?.clientUserMessageId === 'string' && options.clientUserMessageId.length <= 128
          ? { clientUserMessageId: options.clientUserMessageId } : {}),
        ...(typeof options?.rawText === 'string' ? { rawText: options.rawText } : {}),
        preValidatedImages: isCodexSteer,
      });
      if (codexResult) return codexResult;
      if (isCodexSteer || codexSteerableRunDrivers.has(runId) || codexGoalRunDrivers.has(runId)) return false;
      if (isFxSteer || fxSteerableRunDrivers.has(runId)) {
        return Boolean(await steerFxRun(runId, text, attachments, { validatedImages: steerValidatedImages }));
      }
      if (isAntigravitySteer || antigravityRunDrivers.has(runId)) {
        return Boolean(
          await steerAntigravityRun(runId, text, attachments, {
            sameTurnOnly: options?.sameTurnOnly === true,
            validatedImages: steerValidatedImages,
          })
        );
      }
      return await steerClaudeSdkRun(runId, text, attachments, {
        humanOrigin: options?.humanOrigin === true,
        validatedImages: steerValidatedImages,
      });
    } catch (error) {
      if (error instanceof ImageValidationError) {
        return { ok: false, validationError: true, error: error.message };
      }
      throw error;
    } finally {
      steerValidatedImages?.clear?.();
    }
  });

  // A user action answered or seen done (user-actions.js): tell the agent
  // without interrupting it. Codex and fx fold a steer in at their next model
  // boundary; Claude gets it at its next tool call or in a turn of its own.
  // `runId` is the thread's running run, which must own the delivery; with
  // none, only a Claude thread (`providerId`) can be re-invoked from here.
  // `notice` becomes an activity on the run that receives it. False: nothing
  // took it, and the renderer handles the fallback.
  ipcMain.handle('agent:notifyTurn', async (event, { threadId, runId, providerId, text, notice } = {}) => {
    if (typeof threadId !== 'string' || typeof text !== 'string' || !text) return false;
    const activity = {
      key: `user-action-${crypto.randomUUID()}`,
      type: 'result',
      title: typeof notice?.title === 'string' ? notice.title : 'The user answered',
      ...(typeof notice?.detail === 'string' ? { detail: notice.detail } : {}),
      status: 'done',
    };
    const claudeNotice = { text, activity, kind: notice?.kind };
    if (typeof runId === 'string' && runId) {
      const codexResult = await steerCodexAppServerRun(runId, text, []);
      if (codexResult?.deliveryUnconfirmed) {
        // Do not resend an answer that may already have reached Codex.
        emitAgentEvent(event.sender, { runId, threadId, type: 'activity', activity: {
          ...activity, title: 'Codex could not confirm delivery of your answer.',
        } });
        return true;
      }
      if (
        codexResult ||
        (await steerFxRun(runId, text, [])) ||
        (await steerAntigravityRun(runId, text, []))
      ) {
        emitAgentEvent(event.sender, { runId, threadId, type: 'activity', activity });
        return true;
      }
      return notifyClaudeSession(threadId, claudeNotice, { runId });
    }
    return providerId === 'claude' && notifyClaudeSession(threadId, claudeNotice);
  });

  // Watching a user action's `check` (user-actions.js). The renderer decides
  // which actions are watched and re-arms them after a restart.
  ipcMain.handle('agent:watchUserAction', (event, { threadId, id, check, cwd } = {}) =>
    watchUserAction({ threadId, id, check, cwd, getSender: () => event.sender })
  );
  ipcMain.handle('agent:unwatchUserAction', (_event, { threadId, id } = {}) => {
    if (typeof threadId !== 'string' && typeof id !== 'string') return false;
    unwatchUserActions({ threadId, id });
    return true;
  });

  // request_secret (secret-requests.js): the user's answer from the private
  // card. The value goes straight to an owner-only file; only its path reaches
  // the agent.
  ipcMain.handle('agent:answerSecretRequest', (_event, input) => answerSecretRequest(input ?? {}));
  ipcMain.handle('agent:listSecretRequests', () => listPendingSecretRequests());

  const listCodexQuestions = (threadId) => {
    const drivers = new Map([...codexSteerableRunDrivers, ...codexGoalRunDrivers, ...antigravityRunDrivers]);
    return [...completedCodexQuestions.list(threadId), ...[...drivers].flatMap(([runId, driver]) => {
      if (driver?.aside) return [];
      return (driver.getUserInputs?.() ?? [])
        .filter((request) => request.threadId === threadId)
        .map((request) => ({ ...request, runId }));
    })];
  };
  const listClaudeQuestions = (threadId) => claudeSdkSessions.get(threadId)?.userInputs?.list() ?? [];
  // Every question or approval a thread's agent waits on (paired controllers
  // show and answer them too: remote-control.js).
  const listAgentQuestions = (threadId) => [...listCodexQuestions(threadId), ...listClaudeQuestions(threadId)];

  ipcMain.handle('agent:getCodexQuestions', (_event, threadId) => listCodexQuestions(threadId));

  ipcMain.handle('agent:answerCodexQuestions', async (event, runId, requestId, answers, text) => {
    const driver =
      codexSteerableRunDrivers.get(runId) ?? codexGoalRunDrivers.get(runId) ?? antigravityRunDrivers.get(runId);
    if (typeof text === 'string' && text.trim()) {
      const question = driver?.getUserInputs?.().find((entry) => entry.requestId === requestId) ??
        completedCodexQuestions.list().find((entry) => entry.runId === runId && entry.requestId === requestId);
      const result = await completedCodexQuestions.deliver(runId, requestId, answers, text, driver);
      if (result && question) emitAgentEvent(event.sender, { runId, threadId: question.threadId, type: 'user-input' });
      return result;
    }
    const retained = completedCodexQuestions.answer(runId, requestId, answers);
    if (retained) {
      emitAgentEvent(event.sender, { runId, threadId: retained.threadId, type: 'user-input' });
      return true;
    }
    return driver?.answerUserInput?.(requestId, answers) ?? false;
  });

  ipcMain.handle('agent:dismissQuestion', (event, runId, requestId) => {
    const retained = completedCodexQuestions.dismiss(runId, requestId);
    if (retained) {
      emitAgentEvent(event.sender, { runId, threadId: retained.threadId, type: 'user-input' });
      return true;
    }
    const driver =
      codexSteerableRunDrivers.get(runId) ?? codexGoalRunDrivers.get(runId) ?? antigravityRunDrivers.get(runId);
    if (driver) return driver.dismissUserInput?.(requestId) ?? false;
    for (const session of claudeSdkSessions.values()) {
      if (session.userInputs?.dismiss(runId, requestId)) return true;
    }
    return false;
  });

  ipcMain.handle('agent:getClaudeQuestions', (_event, threadId) => listClaudeQuestions(threadId));
  ipcMain.handle('agent:answerClaudeQuestions', (_event, runId, requestId, answers) => {
    for (const session of claudeSdkSessions.values()) {
      if (session.userInputs?.answer(runId, requestId, answers)) return true;
    }
    return false;
  });

  ipcMain.handle('agent:discardClaudeBackgroundShellTasks', (_event, runId) => {
    if (typeof runId !== 'string' || !runId) {
      return { ok: false, error: 'A Claude run id is required.' };
    }
    return discardClaudeBackgroundShellTasks(runId);
  });

  ipcMain.handle('agent:stopTurn', async (_event, runId, options) => {
    codexSuggestions.cancel(activeAgentRuns.get(runId)?.threadId, runId);
    if (await interruptClaudeSdkRun(runId, options)) return true;
    const run = activeAgentRuns.get(runId);
    if (!run) {
      // Still in agent:runTurn's async startup: nothing to kill yet — mark the
      // startup aborted (it checks before spawning / registering the turn) and
      // report the run as interrupted.
      const starting = startingAgentRuns.get(runId);
      if (starting) {
        starting.aborted = true;
        starting.abortController?.abort(new Error('Agent startup was cancelled.'));
        starting.terminateBackground = Boolean(options?.terminateBackground);
        return true;
      }
      return false;
    }
    stoppedAgentRuns.add(runId);
    await codexSteerableRunDrivers.get(runId)?.dispose?.();
    codexSteerableRunDrivers.delete(runId);
    fxSteerableRunDrivers.delete(runId);
    if (antigravityRunDrivers.has(runId)) {
      try {
        await cancelAntigravityRun(runId);
      } catch {}
      antigravityRunDrivers.delete(runId);
    }
    if (grokRunDrivers.has(runId)) {
      try {
        await cancelGrokRun(runId);
      } catch {}
      grokRunDrivers.delete(runId);
    }
    // Stopping a goal run = pausing the goal: ask the app-server to record the
    // pause (so the stored goal matches reality and /goal resume works) before
    // the process goes down.
    const goalDriver = codexGoalRunDrivers.get(runId);
    if (goalDriver) {
      codexGoalRunDrivers.delete(runId);
      try {
        await goalDriver.stopGoalRun();
      } catch {}
    }
    const shutdown = killAgentChild(run.child, run.threadId);
    activeAgentRuns.delete(runId);
    // Workspace removal uses terminateBackground and must not delete the
    // process's cwd until SIGTERM/SIGKILL has actually reaped it. Ordinary Stop/Steer
    // remains responsive and lets the global shutdown tracker finish the reap.
    if (options?.terminateBackground) await shutdown;
    return true;
  });

  ipcMain.handle('agent:codexStepSettings', async (_event, input) => {
    const driver = codexSteerableRunDrivers.get(input?.runId);
    if (!driver) return { ok: false, error: 'That Codex turn is no longer running.' };
    const model = (await getAgentModels()).find(m => m.id === input.modelId && m.providerId === 'codex');
    if (!model || codexSteerableRunDrivers.get(input.runId) !== driver) {
      return { ok: false, error: 'No running Codex turn for these settings.' };
    }
    return driver.changeStepSettings({ ...input, model });
  });

  const runThreadOperation = async (input, allowed) => {
    const threadId = typeof input?.threadId === 'string' ? input.threadId : '';
    try {
      if (isAppShutdownRequested()) {
        return { ok: false, error: appShutdownError() };
      }
      if ((!input?.sessionId && !['search', 'limits'].includes(input?.action)) || !threadId || !input?.projectPath || !input?.action) {
        return { ok: false, error: 'Missing sessionId, threadId, projectPath, or action.' };
      }
      if (!allowed.includes(input.action)) {
        return { ok: false, error: `Unsupported Codex action: ${input.action}` };
      }
      if (['terminals', 'terminate', 'clean', 'memories', 'enableMemory', 'disableMemory'].includes(input.action)) {
        for (const drivers of [codexSteerableRunDrivers, codexGoalRunDrivers]) {
          for (const driver of drivers.values()) {
            const live = driver.threadCommand(input);
            if (live) return await live;
          }
        }
      }
      const controller = new AbortController();
      const operationEntry = { controller, promise: null };
      let threadOperations = codexGoalOpsByThread.get(threadId);
      if (!threadOperations) {
        threadOperations = new Set();
        codexGoalOpsByThread.set(threadId, threadOperations);
      }
      threadOperations.add(operationEntry);
      const operation = (async () => {
        const available = await checkCommandAvailable('codex');
        if (controller.signal.aborted) {
          return { ok: false, error: 'Codex goal operation was cancelled.' };
        }
        if (!available) return { ok: false, error: 'codex is not installed or not on PATH.' };
        const appServerLease = await codexAppServerManager.acquire();
        try {
          return await runCodexGoalOp({
            sessionId: input.sessionId,
            threadId,
            cwd: input.projectPath,
            action: input.action,
            processId: input.processId,
            query: input.query,
            signal: controller.signal,
            ...(appServerLease.persistent
              ? { appServerChild: appServerLease.child }
              : {}),
          });
        } finally {
          appServerLease.release();
        }
      })();
      operationEntry.promise = operation;
      try {
        return await operation;
      } finally {
        threadOperations.delete(operationEntry);
        if (threadOperations.size === 0) codexGoalOpsByThread.delete(threadId);
      }
    } catch (error) {
      console.error('agent:codexGoal error', error);
      return { ok: false, error: error?.message ?? String(error) };
    }
  };
  ipcMain.handle('agent:codexGoal', (_event, input) => runThreadOperation(input, ['pause', 'clear', 'get']));
  ipcMain.handle('agent:codexThreadCommand', (_event, input) => runThreadOperation(input, [
    'terminals', 'terminate', 'clean', 'memories', 'enableMemory', 'disableMemory', 'limits', 'search', 'voice',
  ]));

  async function disposeAgentThreadRuntime(threadId) {
    if (typeof threadId !== 'string' || !threadId) return false;
    codexSuggestions.cancel(threadId);
    // Cancel and drain startup work too. It may not own a child process yet,
    // but it can still be resolving sessions, and must not spawn after its
    // workspace is removed.
    let cancelledStartup = false;
    for (const starting of startingAgentRuns.values()) {
      if (starting.threadId !== threadId) continue;
      starting.aborted = true;
      starting.terminateBackground = true;
      starting.abortError = 'The thread runtime was disposed during agent startup.';
      starting.abortController?.abort(new Error(starting.abortError));
      cancelledStartup = true;
    }
    invalidateTerminalSession(threadId);
    const terminalShutdown = disposeTerminalSessionAndWait(threadId);
    const goalShutdown = disposeCodexGoalOpsForThread(threadId);
    const titleShutdown = disposeTitleGenerationsForThread(threadId);
    // Also reap any live run process for the thread (e.g. a wedged ACP server
    // whose run the renderer no longer tracks): thread teardown must not leave
    // an orphaned CLI behind.
    const runShutdowns = [];
    for (const [runId, run] of activeAgentRuns) {
      if (run.threadId !== threadId) continue;
      // Marks the exit as intentional so the run finalizes as stopped, not as a
      // provider error.
      stoppedAgentRuns.add(runId);
      runShutdowns.push(killAgentChild(run.child, threadId));
      activeAgentRuns.delete(runId);
    }
    getComputerManager()?.disposeThread?.(threadId);
    const [disposedTerminal, disposedClaude, disposedAntigravity, disposedGrok, disposedGoals, disposedTitles, disposedAgent] =
      await Promise.all([
        terminalShutdown,
        disposeClaudeSdkSessionAndWait(threadId),
        antigravitySessionManager.disposeThread(threadId),
        grokSessionManager.disposeThread(threadId),
        goalShutdown,
        titleShutdown,
        waitForAgentThreadShutdowns(threadId),
        ...runShutdowns,
      ]);
    if (cancelledStartup) {
      const deadline = Date.now() + 3000;
      while (
        [...startingAgentRuns.values()].some((starting) => starting.threadId === threadId) &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if ([...startingAgentRuns.values()].some((starting) => starting.threadId === threadId)) {
        throw new Error(`Agent startup for thread ${threadId} did not stop in time.`);
      }
    }
    // A Claude startup can install a session after the first disposal snapshot
    // but before it observes the aborted startup flag. Repeat the acknowledged
    // disposal after startup drain so no late session outlives workspace removal.
    const disposedLateClaude = await disposeClaudeSdkSessionAndWait(threadId);
    return (
      disposedClaude ||
      disposedLateClaude ||
      disposedAntigravity ||
      disposedGrok ||
      disposedTerminal ||
      disposedGoals ||
      disposedTitles ||
      disposedAgent ||
      runShutdowns.length > 0 ||
      cancelledStartup
    );
  }

  ipcMain.handle('agent:disposeThread', (_event, threadId) =>
    disposeAgentThreadRuntime(threadId)
  );


  // Run a single non-streaming prompt through a provider CLI in read-only mode
  // and return the model's plain-text reply ('' on any failure). Backs the
  // hidden utility turns: thread titles and commit/PR messages.
  const runOneShotAgentText = async (
    model,
    prompt,
    projectPath,
    { signal, threadId, reasoningEffort } = {}
  ) => {
    const cwd = projectPath || process.cwd();
    if (signal?.aborted) return '';

    // Hidden utility turns must fail closed for OpenCode (no enforceable
    // read-only mode) and Antigravity (never repurpose `agy acp` as a hidden
    // stateless one-shot proxy).
    if (!isUtilityOneShotModelAllowed(model)) {
      return '';
    }

    // kimi's prompt mode auto-approves every tool and rejects --plan, so a
    // one-shot `kimi -p` would silently run this hidden turn with full write
    // access. Drive the turn over ACP plan mode instead, which disables tool
    // execution.
    if (model.providerId === 'kimi') {
      return (await kimiPlanModeOneShot(model, prompt, cwd, { signal, threadId })) || '';
    }
    // fx turns only run over ACP; its ask mode with every permission denied
    // keeps the hidden turn read-only.
    if (model.providerId === 'fx') {
      return (await fxReadOnlyOneShot(model, prompt, cwd, { signal, threadId })) || '';
    }

    // Reuse the command builder but force read-only access for the hidden turn.
    // The effort comes from Settings → Text generation (which defaults to the
    // cheapest tier) rather than the provider default: inheriting GPT-5.6's
    // 'high' spends and stalls far more than a title or commit message is worth.
    const effort = reasoningEffort || 'low';
    const args = commandForModel(model, {
      prompt,
      projectPath: cwd,
      accessMode: 'read-only',
      // Utility turns generate disposable metadata. Never let them consume local
      // or Chronicle memories, or become source material for future memories.
      ...(model.providerId === 'codex'
        ? { providerOptions: codexUtilityPrivacyOptions }
        : {}),
      ...(model.providerId === 'codex' ? { codexReasoningEffort: effort } : {}),
      ...(model.providerId === 'claude' ? { claudeReasoningEffort: effort } : {}),
      ...(model.providerId === 'grok' ? { grokReasoningEffort: effort } : {}),
      ...(model.providerId === 'muse' ? { museReasoningEffort: effort } : {}),
    });

    return await new Promise((resolve) => {
      const child = spawnInShell(args, {
        cwd,
        env: {
          ...process.env,
          FORCE_COLOR: '0',
          NO_COLOR: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });

      let settled = false;
      let deadline = null;
      const cleanup = () => {
        if (deadline) clearTimeout(deadline);
        signal?.removeEventListener('abort', abort);
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      // Cancellation is stronger than ordinary completion: do not release the
      // caller until the provider child has actually exited, because the caller
      // may remove the child's working directory next.
      const abort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        void killAgentChild(child, threadId).then(() => resolve(''));
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      // A provider CLI stalled on auth or network input would otherwise pin the
      // awaiting caller forever — the navbar commit holds its busy state on
      // this promise. Cap the turn and reap the child; callers
      // fall back to their non-LLM message.
      deadline = setTimeout(abort, 120_000);

      let stdout = '';
      child.stdout.on('data', (data) => {
        stdout += data.toString();
      });
      // Drain diagnostics so a chatty failed CLI cannot block on a full pipe.
      // They are never valid generated text.
      child.stderr.resume();

      child.on('error', () => finish(''));

      child.on('close', (code) => {
        if (code !== 0) {
          finish('');
          return;
        }

        finish(utilityReplyFromOutput(stdout, model.providerId));
      });
    });
  };

  // Look up a model id, verify its CLI is on PATH, and run a one-shot prompt.
  // Antigravity models are excluded from hidden utility one-shots and fall back
  // to another installed non-Antigravity provider (or direct GEMINI_API_KEY).
  // `options.reasoningEffort` comes from Settings → Text generation.
  const runOneShotForModelId = async (modelId, prompt, projectPath, options) => {
    if (!modelId) return '';
    if (options?.signal?.aborted) return '';
    const models = await getAgentModels();
    if (options?.signal?.aborted) return '';
    const resolved = await resolveUtilityOneShotModel(models, modelId, { checkCommandAvailable });
    if (options?.signal?.aborted) return '';
    if (resolved?.model) {
      return runOneShotAgentText(resolved.model, prompt, projectPath, {
        ...options,
        reasoningEffort: resolved.fallback ? 'low' : options?.reasoningEffort,
      });
    }
    if (String(modelId).startsWith('antigravity:') && process.env.GEMINI_API_KEY) {
      return runDirectGeminiApiOneShot(prompt, { signal: options?.signal });
    }
    return '';
  };

  // Generate a short, relevant title for a thread based on the first user prompt.
  // This runs a lightweight non-streaming call and returns just the title string.
  ipcMain.handle('agent:generateTitle', async (_event, input) => {
    if (isAppShutdownRequested()) return '';
    const threadId = typeof input?.threadId === 'string' ? input.threadId : '';
    if (!threadId || !input?.prompt || !input?.modelId) return '';
    const controller = new AbortController();
    const generation = { kind: 'title', controller, promise: null };
    let threadGenerations = titleGenerationsByThread.get(threadId);
    if (!threadGenerations) {
      threadGenerations = new Set();
      titleGenerationsByThread.set(threadId, threadGenerations);
    }
    threadGenerations.add(generation);
    const operation = (async () => {
      const models = await getAgentModels();
      if (controller.signal.aborted) return '';
      const resolved = await resolveUtilityOneShotModel(models, input.modelId, { checkCommandAvailable });
      if (controller.signal.aborted) return '';

      const titleInstruction =
        'Reply with ONLY a concise, specific title (3-8 words) for the following user request. ' +
        'Do not work on the request or use any tools; only name it. ' +
        'No quotes, no explanations, no trailing punctuation. Just the title.\n\n' +
        'Request:\n' +
        input.prompt;

      if (!resolved?.model) {
        if (String(input.modelId).startsWith('antigravity:') && process.env.GEMINI_API_KEY) {
          return titleFromResponseText(await runDirectGeminiApiOneShot(titleInstruction, { signal: controller.signal }));
        }
        return '';
      }

      // An empty folder, not the project: the request alone names the thread,
      // and in the project the model loads its instructions, skills and tools
      // and starts exploring the repository as if it were the task.
      let scratch = '';
      try {
        scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'durango-title-'));
        if (controller.signal.aborted) return '';
        return titleFromResponseText(
          await runOneShotAgentText(resolved.model, titleInstruction, scratch, {
            signal: controller.signal,
            threadId,
            reasoningEffort: resolved.fallback ? 'low' : input.reasoningEffort,
          })
        );
      } finally {
        if (scratch) void fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
      }
    })();
    generation.promise = operation;
    try {
      return await operation;
    } catch (e) {
      console.error('agent:generateTitle error', e);
      return '';
    } finally {
      threadGenerations.delete(generation);
      if (threadGenerations.size === 0) titleGenerationsByThread.delete(threadId);
    }
  });

  // Plain-English explanation of a tool call waiting for approval, written by
  // the text-generation model. Keyed by the request so both panes of a split
  // view, a remount, or a reopened window share one hidden turn.
  const approvalExplanations = new Map(); // key -> Promise<explanation | null>
  ipcMain.handle('agent:explainApproval', async (_event, input) => {
    if (isAppShutdownRequested()) return null;
    const key = typeof input?.key === 'string' ? input.key : '';
    const threadId = typeof input?.threadId === 'string' ? input.threadId : '';
    const approval = input?.approval;
    if (!key || !threadId || !input?.modelId || typeof approval?.toolName !== 'string') return null;
    const cached = approvalExplanations.get(key);
    if (cached) return cached;
    const controller = new AbortController();
    const generation = { kind: 'approval', controller, promise: null };
    let threadGenerations = titleGenerationsByThread.get(threadId);
    if (!threadGenerations) {
      threadGenerations = new Set();
      titleGenerationsByThread.set(threadId, threadGenerations);
    }
    threadGenerations.add(generation);
    const operation = (async () => {
      // The call's text is untrusted and reaches a hidden read-only turn, so
      // that turn runs in an empty folder (no project files or instructions in
      // reach by relative path); the real folder is only named in the prompt.
      let scratch = '';
      try {
        scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'durango-approval-'));
        const text = await runOneShotForModelId(
          input.modelId,
          approvalExplainPrompt(approval, typeof input.projectPath === 'string' ? input.projectPath : ''),
          scratch,
          { signal: controller.signal, threadId, reasoningEffort: input.reasoningEffort }
        );
        const explanation = parseApprovalExplanation(text);
        // A clipped call was only partly explained: no verdict on the whole.
        return explanation && approvalExplainTruncated(approval) ? { ...explanation, risk: null, partial: true } : explanation;
      } catch (error) {
        console.error('agent:explainApproval error', error);
        return null;
      } finally {
        if (scratch) void fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
        threadGenerations.delete(generation);
        if (threadGenerations.size === 0) titleGenerationsByThread.delete(threadId);
      }
    })();
    generation.promise = operation;
    approvalExplanations.set(key, operation);
    // Only a handful are ever live; drop the oldest past that, and forget a
    // failure so a reopened card can try again.
    if (approvalExplanations.size > 40) approvalExplanations.delete(approvalExplanations.keys().next().value);
    const result = await operation;
    if (!result && approvalExplanations.get(key) === operation) approvalExplanations.delete(key);
    return result;
  });


  // Antigravity conversation storage, cleanup & compaction (`agy conversations list` / `clean` / `compact`).
  // All mutating operations are serialized and bound to a short-lived single-use preview token.
  let antigravityStorageMutationQueue = Promise.resolve();
  const withAntigravityStorageMutationLock = (fn) => {
    const run = antigravityStorageMutationQueue.then(fn, fn);
    antigravityStorageMutationQueue = run.then(() => undefined, () => undefined);
    return run;
  };

  const reserveAntigravitySessionsForStorageMutation = (sessionIds, fn) =>
    antigravitySessionManager.reserveSessionsForStorageMutation(sessionIds, fn);

  let invalidateAntigravityStoragePreviews = () => {};
  const antigravityCleanupController = createAntigravityCleanupController({
    withMutationLock: withAntigravityStorageMutationLock,
    withSessionReservation: reserveAntigravitySessionsForStorageMutation,
    onMutated: () => invalidateAntigravityStoragePreviews(),
  });
  const antigravityCompactController = createAntigravityCompactController({
    withMutationLock: withAntigravityStorageMutationLock,
    withSessionReservation: reserveAntigravitySessionsForStorageMutation,
    onMutated: () => invalidateAntigravityStoragePreviews(),
  });
  invalidateAntigravityStoragePreviews = () => {
    antigravityCleanupController.invalidatePreviews();
    antigravityCompactController.invalidatePreviews();
  };

  ipcMain.handle('antigravity:listConversations', async (_event, input) => {
    try {
      const result = await listAntigravityConversations({
        limit: input?.limit,
        sort: input?.sort,
      });
      if (result?.ok === true) {
        void getRemoteAntigravityHealthCollector()?.seedStorage?.(result);
      }
      return result;
    } catch (error) {
      return { ok: false, supported: false, reason: 'error', error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('antigravity:cleanConversations', async (_event, input) => {
    try {
      const result = await antigravityCleanupController.handleClean(input);
      if (result?.ok === true && input?.dryRun === false) {
        getRemoteAntigravityHealthCollector()?.invalidateStorage?.({
          triggerRefresh: Boolean(getRemoteControlState()?.host?.enabled),
        });
      }
      return result;
    } catch (error) {
      return { ok: false, supported: false, reason: 'error', error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle('antigravity:compactConversations', async (_event, input) => {
    try {
      const result = await antigravityCompactController.handleCompact(input);
      if (
        input?.dryRun === false &&
        (result?.ok === true || (typeof result?.compactedCount === 'number' && result.compactedCount > 0))
      ) {
        getRemoteAntigravityHealthCollector()?.invalidateStorage?.({
          triggerRefresh: Boolean(getRemoteControlState()?.host?.enabled),
        });
      }
      return result;
    } catch (error) {
      return { ok: false, supported: false, reason: 'error', error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Strictly scoped single-session Antigravity deletion for thread-delete sync.
  // Requires explicit `remainingSessionIds`, verifies thread ownership/binding
  // before touching any runtime or invoking `agy`, reserves/closes the session
  // fail-closed, verifies exact single-ID dry-run match, and NEVER passes bulk
  // filter flags (`--older-than`, `--min-size`, `--keep-recent`).
  ipcMain.handle('antigravity:deleteThreadSession', async (_event, input) => {
    try {
      const sessionId = typeof input?.sessionId === 'string' ? input.sessionId.trim() : '';
      const threadId = typeof input?.threadId === 'string' && input.threadId.trim() ? input.threadId.trim() : null;
      if (
        !Array.isArray(input?.remainingSessionIds) ||
        !input.remainingSessionIds.every((value) => typeof value === 'string')
      ) {
        return {
          ok: false,
          supported: false,
          reason: 'invalid-args',
          error: 'Explicit remainingSessionIds array is required before deleting an Antigravity session.',
        };
      }
      if (!threadId) {
        return {
          ok: false,
          supported: false,
          reason: 'invalid-args',
          error: 'Owning threadId is required before deleting an Antigravity session.',
        };
      }
      const remainingSessionIds = input.remainingSessionIds;
      const deletedThreadIds = new Set([threadId]);
      if (Array.isArray(input?.deletedThreadIds)) {
        for (const id of input.deletedThreadIds) {
          if (typeof id === 'string' && id.trim()) deletedThreadIds.add(id.trim());
        }
      }

      // Verify live runtime ownership before touching any session process.
      const liveThreadSessionId = antigravitySessionManager.getThreadSessionId(threadId);
      if (liveThreadSessionId && liveThreadSessionId !== sessionId) {
        return {
          ok: false,
          supported: true,
          reason: 'ownership-mismatch',
          error: 'Thread runtime is currently bound to a different Antigravity conversation.',
        };
      }

      // Cross-check persisted thread index when available: reject if the named
      // thread does not own `sessionId`, or if another surviving local thread
      // still references `sessionId`.
      const index = await readThreadsIndex().catch(() => null);
      if (index && Array.isArray(index.entries)) {
        const ownerEntry = index.entries.find((entry) => entry?.id === threadId);
        if (ownerEntry) {
          const ownerSessions = getProtectedAntigravitySessionIds(ownerEntry.shell);
          if (!ownerSessions.includes(sessionId)) {
            return {
              ok: false,
              supported: true,
              reason: 'ownership-mismatch',
              error: 'Specified thread does not own this Antigravity conversation.',
            };
          }
        }
        const otherPersistedOwner = index.entries.find(
          (entry) =>
            entry &&
            !deletedThreadIds.has(entry.id) &&
            !entry.shell?.remote &&
            getProtectedAntigravitySessionIds(entry.shell).includes(sessionId)
        );
        if (otherPersistedOwner) {
          return {
            ok: false,
            skipped: true,
            supported: true,
            reason: 'shared-session',
            error: 'Another active thread still uses this Antigravity conversation.',
          };
        }
      }

      const deleteResult = await deleteSingleAntigravityConversation({
        sessionId,
        remainingSessionIds,
        withCleanupReservation: (targetSessionId, run) =>
          antigravitySessionManager.withSessionCleanupReservation(targetSessionId, run, {
            allowThreadIds: deletedThreadIds,
          }),
      });
      if (deleteResult?.ok && !deleteResult.alreadyRemoved) {
        invalidateAntigravityStoragePreviews();
      }
      return deleteResult;
    } catch (error) {
      return { ok: false, supported: false, reason: 'error', error: error instanceof Error ? error.message : String(error) };
    }
  });


  return {
    listAgentQuestions,
    refreshAntigravityAfterSkillChange,
    refreshAllProvidersAfterSkillChange,
    runOneShotForModelId,
  };
}
