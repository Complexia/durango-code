import { ipcMain, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { verifyPendingSourceTarget } from '../source-branches.js';
import { getCloudRepoLink } from '../../cloud-sync.js';
import { commandSucceeds, getCurrentGitBranch, getDetachedGitHead, getGitRoot, readGitStatusEntries } from '../git-utils.js';
import { readThreadsIndex } from '../thread-storage.js';
import {
  createDurangoWorkspace,
  findDurangoWorkspace,
  inspectDurangoWorkspaceProject,
  listThreadDurangoWorkspaces,
  lookupDurangoWorkspaceTargets,
  workspaceHandoverDestination,
} from '../durango-workspaces.js';
import {
  applyHandoverGitBundle,
  handoverCaptureIssue,
  captureHandoverGitBundle,
  checkGitHandoverTarget,
  decodeHandoverBundle,
  encodeHandoverBundle,
} from '../thread-handover-git.js';
import { fleet, cancelRemotePairing, configureRemoteControl, connectRemoteMachine, deregisterRelayMachine, disconnectRemoteMachine, fetchRemoteSnapshot, fetchRemoteThread, getRemoteControlState, claimRemoteCommand, pairWithRemoteHost, removeRemoteMachine, resolveRemoteCommand, revokeRemoteDevice, runRemoteTurn, checkoutRemoteSource, fetchRemoteAttachment, fetchRemoteLinkedFile, prepareRemoteAttachmentUpload, cancelRemoteAttachmentUpload, listRemoteAttachmentUploads, fetchRemoteThreadGit, fetchRemoteTurnDiff, listRemoteQuestions, answerRemoteQuestion, remoteUserAction, setRemoteThreadState, followRemoteThreads, startRemotePairing, remoteBtw, retryRemoteTurn, stopRemoteTurn, steerRemoteTurn, listRemoteSkills, setRemoteSkillEnabled, pushSkillToRemote, handoverPreflightRemote, handoverExportFromRemote, handoverImportToRemote, handoverFinalizeRemote } from '../remote-control.js';
import { remoteThreadSpawner } from '../machine-tools.js';

export function registerRemoteIpc({
  markRemoteCommandRendererReady,
  readPersistedStoreState,
  getRemoteCommandRenderer,
  getRemoteControlReady,
  claimDispatchRendererCommand,
  getConfiguredProjects,
  isDispatchRendererCommand,
  resolveDispatchRendererCommand,
}) {
  // Remote control surface. The engine no-ops while disabled or signed out;
  // every mutating handler re-checks the live account session inside the
  // engine, so a stale renderer can never act on a signed-out machine. Calls
  // wait for the engine's startup, which no longer holds up the window.
  // Durango Source repository ids of projects (git config), cached: a remote
  // snapshot or thread list asks for them every few seconds.
  const REPO_ID_CACHE_MS = 5 * 60_000;
  const MAX_REPO_ID_CACHE_ENTRIES = 256;
  const repoIdCache = new Map(); // path → { repoId, at }
  const repoIdForPath = async (projectPath) => {
    if (!projectPath) return null;
    const now = Date.now();
    const cached = repoIdCache.get(projectPath);
    if (cached && now - cached.at < REPO_ID_CACHE_MS) return cached.repoId;
    const repoId = (await getCloudRepoLink(projectPath).catch(() => null))?.repoId ?? null;
    repoIdCache.delete(projectPath);
    repoIdCache.set(projectPath, { repoId, at: Date.now() });
    if (repoIdCache.size > MAX_REPO_ID_CACHE_ENTRIES) {
      const pruneNow = Date.now();
      for (const [key, entry] of repoIdCache) {
        if (pruneNow - entry.at >= REPO_ID_CACHE_MS) repoIdCache.delete(key);
      }
      while (repoIdCache.size > MAX_REPO_ID_CACHE_ENTRIES) {
        repoIdCache.delete(repoIdCache.keys().next().value);
      }
    }
    return repoId;
  };
  const projectRepoIds = async (projects) => {
    const ids = new Map();
    for (const project of Array.isArray(projects) ? projects : []) {
      if (typeof project?.path !== 'string') continue;
      ids.set(project.path, await repoIdForPath(project.path));
    }
    return ids;
  };

  // Host side: the branch a thread here works on, for a controller's prompt
  // box. Its Durango workspace when it has one, else its project directory.
  const remoteThreadGitState = async (threadId) => {
    // The shell is enough (project, workspace): read it from the index rather
    // than loading the whole transcript.
    const entry = threadId
      ? ((await readThreadsIndex().catch(() => null))?.entries ?? []).find((candidate) => candidate?.id === threadId)
      : null;
    const thread = entry?.shell ?? null;
    if (!thread) return { ok: false, error: 'Thread not found on this machine.' };
    const state = (await readPersistedStoreState().catch(() => null)) ?? {};
    const project = [...(state.noProject ? [state.noProject] : []), ...(Array.isArray(state.projects) ? state.projects : [])].find(
      (candidate) => candidate?.id === thread.projectId
    );
    const workingDir = thread.fleetWorkingDir ?? thread.durangoWorkspace?.workingDir ?? thread.durangoWorkspace?.path ?? project?.path;
    if (!workingDir) return { ok: true, branch: null, detachedHead: null, workspaceName: null, dirty: false };
    try {
      const gitRoot = await getGitRoot(workingDir);
      const [branch, entries] = await Promise.all([getCurrentGitBranch(gitRoot), readGitStatusEntries(gitRoot)]);
      return {
        ok: true,
        branch,
        detachedHead: branch === null ? await getDetachedGitHead(gitRoot) : null,
        workspaceName: typeof thread.durangoWorkspace?.name === 'string' ? thread.durangoWorkspace.name : null,
        dirty: entries.length > 0,
      };
    } catch {
      // Not a git repository (No project, a plain folder).
      return { ok: true, branch: null, detachedHead: null, workspaceName: null, dirty: false };
    }
  };

  /**
   * A paired machine's threads for this machine's sidebar, each with the local
   * project it belongs to here: the same Durango Source repository, else a
   * project of the same name or folder (null = none; the renderer files it
   * under No project, labeled with that machine's project name).
   */
  const listRemoteThreads = async ({ machineId } = {}) => {
    const snapshot = await fetchRemoteSnapshot({ machineId: String(machineId ?? '') });
    if (!snapshot.ok || !snapshot.snapshot) return { ok: false, error: snapshot.error ?? 'Could not reach that machine.' };
    const local = getConfiguredProjects().filter((project) => typeof project?.id === 'string');
    const localRepoIds = await projectRepoIds(local);
    const localFor = (hostProject) => {
      if (!hostProject) return null;
      if (hostProject.id === REMOTE_NO_PROJECT_ID) return REMOTE_NO_PROJECT_ID;
      if (hostProject.repoId) {
        const byRepo = local.find((project) => localRepoIds.get(project.path) === hostProject.repoId);
        if (byRepo) return byRepo.id;
      }
      // Same name or folder, unless both are Source repositories and differ.
      const name = String(hostProject.name ?? '').toLowerCase();
      const folder = typeof hostProject.path === 'string' ? path.basename(hostProject.path) : '';
      return (
        local.find((project) => {
          const localRepoId = localRepoIds.get(project.path);
          if (hostProject.repoId && localRepoId && localRepoId !== hostProject.repoId) return false;
          return (
            String(project.name ?? '').toLowerCase() === name ||
            (folder && typeof project.path === 'string' && path.basename(project.path) === folder)
          );
        })?.id ?? null
      );
    };
    const hostProjects = new Map((snapshot.snapshot.projects ?? []).map((project) => [project.id, project]));
    const ownMachineId = getRemoteControlState()?.machineId ?? null;
    // A thread an agent here started there (machine_run_agent) shows under
    // that agent's thread, like its other subagents: the host says so (it
    // knows this machine as the device that asked), else this run remembers.
    const localParentOf = (thread) =>
      (ownMachineId && thread.spawnedBy?.machineId === ownMachineId ? thread.spawnedBy.threadId : null) ??
      remoteThreadSpawner(String(machineId ?? ''), thread.id);
    // Subagent threads come too (`parentThreadId` = their parent's id there):
    // the store lists them under their parent's mirror, like subagents here.
    return {
      ok: true,
      machine: snapshot.snapshot.machine,
      threads: (snapshot.snapshot.threads ?? [])
        .map((thread) => {
          const hostProject = hostProjects.get(thread.projectId);
          return {
            ...thread,
            localProjectId: localFor(hostProject),
            projectName: hostProject?.name ?? null,
            localParentThreadId: localParentOf(thread),
          };
        }),
    };
  };

  // Where a thread started here runs on a paired machine: its project's Durango
  // Source repository there (cloned if that machine lacks it), else a project
  // of the same name or folder, else offer to sync the local repository.
  // "No project" threads use that machine's No project scratch.
  const REMOTE_NO_PROJECT_ID = 'orion:no-project';
  const resolveRemoteProject = async ({ machineId, project } = {}) => {
    const targetMachineId = String(machineId ?? '');
    if (!project || project.id === REMOTE_NO_PROJECT_ID) {
      return { ok: true, projectId: REMOTE_NO_PROJECT_ID, projectName: 'No project' };
    }
    const name = String(project.name ?? '').slice(0, 200);
    const localPath = typeof project.path === 'string' ? project.path : '';
    const snapshot = await fetchRemoteSnapshot({ machineId: targetMachineId });
    if (!snapshot.ok) return { ok: false, error: snapshot.error ?? 'Could not reach that machine.' };
    const hostProjects = (snapshot.snapshot?.projects ?? []).filter((candidate) => candidate.id !== REMOTE_NO_PROJECT_ID);
    // Explicit starts and handovers must see a new link immediately, even
    // when a background thread listing recently cached a missing repo.
    repoIdCache.delete(localPath);
    const repoId = localPath ? await repoIdForPath(localPath) : null;
    // The same Durango Source repository, already there.
    const sameRepo = repoId ? hostProjects.find((candidate) => candidate.repoId === repoId) : null;
    if (sameRepo) return { ok: true, projectId: sameRepo.id, projectName: sameRepo.name };
    // Same name or folder, but never a different repository that happens to
    // share it (an "api" or "app").
    const folder = localPath ? path.basename(localPath) : '';
    const sameName = hostProjects.find(
      (candidate) =>
        !(repoId && candidate.repoId && candidate.repoId !== repoId) &&
        (candidate.name?.toLowerCase() === name.toLowerCase() ||
          (folder && typeof candidate.path === 'string' && path.basename(candidate.path) === folder))
    );
    if (repoId) {
      // Clone it there (an existing checkout the snapshot didn't link is reused).
      const checkout = await checkoutRemoteSource({ machineId: targetMachineId, repoId, name });
      if (checkout.ok && checkout.projectId) return { ok: true, projectId: checkout.projectId, projectName: name };
      if (!sameName) return { ok: false, error: checkout.error ?? `Could not set up ${name} on that machine.` };
    }
    if (sameName) return { ok: true, projectId: sameName.id, projectName: sameName.name };
    const root = localPath && await getGitRoot(localPath).catch(() => fs.realpath(localPath).catch(() => null));
    const sourceSync = root ? {
      root,
      initialCommit: !(await commandSucceeds('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'])),
    } : undefined;
    return {
      ok: false,
      sourceSync,
      error: `${name || 'This project'} is not on that machine. Add it there, or publish it to Durango Source so it can be cloned there.`,
    };
  };

  // Where an agent's machine_run_agent runs on another machine when it names no
  // project: the agent's own project there (resolveRemoteProject), else that
  // machine's No project.
  const resolveCallerProjectOnMachine = async ({ machineId, projectPath }) => {
    const byPath = (projects) =>
      (Array.isArray(projects) ? projects : []).find((candidate) => candidate?.path === projectPath) ?? null;
    const project =
      typeof projectPath === 'string' && projectPath
        ? (byPath(getConfiguredProjects()) ?? byPath((await readPersistedStoreState().catch(() => null))?.projects))
        : null;
    return resolveRemoteProject({ machineId, project: project ?? null });
  };

  const afterRemoteControlInit =
    (handler) =>
    async (...args) => {
      await getRemoteControlReady();
      return handler(...args);
    };
  let remoteControlConfigureSeq = 0;

  // State reads never wait: before the engine has started they report
  // `starting`, and the engine broadcasts 'remote:state' once it has.
  ipcMain.handle('remote:getState', () => getRemoteControlState());
  ipcMain.handle('remote:configure', async (_event, value) => {
    remoteControlConfigureSeq += 1;
    await getRemoteControlReady();
    return configureRemoteControl(value);
  });
  ipcMain.handle('remote:fleetStatus', afterRemoteControlInit(() => fleet.panel({ action: 'fleet' })));
  ipcMain.handle('remote:fleetCancel', afterRemoteControlInit((_event, id) => fleet.panel({ action: 'cancel', id })));
  ipcMain.handle('remote:fleetLogs', afterRemoteControlInit((_event, id, offset) => fleet.panel({ action: 'logs', id, offset })));
  ipcMain.handle('remote:fleetClean', afterRemoteControlInit(() => fleet.panel({ action: 'clean' })));
  ipcMain.handle('remote:fleetOpenOutputs', afterRemoteControlInit(async (_event, id) => {
    const response = await fleet.panel({ action: 'outputs', id });
    if (!response.ok) return response;
    const error = await shell.openPath(response.directory);
    return error ? { ok: false, error } : { ok: true };
  }));
  ipcMain.handle('remote:fleetChoose', afterRemoteControlInit((_event, input) => fleet.choose({
    projectPath: input?.projectPath, modelId: input?.modelId,
  })));
  ipcMain.handle('remote:startPairing', afterRemoteControlInit(() => startRemotePairing()));
  ipcMain.handle('remote:cancelPairing', afterRemoteControlInit(() => cancelRemotePairing()));
  ipcMain.handle('remote:revokeDevice', afterRemoteControlInit((_event, input) => revokeRemoteDevice(input)));
  ipcMain.handle('remote:relayDeregister', afterRemoteControlInit(() => deregisterRelayMachine()));
  ipcMain.handle('remote:pair', afterRemoteControlInit((_event, input) => pairWithRemoteHost(input)));
  ipcMain.handle('remote:removeMachine', afterRemoteControlInit((_event, input) => removeRemoteMachine(input)));
  ipcMain.handle('remote:connectMachine', afterRemoteControlInit((_event, input) => connectRemoteMachine(input)));
  ipcMain.handle('remote:fetchThread', afterRemoteControlInit((_event, input) => fetchRemoteThread(input)));
  ipcMain.handle('remote:runTurn', afterRemoteControlInit((_event, input) => runRemoteTurn(input)));
  ipcMain.handle('remote:stopTurn', afterRemoteControlInit((_event, input) => stopRemoteTurn(input)));
  ipcMain.handle('remote:btw', afterRemoteControlInit((_event, input) => remoteBtw(input)));
  ipcMain.handle('remote:retryTurn', afterRemoteControlInit((_event, input) => retryRemoteTurn(input)));
  ipcMain.handle('remote:steerTurn', afterRemoteControlInit((_event, input) => steerRemoteTurn(input)));
  ipcMain.handle('remote:resolveProject', afterRemoteControlInit((_event, input) => resolveRemoteProject(input)));
  ipcMain.handle('remote:listThreads', afterRemoteControlInit((_event, input) => listRemoteThreads(input)));
  ipcMain.handle('remote:fetchAttachment', afterRemoteControlInit((_event, input) => fetchRemoteAttachment(input)));
  ipcMain.handle('remote:fetchLinkedFile', afterRemoteControlInit((_event, input) => fetchRemoteLinkedFile(input)));
  ipcMain.handle('remote:prepareUpload', afterRemoteControlInit((_event, input) => prepareRemoteAttachmentUpload(input)));
  ipcMain.handle('remote:cancelUpload', afterRemoteControlInit((_event, input) => cancelRemoteAttachmentUpload(input)));
  ipcMain.handle('remote:listUploads', afterRemoteControlInit(() => listRemoteAttachmentUploads()));
  ipcMain.handle('remote:threadGit', afterRemoteControlInit((_event, input) => fetchRemoteThreadGit(input)));
  ipcMain.handle('remote:turnDiff', afterRemoteControlInit((_event, input) => fetchRemoteTurnDiff(input)));
  ipcMain.handle('remote:listQuestions', afterRemoteControlInit((_event, input) => listRemoteQuestions(input)));
  ipcMain.handle('remote:answerQuestion', afterRemoteControlInit((_event, input) => answerRemoteQuestion(input)));
  ipcMain.handle('remote:userAction', afterRemoteControlInit((_event, input) => remoteUserAction(input)));
  ipcMain.handle('remote:threadState', afterRemoteControlInit((_event, input) => setRemoteThreadState(input)));
  ipcMain.handle('remote:followThreads', afterRemoteControlInit((_event, input) => followRemoteThreads(input)));
  ipcMain.handle(
    'remote:handoverPreflight',
    afterRemoteControlInit(async (_event, input = {}) => {
      const targetMachineId = typeof input.targetMachineId === 'string' && input.targetMachineId ? input.targetMachineId : null;
      const project = input.project ?? null;
      const hasGitChanges = input.hasGitChanges === true;
      const branch = typeof input.branch === 'string' ? input.branch : null;
      if (!targetMachineId) {
        // Target is this machine (Remote -> Local handover).
        const localPath = typeof project?.path === 'string' ? project.path : '';
        if (!localPath || project?.id === REMOTE_NO_PROJECT_ID) {
          return { ok: true, projectId: REMOTE_NO_PROJECT_ID, isDurangoRepo: false, isGitRepo: false };
        }
        const check = await checkGitHandoverTarget(localPath, {
          hasGitChanges,
          branch,
          inspectDurangoProject: inspectDurangoWorkspaceProject,
        });
        return { ...check, projectId: project.id };
      }
      const resolved = await resolveRemoteProject({ machineId: targetMachineId, project });
      if (!resolved.ok || !resolved.projectId) return resolved;
      const check = await handoverPreflightRemote({
        machineId: targetMachineId,
        projectId: resolved.projectId,
        hasGitChanges,
        branch,
      });
      if (!check.ok) return check;
      return { ...check, projectId: resolved.projectId, projectName: resolved.projectName };
    })
  );
  ipcMain.handle(
    'remote:handoverToMachine',
    afterRemoteControlInit(async (_event, input = {}) => {
      const targetMachineId = String(input.targetMachineId ?? '');
      const targetProjectId = String(input.targetProjectId ?? REMOTE_NO_PROJECT_ID);
      const sourceThreadId = String(input.sourceThreadId ?? '');
      const projectPath = typeof input.projectPath === 'string' ? input.projectPath : null;
      const workingDir = typeof input.workingDir === 'string' ? input.workingDir : null;
      const thread = input.thread ?? null;
      if (!targetMachineId || !thread) return { ok: false, error: 'Invalid handover parameters.' };
      const captured = await captureHandoverGitBundle({
        threadId: sourceThreadId || null,
        projectPath: projectPath || workingDir,
        workingDir,
        durangoWorkspace: input.durangoWorkspace ?? null,
        durangoWorkspaces: Array.isArray(input.durangoWorkspaces) ? input.durangoWorkspaces : null,
        messages: Array.isArray(thread.messages) ? thread.messages : null,
        inspectDurangoProject: inspectDurangoWorkspaceProject,
        listThreadWorkspaces: listThreadDurangoWorkspaces,
        findWorkspace: findDurangoWorkspace,
        lookupWorkspaceTargets: lookupDurangoWorkspaceTargets,
        workspaceHandoverDestination,
        sourceTarget: input.sourceTarget,
      });
      const ownName = getRemoteControlState()?.machineName ?? 'This machine';
      const enrichedThread = captured.primaryWorkspace?.name
        ? { ...thread, durangoWorkspaceName: captured.primaryWorkspace.name }
        : thread;
      const bundle = {
        version: 1,
        sourceMachineName: ownName,
        sourceThreadId,
        thread: enrichedThread,
        git: captured.git,
        ...(captured.extraWorkspaces.length > 0 ? { extraWorkspaces: captured.extraWorkspaces } : {}),
      };
      const issue = handoverCaptureIssue(bundle, targetProjectId !== REMOTE_NO_PROJECT_ID);
      if (issue) return { ok: false, error: issue };
      let compressed;
      try {
        compressed = await encodeHandoverBundle(bundle);
      } catch (error) {
        return { ok: false, error: error?.message ?? 'Could not package thread for handover.' };
      }
      return handoverImportToRemote({
        machineId: targetMachineId,
        projectId: targetProjectId,
        compressed,
        autoContinue: input.autoContinue === true,
      });
    })
  );
  ipcMain.handle(
    'remote:handoverFromMachine',
    afterRemoteControlInit(async (_event, input = {}) => {
      const sourceMachineId = String(input.sourceMachineId ?? '');
      const sourceThreadId = String(input.sourceThreadId ?? '');
      const localProjectPath = typeof input.localProjectPath === 'string' ? input.localProjectPath : null;
      const localProjectId = typeof input.localProjectId === 'string' ? input.localProjectId : REMOTE_NO_PROJECT_ID;
      const stopIfRunning = input.stopIfRunning !== false;
      if (!sourceMachineId || !sourceThreadId) return { ok: false, error: 'Invalid handover parameters.' };
      const ownName = getRemoteControlState()?.machineName ?? 'This machine';
      const exported = await handoverExportFromRemote({
        machineId: sourceMachineId,
        threadId: sourceThreadId,
        stopIfRunning,
        targetMachineName: ownName,
      });
      if (!exported.ok || !exported.compressed) return exported;
      let bundle;
      try {
        bundle = await decodeHandoverBundle(exported.compressed);
      } catch (error) {
        return { ok: false, error: error?.message ?? 'Could not decode thread handover archive.' };
      }
      const issue = handoverCaptureIssue(bundle, Boolean(localProjectPath) && localProjectId !== REMOTE_NO_PROJECT_ID);
      if (issue) return { ok: false, error: issue };
      let applied = {
        ok: true,
        workingDir: localProjectPath,
        branch: bundle.git?.branch ?? null,
        durangoWorkspace: null,
        durangoWorkspaces: [],
        gitSummary: null,
        warnings: [],
      };
      if (bundle.git && localProjectPath && localProjectId !== REMOTE_NO_PROJECT_ID) {
        applied = await applyHandoverGitBundle(localProjectPath, bundle, {
          inspectDurangoProject: inspectDurangoWorkspaceProject,
          createDurangoWorkspace,
          verifyPendingSourceTarget,
          threadId: typeof input.localThreadId === 'string' ? input.localThreadId : undefined,
        });
        if (!applied.ok) return applied;
      }
      return {
        ok: true,
        wasRunning: exported.wasRunning === true,
        sourceMachineName: bundle.sourceMachineName ?? 'Remote',
        thread: { ...bundle.thread, sourceTarget: applied.sourceTarget },
        gitSummary: applied.gitSummary,
        durangoWorkspace: applied.durangoWorkspace ?? null,
        durangoWorkspaces: applied.durangoWorkspaces ?? [],
        warnings: applied.warnings ?? [],
      };
    })
  );
  ipcMain.handle(
    'remote:handoverBetweenMachines',
    afterRemoteControlInit(async (_event, input = {}) => {
      const sourceMachineId = String(input.sourceMachineId ?? '');
      const sourceThreadId = String(input.sourceThreadId ?? '');
      const targetMachineId = String(input.targetMachineId ?? '');
      const targetMachineName = typeof input.targetMachineName === 'string' ? input.targetMachineName : 'another machine';
      const targetProjectId = String(input.targetProjectId ?? REMOTE_NO_PROJECT_ID);
      const stopIfRunning = input.stopIfRunning !== false;
      const autoContinue = input.autoContinue === true;
      if (!sourceMachineId || !sourceThreadId || !targetMachineId) {
        return { ok: false, error: 'Invalid handover parameters.' };
      }
      const exported = await handoverExportFromRemote({
        machineId: sourceMachineId,
        threadId: sourceThreadId,
        stopIfRunning,
        targetMachineName,
      });
      if (!exported.ok || !exported.compressed) return exported;
      // A legacy source may package omissions in warnings. Inspect the archive
      // before forwarding to a host that may not check those warnings itself.
      try {
        const bundle = await decodeHandoverBundle(exported.compressed);
        const issue = handoverCaptureIssue(bundle, targetProjectId !== REMOTE_NO_PROJECT_ID);
        if (issue) return { ok: false, error: issue };
      } catch (error) {
        return { ok: false, error: error?.message ?? 'Could not inspect the handover archive.' };
      }
      const imported = await handoverImportToRemote({
        machineId: targetMachineId,
        projectId: targetProjectId,
        compressed: exported.compressed,
        autoContinue: autoContinue || (stopIfRunning && exported.wasRunning === true),
      });
      if (!imported.ok) return imported;
      await handoverFinalizeRemote({
        machineId: sourceMachineId,
        threadId: sourceThreadId,
        targetMachineName,
      }).catch(() => {});
      return {
        ...imported,
        wasRunning: exported.wasRunning === true,
      };
    })
  );
  ipcMain.handle(
    'remote:handoverFinalize',
    afterRemoteControlInit((_event, input) => handoverFinalizeRemote(input))
  );
  ipcMain.handle(
    'remote:listSkills',
    afterRemoteControlInit((_event, input) =>
      listRemoteSkills(input?.machineId, { projectDir: input?.projectDir })
    )
  );
  ipcMain.handle(
    'remote:setSkillEnabled',
    afterRemoteControlInit((_event, input) => setRemoteSkillEnabled(input?.machineId, input))
  );
  ipcMain.handle(
    'remote:pushSkill',
    afterRemoteControlInit((_event, input) =>
      pushSkillToRemote(input?.machineId, {
        id: input?.id,
        files: input?.files,
        scope: input?.scope,
        projectDir: input?.projectDir,
        providers: input?.providers,
        overwrite: input?.overwrite,
      })
    )
  );
  // Registered only after the renderer has installed onRemoteCommandRequest.
  // A main-frame navigation, a crash or destruction clears this authority until the next mount.
  ipcMain.handle('remote:rendererReady', (event) => markRemoteCommandRendererReady(event.sender));
  ipcMain.handle('remote:claimCommand', (event, input) =>
    event.sender !== getRemoteCommandRenderer()
      ? { ok: false }
      : isDispatchRendererCommand(input?.commandId)
        ? claimDispatchRendererCommand(input)
        : claimRemoteCommand(input)
  );
  // The host renderer reports a remote command's outcome here, unblocking the
  // controller's pending request (mirrors orchestration:subagentResult).
  ipcMain.handle('remote:commandResult', (event, payload) =>
    event.sender !== getRemoteCommandRenderer()
      ? { ok: false }
      : isDispatchRendererCommand(payload?.commandId)
        ? resolveDispatchRendererCommand(payload)
        : resolveRemoteCommand(payload)
  );


  return {
    getRemoteControlConfigureSeq: () => remoteControlConfigureSeq,
    projectRepoIds,
    remoteThreadGitState,
    resolveCallerProjectOnMachine,
  };
}
