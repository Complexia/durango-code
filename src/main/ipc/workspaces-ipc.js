import { app, ipcMain, shell } from 'electron';
import path from 'node:path';
import { sendToAllWindows } from '../events.js';
import { bundledCliBinDir, bundledCliEntry, bundledCliVersion, ensureCliSignedIn, installBundledCliShims, readCliCredential } from '../bundled-cli.js';
import { compareSourceBranches, integrateSourceBranches, sourceActivity } from '../source-activity.js';
import { createSourceBranch, createSourceChange, sourceBranches, inspectSourceCheckout } from '../source-branches.js';
import { installGitCredentialHelper } from '../git-credential-helper.js';
import { cleanDurangoBinaryCache, cleanDurangoWorkspaceDebris, cleanDurangoWorkspaceSeed, createDurangoWorkspace, diffDurangoWorkspace, durangoWorkspaceStatus, durangoWorkspaceStatuses, findDurangoWorkspace, inspectDurangoWorkspaceCaches, inspectDurangoWorkspaceDebris, inspectDurangoWorkspaceProject, landDurangoWorkspace, listDurangoWorkspaces, listThreadDurangoWorkspaces, missingDurangoWorkspacesAsync, pruneDurangoWorkspaces, refreshDurangoWorkspaceSeed, removeDurangoWorkspace, resolveOpenableWorkspaceDir, serveDurangoWorkspace, stopDurangoWorkspaceServer, syncDurangoWorkspace } from '../durango-workspaces.js';

