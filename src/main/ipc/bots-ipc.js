import { app, BrowserWindow, ipcMain, dialog, nativeImage, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { getCloudRepoLink } from '../../cloud-sync.js';
import { answerSecretRequest } from '../secret-requests.js';
import { createBotThreadRequestsBridge } from '../bot-thread-requests.js';
import { resolveAttachmentMimeType } from '../acp-prompt-blocks.js';
import { SUPPORTED_IMAGE_MIME_TYPES, validateImageBuffer, validateImageFile } from '../image-validation.js';
import { mergeDesktopBotModelCatalog } from '../bot-models.js';
import { availableLocalBotProviders, localBotModelHarnesses } from '../bot-harness-models.js';
import { localProjectKey } from '../local-bots.js';
import { SHIP_VIA_THREAD_MESSAGE } from '../bot-thread-tools.js';
import { createProjectFileReader, createProjectNotesReader, setProjectFileReader, setProjectNotesReader } from '../project-notes-tool.js';
import { listClaudeModels } from '../models.js';
import { externalWebUrl } from '../linked-navigation.js';
import { landDurangoChange, locateDurangoChange } from '../durango-workspaces.js';

export function registerBotsIpc({
  LOCAL_BOTS_MACHINE,
  botAttachments,
  botProjects,
  botRepliesAvailable,
  botReplyWorker,
  botSessions,
  botWarmHarnessProcesses = null,
  botWarmProcesses,
  getAvailableBotProviders = null,
  getBotAllowedProviders = null,
  getConfiguredProjects,
  durangoAccountKey,
  getDispatchMachineName,
  isBotHarnessDown,
  isDispatchSignedIn,
  listDispatchModels,
  localBots,
  requestDispatchRendererCommand,
  uploadBotProjectFile,
  durangoClient,
  durangoIpcError,
  durangoMock,
  getDurangoDeviceId,
  threadOpenLinks,
  signInBundledCli,
}) {
  // Bots (Sidebar v3): the person's Durango bots, read and messaged with this
  // app's Durango sign-in. Replies may run on this machine (src/main/bot-replies.js).
  // Signed out, the bots are this device's own (local-bots.js), answered by this
  // machine's Claude Code.
  const LOCAL_BOTS_CLAUDE_UNAVAILABLE =
    'Local bots run on Claude Code: install it and sign in to Claude to use bots without a Durango account.';
  const localBotsMode = async () => {
    if (await isDispatchSignedIn()) return false;
    localBots.setActive(true);
    return true;
  };
  // "Needs you" requests of this machine's bot-started threads, mirrored into
  // their bots' chats (src/main/bot-thread-requests.js): the renderer hands
  // over what they wait on, Durango hands back answers given in a bot's chat.
  const botThreadRequests = createBotThreadRequestsBridge({
    client: durangoClient,
    getMachineId: () => getDurangoDeviceId(),
    getMachineName: () => getDispatchMachineName(),
    signedOut: async () => !(await isDispatchSignedIn()),
    answerSecretRequest,
  });
  ipcMain.handle('bots:syncThreadRequests', (_event, input) => botThreadRequests.sync(input ?? {}));
  ipcMain.handle('bots:answerThreadRequest', (_event, input) => botThreadRequests.answer(input ?? {}));
  ipcMain.handle('bots:resolveLocalNotice', (_event, input) => localBots.resolveNotice(input ?? {}).catch(localBotsIpcError));
  const localBotsIpcError = (error) => ({
    ok: false,
    ...(typeof error?.code === 'string' ? { code: error.code } : {}),
    error: error?.message ?? String(error),
  });

  ipcMain.handle('bots:mode', async () => {
    const signedIn = await isDispatchSignedIn();
    const claudeOnlyAvailable = await botRepliesAvailable().catch(() => false);
    const availableProviders =
      typeof getAvailableBotProviders === 'function'
        ? await getAvailableBotProviders().catch(() => [])
        : claudeOnlyAvailable
          ? ['claude']
          : [];
    const localHarnessAvailable = availableProviders.length > 0;
    return {
      mode: signedIn ? 'durango' : 'local',
      // Signed in: any available & enabled local harness (Claude, Codex, Antigravity, Grok, Muse).
      // Signed out: local bots run on Claude Code only.
      claudeAvailable: signedIn ? localHarnessAvailable : claudeOnlyAvailable,
      localHarnessAvailable,
      availableProviders,
      // Signed in: whether this machine takes bot replies (the dispatch opt-in).
      machineReplies: botReplyWorker.getState().enabled,
    };
  });

  ipcMain.handle('bots:stopLane', (_event, input) => botReplyWorker.cancelLane(input ?? {}));

  ipcMain.handle('bots:list', async () => {
    const localClaudePromise = listClaudeModels().catch(() => []);
    if (await localBotsMode()) {
      if (!(await botRepliesAvailable().catch(() => false))) {
        return { ok: false, code: 'claude_unavailable', error: LOCAL_BOTS_CLAUDE_UNAVAILABLE };
      }
      try {
        const [listed, localClaudeModels] = await Promise.all([localBots.list(), localClaudePromise]);
        const modelCatalog = mergeDesktopBotModelCatalog({
          mode: 'local',
          modelChoices: listed.modelChoices,
          localClaudeModels,
        });
        return { ok: true, ...listed, modelCatalog, projectKeys: await botProjectKeys({ local: true }), account: 'local' };
      } catch (error) {
        return localBotsIpcError(error);
      }
    }
    try {
      // Which account this list is for (no secret: a hash), so the Bots view
      // drops what it kept for another account.
      // DURANGO_MOCK has no account: its fixture bots stand in for one.
      const before = durangoMock ? 'mock' : await durangoAccountKey();
      const [list, localClaudeModels, dispatchModels] = await Promise.all([
        durangoClient.listBots(),
        localClaudePromise,
        // An inventory error must not turn a local selection into a paid cloud send.
        listDispatchModels(),
      ]);
      const after = durangoMock ? 'mock' : await durangoAccountKey();
      if (!before || before !== after) return { ok: false, code: 'account_changed', error: 'The Durango account changed. Try again.' };
      const account = crypto.createHash('sha256').update(before).digest('hex').slice(0, 16);
      const routing = {
        down: isBotHarnessDown,
        allowedProviders: typeof getBotAllowedProviders === 'function' ? getBotAllowedProviders() : null,
      };
      const modelCatalog =
        list.modelChoices?.length || list.modelCatalog?.length
          ? mergeDesktopBotModelCatalog({
              mode: 'durango',
              modelChoices: list.modelChoices,
              modelCatalog: list.modelCatalog,
              localClaudeModels,
              // Models this machine's enabled Codex, Antigravity, Grok or Muse answer with
              // (the picker says when machine replies are off).
              claudeEnabled: availableLocalBotProviders(dispatchModels, routing).includes('claude'),
              localHarnessModels: localBotModelHarnesses(dispatchModels, routing),
            })
          : null;
      return { ok: true, ...list, modelCatalog, projectKeys: await botProjectKeys({ local: false }), account };
    } catch (error) {
      return durangoIpcError(error);
    }
  });

  // The person picks a bot's reply model and/or reasoning effort (Bots view header).
  // Only the setting changes: a reply already running finishes on its model, the next
  // one runs on the new one.
  ipcMain.handle('bots:setModel', async (_event, input) => {
    const botId = typeof input?.botId === 'string' ? input.botId : '';
    const model = typeof input?.model === 'string' && input.model.trim() ? input.model.trim() : '';
    const reasoningEffort =
      input?.reasoningEffort === null
        ? null
        : typeof input?.reasoningEffort === 'string' && input.reasoningEffort.trim()
          ? input.reasoningEffort.trim()
          : undefined;
    if (!botId || (!model && reasoningEffort === undefined)) return { ok: false, error: 'Pick a model or reasoning level.' };
    if (await localBotsMode()) {
      try {
        return { ok: true, bot: await localBots.setModel(botId, model || null, reasoningEffort) };
      } catch (error) {
        return localBotsIpcError(error);
      }
    }
    try {
      const result = await durangoClient.setBotModel(botId, model || undefined, reasoningEffort);
      return {
        ok: true,
        ...(result.model ? { model: result.model } : {}),
        ...(result.reasoningEffort !== undefined ? { reasoningEffort: result.reasoningEffort } : {}),
        ...(result.bot ? { bot: result.bot } : {}),
      };
    } catch (error) {
      return durangoIpcError(error);
    }
  });

  ipcMain.handle('bots:update', async (_event, input) => {
    const botId = typeof input?.botId === 'string' ? input.botId : '';
    const name = typeof input?.name === 'string' ? input.name : undefined;
    const job = typeof input?.job === 'string' ? input.job : undefined;
    const emoji = input?.emoji === null ? null : typeof input?.emoji === 'string' ? input.emoji : undefined;
    if (!botId) return { ok: false, error: 'Bot not found.' };
    if (name !== undefined && !name.trim()) return { ok: false, error: 'Enter a name for the bot.' };
    if (name === undefined && job === undefined && emoji === undefined) {
      return { ok: false, error: 'Nothing to update.' };
    }
    if (await localBotsMode()) {
      try {
        return { ok: true, bot: await localBots.update(botId, { name, job, emoji }) };
      } catch (error) {
        return localBotsIpcError(error);
      }
    }
    try {
      const result = await durangoClient.updateBot(botId, { name, job, emoji });
      return {
        ok: true,
        ...(result.name !== undefined ? { name: result.name } : {}),
        ...(result.bot ? { bot: result.bot } : {}),
      };
    } catch (error) {
      return durangoIpcError(error);
    }
  });

  ipcMain.handle('bots:setProjectPrimary', async (_event, input) => {
    const botId = typeof input?.botId === 'string' ? input.botId : '';
    if (!botId) return { ok: false, error: 'Bot not found.' };
    if (await localBotsMode()) {
      try {
        return { ok: true, bot: await localBots.setProjectPrimary(botId) };
      } catch (error) {
        return localBotsIpcError(error);
      }
    }
    try {
      const result = await durangoClient.setBotProjectPrimary(botId);
      return { ok: true, ...(result.bot ? { bot: result.bot } : {}) };
    } catch (error) {
      return durangoIpcError(error);
    }
  });
  ipcMain.handle('bots:reorder', async (_event, input) => {
    const projectOrder = Array.isArray(input?.projectOrder)
      ? input.projectOrder.filter((key) => typeof key === 'string' && key.trim())
      : undefined;
    const projectKey = typeof input?.projectKey === 'string' && input.projectKey.trim() ? input.projectKey.trim() : undefined;
    const botIds = Array.isArray(input?.botIds)
      ? input.botIds.filter((id) => typeof id === 'string' && id.trim())
      : undefined;
    if (projectOrder === undefined && !(projectKey && botIds)) {
      return { ok: false, error: 'Specify a project order or a project and bot order.' };
    }
    if ((projectKey && !botIds) || (!projectKey && botIds)) {
      return { ok: false, error: 'Specify both projectKey and botIds.' };
    }
    const payload = {
      ...(projectOrder !== undefined ? { projectOrder } : {}),
      ...(projectKey && botIds ? { projectKey, botIds } : {}),
    };
    if (await localBotsMode()) {
      try {
        return { ok: true, ...(await localBots.reorder(payload)) };
      } catch (error) {
        return localBotsIpcError(error);
      }
    }
    try {
      const result = await durangoClient.reorderBots(payload);
      return { ok: true, ...(result.projectOrder ? { projectOrder: result.projectOrder } : {}) };
    } catch (error) {
      return durangoIpcError(error);
    }
  });
  ipcMain.handle('bots:delete', async (_event, input) => {
    const botId = typeof input?.botId === 'string' ? input.botId : '';
    if (!botId) return { ok: false, error: 'Bot not found.' };
    if (await localBotsMode()) {
      try {
        await localBots.deleteBot(botId);
        botWarmProcesses.forgetBot(botId);
        botWarmHarnessProcesses?.forgetBot?.(botId);
        await botSessions.forgetBot(botId).catch(() => {});
        return { ok: true };
      } catch (error) {
        return localBotsIpcError(error);
      }
    }
    try {
      await durangoClient.deleteBot(botId);
      botWarmProcesses.forgetBot(botId);
      botWarmHarnessProcesses?.forgetBot?.(botId);
      await botSessions.forgetBot(botId).catch(() => {});
      return { ok: true };
    } catch (error) {
      return durangoIpcError(error);
    }
  });

  ipcMain.handle('bots:clear', async (_event, input) => {
    const botId = typeof input?.botId === 'string' ? input.botId : '';
    if (!botId) return { ok: false, error: 'Bot not found.' };
    if (await localBotsMode()) {
      try {
        const bot = await localBots.clear(botId);
        botWarmProcesses.forgetBot(botId);
        botWarmHarnessProcesses?.forgetBot?.(botId);
        await botSessions.forgetBot(botId).catch(() => {});
        return { ok: true, bot };
      } catch (error) {
        return localBotsIpcError(error);
      }
    }
    try {
      const result = await durangoClient.clearBot(botId);
      botWarmProcesses.forgetBot(botId);
      botWarmHarnessProcesses?.forgetBot?.(botId);
      await botSessions.forgetBot(botId).catch(() => {});
      return { ok: true, ...(result.bot ? { bot: result.bot } : {}) };
    } catch (error) {
      return durangoIpcError(error);
    }
  });

  // Each Durango Code project's key (Durango Chat's projectKeyFor): its
  // Source repository when it has one, else this machine's project. Sidebar v3
  // finds a project's bot by it.
  // Repo links read from git config, kept a minute (bot claims ask every poll).
  const botRepoIds = new Map(); // path -> { repoId, at }
  const botRepoIdOf = async (projectPath) => {
    if (!projectPath) return null;
    const cached = botRepoIds.get(projectPath);
    if (cached && Date.now() - cached.at < 60_000) return cached.repoId;
    const repoId = (await getCloudRepoLink(projectPath).catch(() => null))?.repoId ?? null;
    botRepoIds.set(projectPath, { repoId, at: Date.now() });
    return repoId;
  };
  const botProjectIdentity = async (project, { local }) => {
    const repoId = await botRepoIdOf(project.path);
    const machineId = local ? LOCAL_BOTS_MACHINE : await getDurangoDeviceId().catch(() => null);
    return { repoId, machineId, key: localProjectKey({ repoId, machineId, projectId: project.id }) };
  };
  // The projects bots may use, each with its repo id and Durango key.
  const botProjectsWithKeys = async ({ local }) =>
    Promise.all(botProjects().map(async (project) => ({ ...project, ...(await botProjectIdentity(project, { local })) })));
  const botProjectKeys = async ({ local }) => {
    const projects = getConfiguredProjects().filter((project) => typeof project?.id === 'string');
    const resolved = await Promise.all(
      projects.map(async (project) => [project.id, (await botProjectIdentity(project, { local })).key])
    );
    const out = {};
    for (const [id, key] of resolved) {
      if (key) out[id] = key;
    }
    return out;
  };

  // A project's bot, created the first time the project is opened in Sidebar v3.
  ipcMain.handle('bots:ensureProjectBot', async (_event, input) => {
    const projectId = typeof input?.projectId === 'string' ? input.projectId : '';
    const project = getConfiguredProjects().find((candidate) => candidate?.id === projectId);
    if (!project) return { ok: false, error: 'That project is not open in Durango Code.' };
    const local = await localBotsMode();
    try {
      const identity = await botProjectIdentity(project, { local });
      if (local) {
        return { ok: true, bot: await localBots.ensureProjectBot({ name: project.name, projectId: project.id, repoId: identity.repoId, machineId: LOCAL_BOTS_MACHINE }) };
      }
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const bot = await durangoClient.ensureProjectBot({
        name: project.name,
        ...(identity.repoId ? { repoId: identity.repoId } : { machineId: identity.machineId, projectId: project.id }),
        ...(timeZone ? { timeZone } : {}),
      });
      // The account has a bot now: a machine waiting out an idle period answers it.
      botReplyWorker.wake();
      return { ok: true, bot };
    } catch (error) {
      return local ? localBotsIpcError(error) : durangoIpcError(error);
    }
  });

  // Creates a standalone (projectless) bot.
  ipcMain.handle('bots:create', async (_event, input) => {
    const name = typeof input?.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 40) : '';
    if (!name) return { ok: false, error: 'Enter a name for the bot.' };
    const job = typeof input?.job === 'string' && input.job.trim() ? input.job.trim().slice(0, 8_000) : undefined;
    const emoji = typeof input?.emoji === 'string' && input.emoji.trim() ? input.emoji.trim().slice(0, 8) : undefined;
    const model = typeof input?.model === 'string' && input.model.trim() ? input.model.trim().slice(0, 80) : undefined;
    const local = await localBotsMode();
    try {
      if (local) {
        return {
          ok: true,
          bot: await localBots.createBot({ name, job, emoji, model }),
        };
      }
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const bot = await durangoClient.createBot({
        name,
        ...(job ? { job } : {}),
        ...(emoji ? { emoji } : {}),
        ...(model ? { model } : {}),
        ...(timeZone ? { timeZone } : {}),
      });
      botReplyWorker.wake();
      return { ok: true, bot };
    } catch (error) {
      return local ? localBotsIpcError(error) : durangoIpcError(error);
    }
  });

  // Creates an additional bot in a project (a project open here, or a remote project by key/repoId).
  ipcMain.handle('bots:createProjectBot', async (_event, input) => {
    const projectId = typeof input?.projectId === 'string' ? input.projectId : '';
    const remoteProject = input?.project && typeof input.project === 'object' ? input.project : null;
    const botName = typeof input?.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 40) : undefined;
    const job = typeof input?.job === 'string' && input.job.trim() ? input.job.trim().slice(0, 8_000) : undefined;
    const emoji = typeof input?.emoji === 'string' && input.emoji.trim() ? input.emoji.trim().slice(0, 8) : undefined;
    const model = typeof input?.model === 'string' && input.model.trim() ? input.model.trim().slice(0, 80) : undefined;
    const project = projectId ? getConfiguredProjects().find((candidate) => candidate?.id === projectId) : null;
    if (!project && !remoteProject) return { ok: false, error: 'That project is not available.' };
    const local = await localBotsMode();
    try {
      if (project) {
        const identity = await botProjectIdentity(project, { local });
        if (local) {
          return {
            ok: true,
            bot: await localBots.createProjectBot({
              name: project.name,
              projectId: project.id,
              repoId: identity.repoId,
              machineId: LOCAL_BOTS_MACHINE,
              botName,
              job,
              emoji,
              model,
            }),
          };
        }
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const bot = await durangoClient.createProjectBot({
          name: project.name,
          ...(identity.repoId ? { repoId: identity.repoId } : { machineId: identity.machineId, projectId: project.id }),
          ...(botName ? { botName } : {}),
          ...(job ? { job } : {}),
          ...(emoji ? { emoji } : {}),
          ...(model ? { model } : {}),
          ...(timeZone ? { timeZone } : {}),
        });
        botReplyWorker.wake();
        return { ok: true, bot };
      }
      const remoteName = typeof remoteProject?.name === 'string' ? remoteProject.name.trim() : '';
      const remoteKey = typeof remoteProject?.key === 'string' ? remoteProject.key.trim() : '';
      const remoteRepoId = typeof remoteProject?.repoId === 'string' && remoteProject.repoId.trim() ? remoteProject.repoId.trim() : null;
      if (!remoteName || (!remoteKey && !remoteRepoId)) return { ok: false, error: 'Missing project details.' };
      if (local) {
        let localProjectId = null;
        let machineId = LOCAL_BOTS_MACHINE;
        if (remoteKey.startsWith('local:')) {
          const rest = remoteKey.slice(6);
          const colon = rest.indexOf(':');
          if (colon > 0 && colon < rest.length - 1) {
            machineId = rest.slice(0, colon);
            localProjectId = rest.slice(colon + 1);
          }
        }
        return {
          ok: true,
          bot: await localBots.createProjectBot({
            name: remoteName,
            projectId: localProjectId,
            repoId: remoteRepoId,
            machineId,
            botName,
            job,
            emoji,
            model,
          }),
        };
      }
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const bot = await durangoClient.createProjectBot({
        name: remoteName,
        ...(remoteRepoId ? { repoId: remoteRepoId } : { projectKey: remoteKey }),
        ...(botName ? { botName } : {}),
        ...(job ? { job } : {}),
        ...(emoji ? { emoji } : {}),
        ...(model ? { model } : {}),
        ...(timeZone ? { timeZone } : {}),
      });
      botReplyWorker.wake();
      return { ok: true, bot };
    } catch (error) {
      return local ? localBotsIpcError(error) : durangoIpcError(error);
    }
  });

  // A project's notes and files: by its bot (`botId`), or by the project open
  // here (`projectId`), which needs no bot.
  const botProjectTarget = async (input, local) => {
    const botId = typeof input?.botId === 'string' ? input.botId.slice(0, 128) : '';
    if (botId) return { botId };
    const projectId = typeof input?.projectId === 'string' ? input.projectId : '';
    const project = getConfiguredProjects().find((candidate) => candidate?.id === projectId);
    if (!project) return null;
    const identity = await botProjectIdentity(project, { local });
    return identity.key ? { project: { key: identity.key, name: project.name } } : null;
  };

  // project_notes (project-notes-tool.js): a thread's project notes, read when
  // the thread asks (not pasted into its prompt). By the thread's project id,
  // looked up as the project panel does (bots:project): its folder may be a
  // Durango workspace outside the project. Signed in, Durango's notes for the
  // project's key, else this device's own, without waking the local bots.
  setProjectNotesReader(
    createProjectNotesReader({
      projects: () => getConfiguredProjects(),
      isLocal: async () => !(await isDispatchSignedIn()),
      projectTarget: botProjectTarget,
      localProject: (project) => localBots.projectByKey(project),
      remoteProject: (key) => durangoClient.projectMemory(key),
    })
  );
  setProjectFileReader(
    createProjectFileReader({
      projects: () => getConfiguredProjects(),
      isLocal: async () => !(await isDispatchSignedIn()),
      projectTarget: botProjectTarget,
      localFile: (project, name) => localBots.projectFilePathByKey(project, name),
      remoteFile: (key, name) => durangoClient.readProjectFile(key, name),
    })
  );

  ipcMain.handle('bots:project', async (_event, input) => {
    const local = await localBotsMode();
    const target = await botProjectTarget(input, local);
    if (!target) return { ok: false, error: 'Missing bot or project.' };
    try {
      if (local) {
        return { ok: true, project: target.botId ? await localBots.project(target.botId) : await localBots.projectByKey(target.project) };
      }
      return { ok: true, project: target.botId ? await durangoClient.botProject(target.botId) : await durangoClient.projectMemory(target.project.key) };
    } catch (error) {
      return local ? localBotsIpcError(error) : durangoIpcError(error);
    }
  });

  const PROJECT_FILE_MAX_BYTES = 10 * 1024 * 1024;
  const PROJECT_FILE_TYPES = {
    md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', json: 'application/json', csv: 'text/csv',
    html: 'text/html', yaml: 'text/yaml', yml: 'text/yaml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf', zip: 'application/zip',
    mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav',
  };
  const mimeTypeForPath = (filePath) => PROJECT_FILE_TYPES[path.extname(filePath).slice(1).toLowerCase()] ?? 'application/octet-stream';

  // Changes a project's notes and files (by `botId` or `projectId`, as bots:project):
  // { action: 'add_note', content } | { action: 'delete_note', noteId } |
  // { action: 'add_files' } (pick files) | { action: 'add_file_paths', paths } (dropped files) |
  // { action: 'delete_file', fileId, name } | { action: 'open_file', name, url? }
  ipcMain.handle('bots:projectAction', async (event, input) => {
    const action = typeof input?.action === 'string' ? input.action : '';
    const local = await localBotsMode();
    const target = await botProjectTarget(input, local);
    if (!target || !action) return { ok: false, error: 'Missing bot, project or action.' };
    const { botId, project } = target;
    // Pinned to the account signed in now: if another account signs in while
    // the file picker is open (or during a batch), nothing goes to it.
    const account = local ? null : await durangoAccountKey();
    if (!local && !account) return { ok: false, error: 'Sign in to Durango first.' };
    const pinned = account ? { account } : {};
    // Signed in: the bot's route, or the project's (by key).
    const remote = (body) => (botId ? durangoClient.botProjectAction(botId, body, pinned) : durangoClient.projectMemoryAction(project.key, body, pinned));
    try {
      if (action === 'add_note') {
        const content = typeof input?.content === 'string' ? input.content : '';
        if (local) return { ok: true, ...(botId ? await localBots.addProjectNote(botId, content) : await localBots.addProjectNoteByKey(project, content)) };
        return { ok: true, ...(await remote({ action, content })) };
      }
      if (action === 'delete_note') {
        const noteId = typeof input?.noteId === 'string' ? input.noteId : '';
        return { ok: true, ...(local ? await localBots.deleteProjectNote(noteId) : await remote({ action, noteId })) };
      }
      if (action === 'delete_file') {
        const name = String(input?.name ?? '');
        if (local) return { ok: true, ...(botId ? await localBots.deleteProjectFile(botId, name) : await localBots.deleteProjectFileByKey(project, name)) };
        return { ok: true, ...(await remote({ action, fileId: String(input?.fileId ?? '') })) };
      }
      if (action === 'open_file') {
        if (local) {
          const name = String(input?.name ?? '');
          const filePath = botId ? await localBots.projectFilePath(botId, name) : await localBots.projectFilePathByKey(project, name);
          if (!filePath) return { ok: false, error: 'That file is gone.' };
          const error = await shell.openPath(filePath);
          return error ? { ok: false, error } : { ok: true };
        }
        const url = externalWebUrl(typeof input?.url === 'string' ? input.url : '');
        if (!url) return { ok: false, error: 'That file has no link.' };
        await shell.openExternal(url);
        return { ok: true };
      }
      // Uploads files from this machine: picked in the OS dialog (`add_files`), or
      // dropped on the Library (`add_file_paths`, absolute paths of regular files).
      const addPaths = async (filePaths) => {
        const added = [];
        const errors = [];
        for (const filePath of filePaths.slice(0, 20)) {
          const name = path.basename(filePath);
          try {
            const stat = await fs.stat(filePath);
            if (!stat.isFile()) throw new Error('not a file');
            if (stat.size > PROJECT_FILE_MAX_BYTES) throw new Error('over 10 MB');
            const bytes = await fs.readFile(filePath);
            const contentType = mimeTypeForPath(filePath);
            if (local) {
              if (botId) await localBots.saveProjectFile(botId, { name, bytes, contentType });
              else await localBots.saveProjectFileByKey(project, { name, bytes, contentType });
            } else {
              await uploadBotProjectFile(botId ?? { key: project.key }, { name, bytes, contentType }, pinned);
            }
            added.push(name);
          } catch (error) {
            errors.push(`${name}: ${error?.message ?? error}`);
          }
        }
        return { ok: errors.length === 0, added, ...(errors.length ? { error: errors.join('; ') } : {}) };
      };
      if (action === 'add_files') {
        const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
        const picked = await dialog.showOpenDialog(window, { title: 'Add files to the project', properties: ['openFile', 'multiSelections'] });
        if (picked.canceled || !picked.filePaths.length) return { ok: true, added: [] };
        return await addPaths(picked.filePaths);
      }
      if (action === 'add_file_paths') {
        const filePaths = (Array.isArray(input?.paths) ? input.paths : [])
          .filter((filePath) => typeof filePath === 'string' && filePath && path.isAbsolute(filePath));
        if (!filePaths.length) return { ok: false, error: 'No files to add.' };
        return await addPaths(filePaths);
      }
      return { ok: false, error: 'Unknown action.' };
    } catch (error) {
      return local ? localBotsIpcError(error) : durangoIpcError(error);
    }
  });

  ipcMain.handle('bots:thread', async (_event, input) => {
    const botId = typeof input?.botId === 'string' ? input.botId.slice(0, 128) : '';
    if (!botId) return { ok: false, error: 'Missing bot id.' };
    // A page: the newest, the one before `beforeSeq` (scrolling back) or what is new after `afterSeq` (polling).
    const page = {
      limit: input?.limit,
      read: input?.read === true,
      ...(Number.isSafeInteger(input?.beforeSeq) ? { beforeSeq: input.beforeSeq } : {}),
      ...(Number.isSafeInteger(input?.afterSeq) ? { afterSeq: input.afterSeq } : {}),
    };
    if (await localBotsMode()) {
      try {
        return { ok: true, ...(await localBots.thread(botId, page)) };
      } catch (error) {
        return localBotsIpcError(error);
      }
    }
    try {
      return { ok: true, ...(await durangoClient.botThread(botId, page)) };
    } catch (error) {
      return durangoIpcError(error);
    }
  });

  // Files the person attaches to a bot message: picked, dropped (their paths) or
  // pasted (saved to a temp file first, bots:saveAttachment). Regular files only.
  const BOT_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
  const BOT_ATTACHMENT_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

  const botAttachmentFiles = async (files) => {
    const out = [];
    for (const file of (Array.isArray(files) ? files : []).slice(0, 10)) {
      const filePath = typeof file?.path === 'string' ? file.path : '';
      if (!filePath || !path.isAbsolute(filePath)) continue;
      const stat = await fs.stat(filePath).catch(() => null);
      if (!stat?.isFile()) throw new Error(`Can't read ${path.basename(filePath)}.`);
      if (stat.size > BOT_ATTACHMENT_MAX_BYTES) throw new Error(`${path.basename(filePath)} is over 25 MB.`);
      const name = (typeof file?.name === 'string' && file.name.trim() ? file.name : path.basename(filePath)).slice(0, 200);
      let contentType = mimeTypeForPath(filePath);
      const resolvedImageMime = resolveAttachmentMimeType(
        { name, mimeType: file?.mimeType ?? contentType },
        filePath
      );
      if (SUPPORTED_IMAGE_MIME_TYPES.has(resolvedImageMime)) {
        const validation = await validateImageFile(filePath, {
          fileName: name,
          mimeType: resolvedImageMime,
          maxBytes: BOT_ATTACHMENT_MAX_BYTES,
          rejectOversize: true,
          requireExists: true,
          nativeImage,
        });
        if (!validation.ok) throw new Error(validation.message);
        if (validation.mimeType) contentType = validation.mimeType;
      }
      out.push({ path: filePath, name, size: stat.size, contentType });
    }
    return out;
  };

  ipcMain.handle('bots:pickAttachments', async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const picked = await dialog.showOpenDialog(window, { title: 'Attach files', properties: ['openFile', 'multiSelections'] });
    if (picked.canceled) return { ok: true, files: [] };
    try {
      const files = await botAttachmentFiles(picked.filePaths.map((filePath) => ({ path: filePath })));
      // Images come with a small data URL so the prompt box can show a thumbnail.
      return {
        ok: true,
        files: await Promise.all(
          files.map(async ({ path: filePath, name, size, contentType }) => {
            const preview =
              /^image\/(png|jpeg|gif|webp)$/.test(contentType) && size <= BOT_ATTACHMENT_PREVIEW_MAX_BYTES
                ? `data:${contentType};base64,${(await fs.readFile(filePath)).toString('base64')}`
                : undefined;
            return { path: filePath, name, size, ...(preview ? { preview } : {}) };
          })
        ),
      };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  });

  // A pasted image (or file) → a temp file to attach like a picked one.
  ipcMain.handle('bots:saveAttachment', async (_event, input) => {
    const data = typeof input?.data === 'string' ? input.data : '';
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || bytes.length > BOT_ATTACHMENT_MAX_BYTES) return { ok: false, error: 'That file is empty or over 25 MB.' };
    const name = (typeof input?.name === 'string' && input.name.trim() ? input.name.trim() : 'pasted').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(0, 120);
    const detectedContentType = resolveAttachmentMimeType({ name, mimeType: input?.mimeType }, name);
    if (SUPPORTED_IMAGE_MIME_TYPES.has(detectedContentType)) {
      const validation = await validateImageBuffer(bytes, {
        fileName: name,
        mimeType: detectedContentType,
        nativeImage,
      });
      if (!validation.ok) return { ok: false, error: validation.message };
    }
    const dir = path.join(app.getPath('temp'), 'durango-bot-attachments', crypto.randomUUID());
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, name);
    await fs.writeFile(filePath, bytes);
    return { ok: true, file: { path: filePath, name, size: bytes.length } };
  });

  ipcMain.handle('bots:send', async (_event, input) => {
    const botId = typeof input?.botId === 'string' ? input.botId.slice(0, 128) : '';
    const messageId = typeof input?.messageId === 'string' ? input.messageId.slice(0, 128) : '';
    const content = typeof input?.content === 'string' ? input.content.slice(0, 32_000) : '';
    let files;
    try {
      files = await botAttachmentFiles(input?.files);
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
    if (!botId || !messageId || (!content.trim() && !files.length)) return { ok: false, error: 'Write a message first.' };
    if (await localBotsMode()) {
      try {
        return { ok: true, ...(await localBots.send(botId, { messageId, content, files })) };
      } catch (error) {
        return localBotsIpcError(error);
      }
    }
    // A bot is in use here: a machine waiting out an idle period (no bots then) answers now.
    botReplyWorker.wake();
    try {
      // Pinned to the account signed in now (uploads and the message alike).
      const account = await durangoAccountKey();
      if (!account) return { ok: false, error: 'Sign in to Durango first.' };
      const timeZone = typeof input?.timeZone === 'string' ? input.timeZone.slice(0, 64) : undefined;
      const machineId = await getDurangoDeviceId().catch(() => null);
      const cloudModel = typeof input?.cloudModel === 'string' ? input.cloudModel : undefined;
      // Stage files locally and send the message immediately without blocking on
      // cloud upload; upload in the background for phone/web/other machines/history.
      // Falls back to upload-before-send only unless the server advertised `pendingAttachments` in GET /api/v1/bots.
      if (!cloudModel && files.length && durangoClient.supportsPendingBotAttachments() === true) {
        const staged = await botAttachments.stageFiles({ botId, messageId, files });
        const pendingAttachments = staged.map((item) => ({
          id: item.pendingId,
          name: item.name,
          contentType: item.contentType,
          byteSize: item.size,
          kind: item.kind,
        }));
        let sent;
        try {
          sent = await durangoClient.sendBotMessage(
            botId,
            {
              messageId,
              content,
              pendingAttachments,
              ...(timeZone ? { timeZone } : {}),
              ...(machineId ? { machineId } : {}),
            },
            { account }
          );
        } catch (error) {
          await botAttachments.discardMessage(messageId).catch(() => {});
          throw error;
        }
        // Kick off cloud uploads in the background — never block sending.
        void botAttachments.startUploads({ pendingIds: staged.map((item) => item.pendingId), account });
        return { ok: true, ...sent, pendingAttachments: staged };
      }
      // Older server (or no files): upload synchronously before sending.
      const uploads = await Promise.all(
        files.map(async (file) =>
          durangoClient.uploadBotAttachment({ name: file.name, bytes: await fs.readFile(file.path), contentType: file.contentType, account })
        )
      );
      const assets = uploads.map((uploaded) => uploaded?.part).filter(Boolean);
      return {
        ok: true,
        ...(await durangoClient.sendBotMessage(
          botId,
          {
            messageId,
            content,
            ...(assets.length ? { assets } : {}),
            ...(cloudModel ? { cloudModel } : {}),
            ...(timeZone ? { timeZone } : {}),
            ...(machineId ? { machineId } : {}),
          },
          { account }
        )),
      };
    } catch (error) {
      return durangoIpcError(error);
    }
  });

  ipcMain.handle('bots:dismissAsk', async (_event, input) => {
    const botId = typeof input?.botId === 'string' ? input.botId.trim().slice(0, 128) : '';
    const messageId = typeof input?.messageId === 'string' ? input.messageId.trim().slice(0, 128) : undefined;
    const partId = typeof input?.partId === 'string' ? input.partId.trim().slice(0, 128) : undefined;
    const question = typeof input?.question === 'string' ? input.question.trim().slice(0, 500) : undefined;
    if (!botId || (!partId && !question)) return { ok: false, error: 'Missing bot or question to dismiss.' };
    if (await localBotsMode()) {
      try {
        return await localBots.dismissAsk(botId, { messageId, partId, question });
      } catch (error) {
        return localBotsIpcError(error);
      }
    }
    try {
      const account = await durangoAccountKey();
      if (!account) return { ok: false, error: 'Sign in to Durango first.' };
      return await durangoClient.dismissBotAsk(
        botId,
        { ...(messageId ? { messageId } : {}), ...(partId ? { partId } : {}), ...(question ? { question } : {}) },
        { account }
      );
    } catch (error) {
      return durangoIpcError(error);
    }
  });

  ipcMain.handle('bots:attachmentStatuses', (_event, input) => {
    const botId = typeof input?.botId === 'string' ? input.botId.slice(0, 128) : undefined;
    return { ok: true, items: botAttachments.listStatuses({ ...(botId ? { botId } : {}) }) };
  });

  ipcMain.handle('bots:retryAttachment', async (_event, input) => {
    const botId = typeof input?.botId === 'string' ? input.botId.slice(0, 128) : '';
    const messageId = typeof input?.messageId === 'string' ? input.messageId.slice(0, 128) : '';
    const pendingId = typeof input?.pendingId === 'string' ? input.pendingId.slice(0, 128) : '';
    if (!botId || !messageId || !pendingId) return { ok: false, error: 'Missing attachment id.' };
    try {
      const account = await durangoAccountKey();
      if (!account) return { ok: false, error: 'Sign in to Durango first.' };
      return await botAttachments.retryUpload({ botId, messageId, pendingId, account });
    } catch (error) {
      return durangoIpcError(error);
    }
  });

  // Titles for the changes and Durango Code threads bot replies name (shown as
  // links): from Durango, only what the account can read. Signed out: none.
  ipcMain.handle('bots:refs', async (_event, input) => {
    const ids = (value, pattern) =>
      [...new Set((Array.isArray(value) ? value : []).filter((id) => typeof id === 'string' && pattern.test(id)))].slice(0, 50);
    const changes = ids(input?.changes, /^chg_[a-z0-9]{8,40}$/);
    const threads = ids(input?.threads, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
    if ((!changes.length && !threads.length) || (await localBotsMode())) return { ok: true, changes: {}, threads: {} };
    try {
      return { ok: true, ...(await durangoClient.botRefs({ changes, threads })) };
    } catch (error) {
      return durangoIpcError(error);
    }
  });
  ipcMain.handle('threads:takeOpenRequest', () => threadOpenLinks.take());

  // Files in bot threads (what the person attached, and files a reply attached):
  // read links (an hour) from Durango, by library id. Signed out, files are on
  // this device and the renderer shows them from their paths.
  ipcMain.handle('bots:fileLinks', async (_event, input) => {
    const ids = (Array.isArray(input?.ids) ? input.ids : []).filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)).slice(0, 40);
    if (!ids.length) return { ok: true, files: [] };
    if (await localBotsMode()) return { ok: true, files: [] };
    try {
      return { ok: true, files: await durangoClient.botFileLinks(ids) };
    } catch (error) {
      return durangoIpcError(error);
    }
  });

  // A bot reply's Ship button (the renderer asked the person to confirm first).
  // With the thread that made the change: the ship request goes to that thread
  // as a follow-up turn, like a bot's message_thread (the bots' Shipping rule:
  // that thread knows how its project ships). A thread that isn't here →
  // `notHere`, and the renderer asks the bot to send it there. Without a
  // thread: lands the change the way the thread header's Land does.
  ipcMain.handle('bots:shipChange', async (_event, input) => {
    const changeId = typeof input?.changeId === 'string' ? input.changeId.trim() : '';
    if (!/^chg_[a-z0-9]{8,40}$/.test(changeId)) return { ok: false, error: 'Not a change id.' };
    const threadId = typeof input?.threadId === 'string' ? input.threadId.trim() : '';
    if (threadId) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(threadId)) return { ok: false, error: 'Not a thread id.' };
      const started = await requestDispatchRendererCommand(
        {
          kind: 'runTurn',
          threadId,
          prompt: `${SHIP_VIA_THREAD_MESSAGE}\n\n(The change: ${changeId}. The person confirmed shipping it with the Ship button on their bot's reply.)`,
          source: { machineId: 'durango-bot', machineName: 'Ship button' },
          botTurnTrigger: { trigger: 'ship_button', changeId },
        },
        30_000
      ).catch((error) => ({ ok: false, error: error?.message ?? String(error) }));
      if (started?.ok) return { ok: true, via: 'thread', threadId, changeId };
      if (/not found on this machine|runs on another machine/i.test(started?.error ?? '')) {
        return { ok: false, notHere: true, error: started.error };
      }
      return { ok: false, error: started?.error ?? 'Could not start the follow-up in that thread.' };
    }
    const cliSignIn = await signInBundledCli();
    if (!cliSignIn.signedIn) return { ok: false, error: cliSignIn.error ?? 'Sign in to Durango Code first.' };
    return landDurangoChange({ changeId });
  });

  // A bot reply's View change button: the change's page on durango.sh (its URL
  // when the bot gave one, else Durango Source's, found from a checkout here).
  ipcMain.handle('bots:openChange', async (_event, input) => {
    const changeId = typeof input?.changeId === 'string' ? input.changeId.trim() : '';
    const given = typeof input?.url === 'string' ? externalWebUrl(input.url) : null;
    try {
      let target = given;
      if (!target) {
        if (!/^chg_[a-z0-9]{8,40}$/.test(changeId)) return { ok: false, error: 'Not a change id.' };
        await signInBundledCli();
        target = externalWebUrl((await locateDurangoChange(changeId))?.url ?? '');
      }
      if (!target) return { ok: false, error: `Couldn't find ${changeId} in a Durango Source checkout on this computer.` };
      await shell.openExternal(target);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message ?? 'Could not open the change.' };
    }
  });


  return {
    botProjectsWithKeys,
    botThreadRequests,
    localBotsMode,
    mimeTypeForPath,
  };
}
