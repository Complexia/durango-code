import { BrowserWindow, ipcMain } from 'electron';
import {
  deleteSkill,
  importSkills,
  listSkills,
  openSkillsFolder,
  revealSkill,
  setSkillEnabled,
  updateBundledSkill,
} from '../skills.js';
import {
  copySkillToScope,
  createSkill,
  createSkillsWatcher,
  exportSkillZip,
  importSkillFromUrl,
  installSerializedSkillBundle,
  previewSkillUrl,
  readSkillContent,
  readSkillFile,
  resolveSkillConflict,
  saveSkillFile,
  serializeSkillBundle,
} from '../skills-extras.js';
import { getSkillUsageMap } from '../skills-usage.js';

export function registerSkillsIpc({
  getBundledSkillsReady,
  registeredSkillProjectDirs,
  resolveRegisteredSkillProjectDir,
  onSkillsMutated,
  sendToAllWindows,
  pushSkillToRemote,
}) {
  const notifyMutated = (validatedDir) => {
    if (typeof onSkillsMutated !== 'function') return;
    void Promise.resolve()
      .then(() => onSkillsMutated(validatedDir))
      .catch(() => {});
  };

  const broadcastSkillsChanged = () => {
    if (typeof sendToAllWindows !== 'function') return;
    sendToAllWindows('skills:changed', { at: Date.now() });
  };

  const skillsWatcher = createSkillsWatcher({
    onChange: () => broadcastSkillsChanged(),
  });

  // Reference-counted watch subscriptions per WebContents sender id so multiple
  // windows or mounted views share one watcher and closed windows auto-cleanup.
  const watchedSenders = new Map(); // senderId -> { count, projectDir, token, order }
  const destroyHookedSenders = new Set(); // senderIds with an active 'destroyed' cleanup listener
  let watchOrder = 0;

  const syncWatcherState = () => {
    if (watchedSenders.size === 0) {
      skillsWatcher.stop();
      return;
    }
    let activeProjectDir = null;
    let bestOrder = -1;
    for (const entry of watchedSenders.values()) {
      if (entry.projectDir && entry.order > bestOrder) {
        bestOrder = entry.order;
        activeProjectDir = entry.projectDir;
      }
    }
    skillsWatcher.setProjectDir(activeProjectDir);
    skillsWatcher.start();
  };

  const stopSkillsWatcher = () => {
    watchedSenders.clear();
    skillsWatcher.stop();
  };

  ipcMain.handle('skills:list', async (_event, input) => {
    await getBundledSkillsReady();
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const usageMap = await getSkillUsageMap();
    return listSkills({ projectDir: input?.projectDir, allowedProjectDirs, usageMap });
  });

  ipcMain.handle('skills:import', async (event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const result = await importSkills({
      window: BrowserWindow.fromWebContents(event.sender),
      paths: input?.paths,
      scope: input?.scope,
      projectDir: input?.projectDir,
      allowedProjectDirs,
    });

    const providers =
      input?.providers &&
      typeof input.providers === 'object' &&
      !Array.isArray(input.providers) &&
      Object.keys(input.providers).length > 0
        ? input.providers
        : null;

    if (providers && !result?.cancelled && Array.isArray(result?.results)) {
      const anyEnabled = Object.values(providers).some((value) => value === true);
      for (const entry of result.results) {
        if (entry?.status !== 'imported' && entry?.status !== 'replaced') continue;
        const providerOutcome = await setSkillEnabled({
          id: entry.id,
          enabled: anyEnabled,
          providers,
          scope: input?.scope,
          projectDir: input?.projectDir,
          allowedProjectDirs,
          knownProjectDirs: allowedProjectDirs,
        });
        if (!providerOutcome?.ok) {
          entry.warning = entry.warning
            ? `${entry.warning} ${providerOutcome?.error || 'Could not configure providers.'}`
            : `Imported skill, but could not configure providers: ${providerOutcome?.error || 'Unknown error.'}`;
        }
      }
    }

    const mutated =
      !result?.cancelled &&
      Array.isArray(result?.results) &&
      result.results.some((entry) => entry.status === 'imported' || entry.status === 'replaced');
    if (mutated) {
      const validatedDir = await resolveRegisteredSkillProjectDir(input?.projectDir, allowedProjectDirs);
      notifyMutated(validatedDir);
    }
    return result;
  });

  ipcMain.handle('skills:setEnabled', async (_event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const result = await setSkillEnabled({
      id: input?.id,
      skillPath: input?.skillPath ?? input?.path,
      enabled: input?.enabled,
      provider: input?.provider,
      providers: input?.providers,
      scope: input?.scope,
      projectDir: input?.projectDir,
      allowedProjectDirs,
      knownProjectDirs: allowedProjectDirs,
    });
    if (result?.ok) {
      const validatedDir = await resolveRegisteredSkillProjectDir(input?.projectDir, allowedProjectDirs);
      notifyMutated(validatedDir);
    }
    return result;
  });

  ipcMain.handle('skills:delete', async (event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const result = await deleteSkill({
      window: BrowserWindow.fromWebContents(event.sender),
      id: input?.id,
      skillPath: input?.skillPath ?? input?.path,
      enabled: input?.enabled,
      confirm: input?.confirm !== false,
      scope: input?.scope,
      projectDir: input?.projectDir,
      allowedProjectDirs,
    });
    if (result?.ok && !result?.cancelled) {
      const validatedDir = await resolveRegisteredSkillProjectDir(input?.projectDir, allowedProjectDirs);
      notifyMutated(validatedDir);
    }
    return result;
  });

  ipcMain.handle('skills:reveal', async (_event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    return revealSkill({
      id: input?.id,
      skillPath: input?.skillPath ?? input?.path,
      enabled: input?.enabled,
      scope: input?.scope,
      projectDir: input?.projectDir,
      allowedProjectDirs,
    });
  });

  ipcMain.handle('skills:openFolder', async (_event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    return openSkillsFolder({ scope: input?.scope, projectDir: input?.projectDir, allowedProjectDirs });
  });

  ipcMain.handle('skills:create', async (_event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const result = await createSkill({
      name: input?.name,
      id: input?.id,
      description: input?.description,
      instructions: input?.instructions,
      version: input?.version,
      scope: input?.scope,
      projectDir: input?.projectDir,
      providers: input?.providers,
      allowedProjectDirs,
    });
    if (result?.ok) {
      const validatedDir = await resolveRegisteredSkillProjectDir(input?.projectDir, allowedProjectDirs);
      notifyMutated(validatedDir);
    }
    return result;
  });

  ipcMain.handle('skills:readContent', async (_event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    return readSkillContent({
      id: input?.id,
      skillPath: input?.skillPath ?? input?.path,
      enabled: input?.enabled,
      scope: input?.scope,
      projectDir: input?.projectDir,
      allowedProjectDirs,
    });
  });

  ipcMain.handle('skills:readFile', async (_event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    return readSkillFile({
      id: input?.id,
      skillPath: input?.skillPath ?? input?.path,
      enabled: input?.enabled,
      relPath: input?.relPath,
      scope: input?.scope,
      projectDir: input?.projectDir,
      allowedProjectDirs,
    });
  });

  ipcMain.handle('skills:saveFile', async (_event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const result = await saveSkillFile({
      id: input?.id,
      skillPath: input?.skillPath ?? input?.path,
      enabled: input?.enabled,
      relPath: input?.relPath,
      content: input?.content,
      scope: input?.scope,
      projectDir: input?.projectDir,
      allowedProjectDirs,
    });
    if (result?.ok) {
      const validatedDir = await resolveRegisteredSkillProjectDir(input?.projectDir, allowedProjectDirs);
      notifyMutated(validatedDir);
    }
    return result;
  });

  ipcMain.handle('skills:previewUrl', async (_event, input) => previewSkillUrl({ url: input?.url }));

  ipcMain.handle('skills:importUrl', async (_event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const result = await importSkillFromUrl({
      url: input?.url,
      scope: input?.scope,
      projectDir: input?.projectDir,
      providers: input?.providers,
      selectedIds: input?.selectedIds,
      overwrite: input?.overwrite,
      allowedProjectDirs,
    });
    const mutated =
      Array.isArray(result?.results) &&
      result.results.some((entry) => entry.status === 'imported' || entry.status === 'replaced');
    if (mutated) {
      const validatedDir = await resolveRegisteredSkillProjectDir(input?.projectDir, allowedProjectDirs);
      notifyMutated(validatedDir);
    }
    return result;
  });

  ipcMain.handle('skills:copyToScope', async (_event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const result = await copySkillToScope({
      id: input?.id,
      skillPath: input?.skillPath ?? input?.path,
      enabled: input?.enabled,
      fromScope: input?.fromScope,
      toScope: input?.toScope,
      projectDir: input?.projectDir,
      providers: input?.providers,
      move: input?.move,
      overwrite: input?.overwrite,
      allowedProjectDirs,
    });
    if (result?.ok) {
      const validatedDir = await resolveRegisteredSkillProjectDir(input?.projectDir, allowedProjectDirs);
      notifyMutated(validatedDir);
    }
    return result;
  });

  ipcMain.handle('skills:exportZip', async (event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    return exportSkillZip({
      window: BrowserWindow.fromWebContents(event.sender),
      id: input?.id,
      skillPath: input?.skillPath ?? input?.path,
      enabled: input?.enabled,
      scope: input?.scope,
      projectDir: input?.projectDir,
      allowedProjectDirs,
    });
  });

  ipcMain.handle('skills:updateBundled', async (_event, input) => {
    const result = await updateBundledSkill({ id: input?.id });
    if (result?.ok) {
      notifyMutated();
    }
    return result;
  });

  ipcMain.handle('skills:resolveConflict', async (_event, input) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const result = await resolveSkillConflict({
      action: input?.action,
      id: input?.id,
      skillPath: input?.skillPath ?? input?.path,
      enabled: input?.enabled,
      scope: input?.scope,
      projectDir: input?.projectDir,
      otherPath: input?.otherPath,
      otherScope: input?.otherScope,
      provider: input?.provider,
      allowedProjectDirs,
    });
    if (input?.action === 'disable-shadowed' && result?.ok) {
      const validatedDir = await resolveRegisteredSkillProjectDir(input?.projectDir, allowedProjectDirs);
      notifyMutated(validatedDir);
    }
    return result;
  });

  ipcMain.handle('skills:pushToRemote', async (_event, input) => {
    if (typeof pushSkillToRemote !== 'function') {
      return { ok: false, error: 'Remote skill push is not available.' };
    }
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const bundle = await serializeSkillBundle({
      id: input?.id,
      skillPath: input?.skillPath ?? input?.path,
      enabled: input?.enabled,
      scope: input?.scope,
      projectDir: input?.projectDir,
      allowedProjectDirs,
    });
    if (!bundle?.ok) {
      return { ok: false, error: bundle?.error || 'Could not serialize skill.' };
    }
    return pushSkillToRemote(input?.machineId, {
      id: bundle.id,
      files: bundle.files,
      scope: input?.targetScope ?? 'user',
      projectDir: input?.targetProjectDir ?? null,
      providers: input?.providers,
      overwrite: input?.overwrite !== false,
    });
  });

  ipcMain.handle('skills:watch', async (event, input) => {
    const sender = event.sender;
    if (!sender || sender.isDestroyed()) return { ok: false };
    const senderId = sender.id;

    let entry = watchedSenders.get(senderId);
    if (!entry) {
      entry = { count: 0, projectDir: null, token: 0, order: 0 };
      watchedSenders.set(senderId, entry);
      if (!destroyHookedSenders.has(senderId)) {
        destroyHookedSenders.add(senderId);
        sender.once('destroyed', () => {
          destroyHookedSenders.delete(senderId);
          if (watchedSenders.delete(senderId)) {
            syncWatcherState();
          }
        });
      }
    }
    entry.count += 1;
    const token = ++entry.token;

    let validatedDir = null;
    if (typeof input?.projectDir === 'string' && input.projectDir.trim()) {
      const allowedProjectDirs = await registeredSkillProjectDirs();
      validatedDir = (await resolveRegisteredSkillProjectDir(input.projectDir, allowedProjectDirs)) ?? null;
    }

    if (sender.isDestroyed()) {
      watchedSenders.delete(senderId);
      syncWatcherState();
      return { ok: false };
    }

    const current = watchedSenders.get(senderId);
    if (!current || current.count <= 0) {
      syncWatcherState();
      return { ok: true, watching: false };
    }

    if (current.token === token) {
      current.projectDir = validatedDir;
      current.order = ++watchOrder;
    }
    syncWatcherState();
    return { ok: true, watching: true, projectDir: current.projectDir };
  });

  ipcMain.handle('skills:unwatch', async (event) => {
    const senderId = event.sender?.id;
    if (senderId !== undefined) {
      const entry = watchedSenders.get(senderId);
      if (entry) {
        entry.count -= 1;
        if (entry.count <= 0) {
          watchedSenders.delete(senderId);
        }
      }
    }
    syncWatcherState();
    return { ok: true, watching: watchedSenders.size > 0 };
  });

  // Host-side callbacks wired into `initRemoteControl`.
  const listSkillsForRemote = async ({ projectDir } = {}) => {
    await getBundledSkillsReady();
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const usageMap = await getSkillUsageMap();
    return listSkills({ projectDir, allowedProjectDirs, usageMap });
  };

  const setSkillEnabledForRemote = async (input = {}) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const result = await setSkillEnabled({
      ...input,
      skillPath: input?.skillPath ?? input?.path,
      allowedProjectDirs,
      knownProjectDirs: allowedProjectDirs,
    });
    if (result?.ok) {
      const validatedDir = await resolveRegisteredSkillProjectDir(input?.projectDir, allowedProjectDirs);
      notifyMutated(validatedDir);
      broadcastSkillsChanged();
    }
    return result;
  };

  const installSkillBundleForRemote = async (input = {}) => {
    const allowedProjectDirs = await registeredSkillProjectDirs();
    const result = await installSerializedSkillBundle({
      id: input?.id,
      files: input?.files,
      scope: input?.scope,
      projectDir: input?.projectDir,
      providers: input?.providers,
      overwrite: input?.overwrite,
      allowedProjectDirs,
    });
    if (result?.ok) {
      const validatedDir = await resolveRegisteredSkillProjectDir(input?.projectDir, allowedProjectDirs);
      notifyMutated(validatedDir);
      broadcastSkillsChanged();
    }
    return result;
  };

  return {
    listSkillsForRemote,
    setSkillEnabledForRemote,
    installSkillBundleForRemote,
    stopSkillsWatcher,
  };
}