export function registerWorkspacesIpc({
  getDurangoWebUrl,
  readAccountSession,
  readPersistedStoreState,
}) {
  // --- Bundled durango-code CLI and Durango workspaces -----------------------------

  // Launchers for the CLI bundled with the app (src/main/bundled-cli.js), on PATH
  // for agents and the embedded terminal. Appended, so a globally installed CLI
  // still wins. On Linux /usr/bin/durango-code (the app itself) comes first; it
  // runs this same bundled CLI (src/main/run-cli-from-argv.js). The shell PATH
  // sync merges the user's shell PATH in front of whatever process.env.PATH
  // holds, which keeps this directory last either way.
  let bundledCliBinDirPromise = null;
  const installBundledCli = () => {
    bundledCliBinDirPromise ??= installBundledCliShims()
      .then((binDir) => {
        if (binDir) {
          const entries = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
          if (!entries.includes(binDir)) process.env.PATH = [...entries, binDir].join(path.delimiter);
        }
        return binDir;
      })
      .catch((error) => {
        console.error('Could not install the bundled durango-code CLI', error);
        return null;
      });
    return bundledCliBinDirPromise;
  };

  // `git pull` / `git push` to Durango Source from any terminal answer with the
  // CLI's sign-in (src/main/git-credential-helper.js), so the CLI is signed in
  // along with the app rather than on first use. Packaged builds only: a dev
  // build's Electron lives in a checkout that can disappear.
  const installDurangoGitCredentials = async () => {
    if (!app.isPackaged) return;
    await installGitCredentialHelper({ binDir: bundledCliBinDir() }).catch((error) =>
      console.error('Could not register the Durango Source git credential helper', error)
    );
    await signInBundledCli();
  };

  const signInBundledCli = async () => {
    await installBundledCli();
    return ensureCliSignedIn({ readSession: () => readAccountSession(), origin: getDurangoWebUrl().toString() }).catch((error) => ({
      ok: false,
      signedIn: false,
      error: error?.message || String(error),
    }));
  };

  const isPathInput = (value) => typeof value === 'string' && value.length > 0 && value.length < 4096 && path.isAbsolute(value);
  const isWorkspaceNameInput = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(value);

  ipcMain.handle('durangoCli:status', async () => {
    const binDir = await installBundledCli();
    const credential = await readCliCredential().catch(() => null);
    return {
      available: Boolean(bundledCliEntry()),
      version: bundledCliVersion(),
      binDir,
      signedIn: Boolean(credential),
      credentialSource: credential?.source ?? null,
      user: credential?.user ?? null,
    };
  });

  ipcMain.handle('durangoCli:signIn', () => signInBundledCli());

  ipcMain.handle('durangoWorkspace:inspect', async (_event, input) => {
    if (!isPathInput(input?.projectPath)) return { ok: false, eligible: false, error: 'Missing project path.' };
    try {
      return await inspectDurangoWorkspaceProject(input.projectPath);
    } catch (error) {
      return { ok: false, eligible: false, error: error?.message || String(error) };
    }
  });

  const sourceAction = (action, signIn = true) => async (_event, input) => {
    if (!isPathInput(input?.projectPath)) return { ok: false, error: 'Missing project path.' };
    try {
      // Sign-in waits for the launcher on fresh installs and upgrades.
      // Checkout inspection can probe the CLI even when fully offline.
      if (signIn) await signInBundledCli();
      else await installBundledCli();
      return await action(input);
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  };

  ipcMain.handle('durangoWorkspace:sourceCheckout', sourceAction(inspectSourceCheckout, false));
  ipcMain.handle('durangoWorkspace:sourceBranches', sourceAction(sourceBranches));
  ipcMain.handle('durangoWorkspace:sourceActivity', sourceAction(sourceActivity));
  ipcMain.handle('durangoWorkspace:compareBranches', sourceAction(compareSourceBranches));
  ipcMain.handle('durangoWorkspace:integrateBranches', sourceAction(integrateSourceBranches));
  ipcMain.handle('durangoWorkspace:createBranch', sourceAction(createSourceBranch));
  ipcMain.handle('durangoWorkspace:createChange', sourceAction(createSourceChange));

  ipcMain.handle('durangoWorkspace:find', async (_event, input) => {
    if (!isPathInput(input?.projectPath) || !isWorkspaceNameInput(input?.name)) {
      return { ok: false, error: 'Missing project path or workspace name.' };
    }
    try {
      return await findDurangoWorkspace({ projectPath: input.projectPath, name: input.name });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:create', async (_event, input) => {
    if (!isPathInput(input?.projectPath) || !isWorkspaceNameInput(input?.name)) {
      return { ok: false, error: 'Missing project path or workspace name.' };
    }
    try {
      await installBundledCli();
      // `ws new` starts from the target on Durango Source, and the agent will open its
      // change from here, so make sure the CLI is signed in first (best effort).
      const cliSignIn = await signInBundledCli();
      const result = await createDurangoWorkspace({
        projectPath: input.projectPath,
        name: input.name,
        targetBranch: input.targetBranch,
        expectedRepoId: input.expectedRepoId,
        defaultTarget: input.defaultTarget === true,
        threadId: typeof input.threadId === 'string' ? input.threadId : undefined,
      });
      return { ...result, cliSignedIn: cliSignIn.signedIn === true };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:remove', async (_event, input) => {
    if (!isWorkspaceNameInput(input?.name) || (input?.repo !== undefined && !isPathInput(input.repo))) {
      return { ok: false, error: 'Missing workspace name.' };
    }
    try {
      return await removeDurangoWorkspace({
        name: input.name,
        repo: input.repo,
        path: isPathInput(input?.path) ? input.path : undefined,
        force: input.force === true,
        stopServer: isPathInput(input?.path),
        expectedPath: isPathInput(input?.expectedPath) ? input.expectedPath : undefined,
        expectedCreatedAt: typeof input?.expectedCreatedAt === 'string' ? input.expectedCreatedAt : undefined,
        expectedFingerprint: typeof input?.expectedFingerprint === 'string' ? input.expectedFingerprint : undefined,
      });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:status', async (_event, input) => {
    if (!isPathInput(input?.path)) return { ok: false, error: 'Missing workspace path.' };
    try {
      return await durangoWorkspaceStatus({
        path: input.path,
        name: typeof input.name === 'string' ? input.name : undefined,
        repo: typeof input.repo === 'string' ? input.repo : undefined,
        remote: input.remote === true,
      });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:statuses', async (_event, input) => {
    const list = Array.isArray(input?.workspaces) ? input.workspaces.slice(0, 1000) : [];
    const valid = list.filter((item) => item && typeof item.id === 'string' && isPathInput(item.path));
    try {
      return await durangoWorkspaceStatuses(valid);
    } catch (error) {
      return { ok: false, statuses: {}, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:prune', async (_event, input) => {
    const paths = (value) => (Array.isArray(value) ? value.filter(isPathInput).slice(0, 500) : []);
    try {
      await installBundledCli();
      return await pruneDurangoWorkspaces({
        keep: paths(input?.keep),
        only: paths(input?.only),
        dryRun: input?.dryRun === true,
        idleDays: typeof input?.idleDays === 'number' ? input.idleDays : undefined,
        checkMain: input?.checkMain === true,
      });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  const trustedDurangoProjectPaths = async () => {
    const persisted = await readPersistedStoreState().catch(() => null);
    return Array.isArray(persisted?.projects)
      ? persisted.projects.map((project) => project?.path).filter(isPathInput).slice(0, 500)
      : [];
  };

  ipcMain.handle('durangoWorkspace:debris', async () => {
    try {
      return await inspectDurangoWorkspaceDebris({ trustedProjectPaths: await trustedDurangoProjectPaths() });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:cleanDebris', async (_event, input) => {
    if (!isPathInput(input?.targetPath)) return { ok: false, error: 'Missing debris path.' };
    try {
      return await cleanDurangoWorkspaceDebris({
        targetPath: input.targetPath,
        trustedProjectPaths: await trustedDurangoProjectPaths(),
      });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:diff', async (_event, input) => {
    if (!isPathInput(input?.path)) return { ok: false, error: 'Missing workspace path.' };
    try {
      return await diffDurangoWorkspace({ path: input.path });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:missing', async (_event, input) => {
    const paths = Array.isArray(input?.paths) ? input.paths.filter(isPathInput).slice(0, 500) : [];
    return missingDurangoWorkspacesAsync(paths);
  });

  ipcMain.handle('durangoWorkspace:land', async (_event, input) => {
    if (!isPathInput(input?.path)) return { ok: false, error: 'Missing workspace path.' };
    const cliSignIn = await signInBundledCli();
    if (!cliSignIn.signedIn) return { ok: false, error: cliSignIn.error ?? 'Sign in to Durango Code first.' };
    return landDurangoWorkspace({ path: input.path, targetBranch: input.targetBranch, changeId: input.changeId });
  });

  ipcMain.handle('durangoWorkspace:serve', async (_event, input) => {
    if (!isPathInput(input?.path) || !isWorkspaceNameInput(input?.name)) {
      return { ok: false, error: 'Missing workspace path or name.' };
    }
    await installBundledCli();
    return serveDurangoWorkspace({
      path: input.path,
      name: input.name,
      repo: isPathInput(input.repo) ? input.repo : undefined,
      onExit: ({ code, error }) =>
        sendToAllWindows('durangoWorkspace:serverExited', { path: input.path, code, error }),
    });
  });

  ipcMain.handle('durangoWorkspace:stopServer', async (_event, input) => {
    if (!isPathInput(input?.path) || !isWorkspaceNameInput(input?.name)) {
      return { ok: false, error: 'Missing workspace path or name.' };
    }
    return stopDurangoWorkspaceServer({
      path: input.path,
      name: input.name,
      repo: isPathInput(input.repo) ? input.repo : undefined,
    });
  });

  ipcMain.handle('durangoWorkspace:list', async (_event, input) => {
    try {
      return await listDurangoWorkspaces({ includeSizes: input?.includeSizes === true });
    } catch (error) {
      return { ok: false, workspaces: [], error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:listForThread', async (_event, input) => {
    if (typeof input?.threadId !== 'string' || !input.threadId.trim()) {
      return { ok: true, workspaces: [] };
    }
    try {
      return listThreadDurangoWorkspaces({
        threadId: input.threadId.trim(),
        projectPath: isPathInput(input?.projectPath) ? input.projectPath : undefined,
      });
    } catch (error) {
      return { ok: false, workspaces: [], error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:sync', async (_event, input) => {
    if (!isWorkspaceNameInput(input?.name)) {
      return { ok: false, error: 'Missing workspace name.' };
    }
    try {
      await installBundledCli();
      return await syncDurangoWorkspace({
        targetBranch: input.targetBranch,
        path: isPathInput(input?.path) ? input.path : undefined,
        name: input.name,
        repo: isPathInput(input?.repo) ? input.repo : undefined,
      });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:openFolder', async (_event, input) => {
    if (!isPathInput(input?.path)) return { ok: false, error: 'Missing workspace path.' };
    try {
      const resolved = resolveOpenableWorkspaceDir(input.path);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const error = await shell.openPath(resolved.path);
      return error ? { ok: false, error } : { ok: true };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:inspectCaches', async (_event, input) => {
    try {
      return await inspectDurangoWorkspaceCaches({ includeSizes: input?.includeSizes !== false });
    } catch (error) {
      return { ok: false, seeds: [], binaryCache: null, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:refreshSeed', async (_event, input) => {
    if (!isPathInput(input?.repoPath)) return { ok: false, error: 'Missing repository path.' };
    try {
      await installBundledCli();
      return await refreshDurangoWorkspaceSeed({
        repoPath: input.repoPath,
        trustedProjectPaths: await trustedDurangoProjectPaths(),
      });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:cleanSeed', async (_event, input) => {
    const repoPath = isPathInput(input?.repoPath) ? input.repoPath : undefined;
    const seedDir = isPathInput(input?.seedDir) ? input.seedDir : undefined;
    if (!repoPath && !seedDir) return { ok: false, error: 'Missing repository or seed directory.' };
    try {
      if (repoPath) await installBundledCli();
      return await cleanDurangoWorkspaceSeed({ repoPath, seedDir });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle('durangoWorkspace:cleanBinaryCache', async () => {
    try {
      return await cleanDurangoBinaryCache();
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });


  return {
    installBundledCli,
    installDurangoGitCredentials,
    isPathInput,
    signInBundledCli,
    trustedDurangoProjectPaths,
  };
}
