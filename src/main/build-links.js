import { lstat, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { chooseCheckoutDir, CLONE_TIMEOUT_MS, sourceCheckoutRoot } from './source-checkout.js';

const isProjectId = (id) => typeof id === 'string' && /^project_[a-z0-9]{20}$/.test(id);

// Reject URL normalization, encoded separators, credentials, ports, query,
// fragment, extra arguments and paths. Only a Build ID crosses the boundary.
export const buildOpenLinkId = (raw, protocol) => {
  const prefix = protocol + '://build/';
  if (typeof raw !== 'string' || !raw.startsWith(prefix)) return null;
  const id = raw.slice(prefix.length);
  return isProjectId(id) ? id : null;
};

// A link that launched the app waits for hydration. A renderer may only answer
// its own pending request, once. A later URL never changes an open dialog.
export const createBuildOpenLinks = ({ protocol, getWindow }) => {
  let pending = null;
  let offered = null;
  return {
    hasPending: () => Boolean(pending),
    handle(raw) {
      const id = buildOpenLinkId(raw, protocol);
      if (!id) return false;
      if (offered?.sender.isDestroyed()) offered.lost();
      if (offered?.projectId === id) return true;
      pending = id;
      const window = getWindow();
      if (window && !window.isDestroyed()) {
        window.webContents.send('build:openRequest');
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      }
      return true;
    },
    async take(sender, readUser) {
      if (!pending || offered || sender.isDestroyed()) return null;
      const projectId = pending;
      const controller = new AbortController();
      const onNavigation = (details, _url, sameDocument, mainFrame) => {
        if ((details?.isMainFrame ?? mainFrame) && !(details?.isSameDocument ?? sameDocument)) lost();
      };
      const dispose = () => {
        sender.removeListener('did-start-navigation', onNavigation);
        sender.removeListener('render-process-gone', lost);
        sender.removeListener('destroyed', lost);
      };
      const lost = () => {
        dispose();
        if (offered === request) {
          // A restarted renderer may show a new dialog. Already confirmed
          // work is cancelled, never replayed or allowed to consume a new URL.
          pending ??= projectId;
          offered = null;
        }
        controller.abort();
      };
      // Reserve the link and watch the document before the first await.
      // The WebContents itself survives reloads and renderer crashes.
      const request = { sender, projectId, userId: null, ready: false, lost, dispose, signal: controller.signal };
      offered = request;
      pending = null;
      sender.on('did-start-navigation', onNavigation);
      sender.once('render-process-gone', lost);
      sender.once('destroyed', lost);
      try {
        request.userId = await readUser();
      } catch {
        lost();
        return null;
      }
      if (offered !== request) return null;
      if (sender.isDestroyed()) {
        lost();
        return null;
      }
      request.ready = true;
      return projectId;
    },
    answer(sender, projectId, accepted) {
      if (!offered?.ready || offered.sender !== sender || offered.projectId !== projectId) return null;
      const request = offered;
      offered = null;
      if (accepted !== true || sender.isDestroyed()) {
        request.dispose();
        return null;
      }
      // The IPC handler releases the document listeners in its finally block.
      return request;
    },
  };
};

class BuildOpenError extends Error {}
const fail = (message) => { throw new BuildOpenError(message); };

const contents = async (dir) => {
  try {
    const entry = await lstat(dir);
    if (!entry.isDirectory() || entry.isSymbolicLink()) fail('Choose a regular project folder to open in Code.');
    return (await readdir(dir)).length;
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
};

// Use the bundled CLI's Build checkout. It authenticates both status and clone,
// records the repository link and leaves environment files in the vault.
// Never embed a URL, branch, shell string or directory supplied by a deep link.
export const openBuildProject = async ({
  projectId, userId, readUser, prepareCli, readCliUser, runCli, findProject, readRepoId,
  root = sourceCheckoutRoot, signal,
}) => {
  try {
    if (!isProjectId(projectId)) fail('Open this project again from Durango Build.');
    const checkActive = () => {
      if (signal?.aborted) fail('Opening the project was cancelled.');
    };
    const checkUser = async (withCli = true) => {
      checkActive();
      if (!userId || (await readUser()) !== userId) fail('Sign in to Durango Code and reopen the project from Build.');
      checkActive();
      if (withCli && (await readCliUser()) !== userId) {
        fail('Use the same Durango account in Code and the CLI, then reopen the project from Build.');
      }
      checkActive();
    };
    await checkUser(false);
    checkActive();
    if (!(await prepareCli())) fail('Sign in to the Durango Code CLI and reopen this project from Build.');
    await checkUser();
    checkActive();
    const status = await runCli(['build', 'status', projectId, '--json'], { signal });
    checkActive();
    const project = status?.json?.project;
    const repo = project?.repo;
    if (status?.code !== 0 || !status.json?.ok || project?.id !== projectId ||
      typeof repo?.id !== 'string' || !/^[a-z0-9]{20}$/.test(repo.id) ||
      typeof repo.cloneUrl !== 'string' ||
      !/^https:\/\/git\.(?:durango\.sh|orioncode\.xyz)\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.git$/.test(repo.cloneUrl)) {
      fail('Couldn’t access this Build repository. Check your account and project access.');
    }
    await checkUser();
    const existing = await findProject(repo.id);
    checkActive();
    const parent = root();
    if (!path.isAbsolute(parent)) fail('Choose an absolute checkout folder in Code.');
    if (!existing) await mkdir(parent, { recursive: true });
    const dir = existing?.path || await chooseCheckoutDir(parent, { repoId: repo.id, name: repo.name }, readRepoId);
    if (!path.isAbsolute(dir)) fail('Choose an absolute project folder in Code.');
    const reused = Boolean(await contents(dir));
    if (!reused) {
      if (existing) fail('The existing repository folder is missing. Check it before opening the project.');
      await checkUser();
      checkActive();
      const result = await runCli(['build', 'clone', projectId, dir, '--json'], {
        cwd: parent, timeout: CLONE_TIMEOUT_MS, signal,
      });
      checkActive();
      const clone = result?.json;
      if (result?.code !== 0 || !clone?.ok || clone.project?.id !== projectId || clone.repoId !== repo.id ||
          typeof clone.path !== 'string' || path.resolve(clone.path) !== path.resolve(dir) || !(await contents(dir))) {
        fail('Code couldn’t verify the clone. Check your project access and local checkout folder.');
      }
    }
    checkActive();
    // Git config also finds a parent repository from a nested folder. Only
    // accept the checkout root or an actual linked worktree.
    const metadata = await lstat(path.join(dir, '.git'));
    if ((!metadata.isDirectory() && !metadata.isFile()) || (await readRepoId(dir)) !== repo.id) {
      fail('That folder belongs to a different repository. Open the correct folder in Code.');
    }
    await checkUser();
    checkActive();
    return { ok: true, projectId, path: dir, name: path.basename(dir), reused };
  } catch (error) {
    // CLI failures can include paths, private project data or credentials.
    return { ok: false, error: error instanceof BuildOpenError ? error.message : 'Couldn’t open the Build project. Check your connection, sign-in and checkout folder.' };
  }
};
