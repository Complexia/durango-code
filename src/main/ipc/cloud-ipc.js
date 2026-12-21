import { ipcMain, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { clearCloudRepoLink, createCloudRepo, deployApp, findOwnedCloudRepo, getAppState, getCloudGitConnection, getCloudRepoLink, getCloudState, publishRepo, pullRepo, pushRepo, setCloudRepoLink } from '../../cloud-sync.js';
import { commandSucceeds, getCurrentGitBranch, getGitRoot, getGitStateForPath, readGitStatusEntries } from '../git-utils.js';
import { execFileAsync } from '../shell-env.js';
import { externalWebUrl, openExternalWebUrl } from '../linked-navigation.js';
import { configureOrionSourceControl, ensureBaselineGitignore, ensureDurangoTomlCommitted, ensureGitRepository, ensureStarterDurangoToml, inspectSourceControl, isEquivalentOrionGitRemote, isOrionRepoRemoteUrl, canReuseLinkedCloudRepo, parseNamedGitRefs, planGithubRefImport, pushSourceControl, runAuthenticatedGit, sanitizeRepositoryName, shouldReconcileDefaultBranch, shouldMirrorGithubLocally, switchSourceControlToOrion } from '../source-control.js';

export function registerCloudIpc({
  getDurangoWebUrl,
  readRepositorySession,
  pushBranchToSourceControl,
}) {
  // --- Orion Cloud repositories -------------------------------------------------

  const cloudErrorMessage = (error) => {
    if (error?.status === 401) return 'Durango Cloud repository access was revoked or expired. Sign in again to authorize this device.';
    if (error?.status === 403) return error?.data?.error || 'Your Durango Cloud token does not have permission for this operation. Check Settings > Access tokens.';
    if (error?.status === 404) {
      // A real "repo not found" comes back as JSON from the git API; a bare 404
      // (HTML page) means this Durango deployment doesn't have the API at all.
      return error?.data?.error
        ? 'Cloud repository not found. It may have been deleted.'
        : `Durango Cloud at ${getDurangoWebUrl().host} does not support repositories yet. Deploy the latest Durango, or point DURANGO_URL at a server that has it.`;
    }
    if (error?.message?.includes('fetch failed')) return 'Could not reach Durango Cloud.';
    return error?.stderr?.toString().trim() || error?.message || String(error);
  };

  const cloudGitApiRequest = async (apiPath, { method = 'GET', body, signal } = {}) => {
    const session = await readRepositorySession();
    if (!session?.token) {
      const error = new Error('Sign in to your Durango account first.');
      error.needsAuth = true;
      throw error;
    }
    const response = await fetch(new URL(apiPath, getDurangoWebUrl()), {
      method,
      signal,
      headers: {
        authorization: `Bearer ${session.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let data = {};
    try {
      data = await response.json();
    } catch {}
    if (!response.ok) {
      const error = new Error(data?.error || `Durango Cloud request failed (${response.status}).`);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  };

  const expectedOrionGitRemote = (gitHttpUrl, repoId) =>
    `${String(gitHttpUrl ?? '').replace(/\/+$/, '')}/r/${encodeURIComponent(repoId)}.git`;

  // Local git config is mutable and can arrive with an untrusted repository.
  // Resolve the authoritative endpoint through Orion Cloud and compare the
  // complete remote before placing the session token in Git's environment.
  const verifyOrionGitRemote = async ({ gitRoot, token, signal }) => {
    const link = await getCloudRepoLink(gitRoot);
    if (!link?.repoId) throw new Error('This repository is not linked to Durango Cloud.');
    const [{ stdout }, { stdout: pushUrls }, connection] = await Promise.all([
      execFileAsync('git', ['-C', gitRoot, 'remote', 'get-url', 'origin']),
      execFileAsync('git', ['-C', gitRoot, 'remote', 'get-url', '--push', '--all', 'origin']),
      getCloudGitConnection({ baseUrl: getDurangoWebUrl(), token, signal }),
    ]);
    const actual = stdout.trim().replace(/\/+$/, '');
    const expected = expectedOrionGitRemote(connection?.gitHttpUrl, link.repoId);
    // Git permits separate (and multiple) push destinations, including URL
    // rewrites. Validate the effective destinations before supplying a token.
    const pushDestinations = pushUrls.trim().split('\n').map((url) => url.trim().replace(/\/+$/, ''));
    // Existing clones may point at a legacy alias of the advertised git host
    // (git.orioncode.xyz vs git.durango.sh); both are the same service.
    if (!connection?.gitHttpUrl || !isEquivalentOrionGitRemote(actual, expected) || !isOrionRepoRemoteUrl(actual, link.repoId)
      || pushDestinations.length !== 1 || !isEquivalentOrionGitRemote(pushDestinations[0], expected)) {
      throw new Error(
        'The origin remote does not match this repository’s authenticated Durango Cloud endpoint.'
      );
    }
    return expected;
  };

  const runVerifiedOrionGit = async ({ gitRoot, token, args, signal, timeout, maxBuffer }) => {
    await verifyOrionGitRemote({ gitRoot, token, signal });
    return await runAuthenticatedGit({ gitRoot, token, args, signal, timeout, maxBuffer });
  };

  const readPersistedGithubMirrorDelivery = async (gitRoot) => {
    try {
      const { stdout } = await execFileAsync('git', [
        '-C', gitRoot, 'config', '--local', '--get', 'orion.githubMirrorDelivery',
      ]);
      return ['cloud', 'desktop'].includes(stdout.trim()) ? stdout.trim() : null;
    } catch {
      return null;
    }
  };

  const persistGithubMirrorDelivery = async (gitRoot, mirror) => {
    const delivery = shouldMirrorGithubLocally(mirror) ? 'desktop' : 'cloud';
    await execFileAsync('git', [
      '-C', gitRoot, 'config', '--local', 'orion.githubMirrorDelivery', delivery,
    ]);
    return delivery;
  };

  const mirrorFromCloudResponse = (data) =>
    data?.mirror ?? data?.githubMirror ?? (data?.delivery && data?.status ? data : null);

  // Orion Cloud owns the downstream GitHub push once its mirror is active. A
  // missing/legacy endpoint and an installation that still needs authorization
  // deliberately preserve Desktop's existing best-effort mirror.
  const resolveGithubMirrorDelivery = async (gitRoot, { signal } = {}) => {
    const link = await getCloudRepoLink(gitRoot);
    if (!link?.repoId) return { mirrorGithub: true, mirror: null };
    const persistedDelivery = await readPersistedGithubMirrorDelivery(gitRoot);
    try {
      const data = await cloudGitApiRequest(
        `/api/git/repos/${encodeURIComponent(link.repoId)}/github-mirror`,
        { signal }
      );
      const mirror = mirrorFromCloudResponse(data);
      const delivery = await persistGithubMirrorDelivery(gitRoot, mirror);
      return { mirrorGithub: delivery === 'desktop', mirror };
    } catch (error) {
      const legacyFallback = error?.status === 404 && persistedDelivery !== 'cloud';
      if (!legacyFallback) {
        console.warn('Could not resolve Orion Cloud GitHub mirror delivery; skipping Desktop mirror:', error);
      }
      return { mirrorGithub: legacyFallback, mirror: null };
    }
  };

  const pushOrionSourceControl = async ({ gitRoot, branch, token, signal }) => {
    // Background workspace sync also reaches this path with an account token.
    // Resolve repository credentials here so every caller uses durable access.
    token = (await readRepositorySession()).token;
    await verifyOrionGitRemote({ gitRoot, token, signal });
    const delivery = await resolveGithubMirrorDelivery(gitRoot, { signal });
    const pushed = await pushSourceControl({
      gitRoot,
      branch,
      token,
      signal,
      mirrorGithub: delivery.mirrorGithub,
    });
    return { ...pushed, mirror: delivery.mirror };
  };

  const sanitizeCloudRepoName = (value) =>
    String(value ?? '')
      .trim()
      .replace(/\.git$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[-.]+/, '')
      .slice(0, 100);

  const cloudRepoWebUrl = (repoId) => new URL(`/repos/${repoId}`, getDurangoWebUrl()).toString();

  const ensureInitialSourceControlCommit = async (gitRoot, session) => {
    const hasHead = await commandSucceeds('git', ['-C', gitRoot, 'rev-parse', '--verify', 'HEAD']);
    if (hasHead) return false;

    await ensureBaselineGitignore(gitRoot);
    await ensureStarterDurangoToml(gitRoot);
    const readConfig = async (key) => {
      try {
        const { stdout } = await execFileAsync('git', ['-C', gitRoot, 'config', '--get', key]);
        return stdout.trim();
      } catch {
        return '';
      }
    };
    if (!(await readConfig('user.name'))) {
      await execFileAsync('git', [
        '-C',
        gitRoot,
        'config',
        '--local',
        'user.name',
        String(session?.user?.name || 'Durango Code User'),
      ]);
    }
    if (!(await readConfig('user.email'))) {
      await execFileAsync('git', [
        '-C',
        gitRoot,
        'config',
        '--local',
        'user.email',
        String(session?.user?.email || 'orion@users.noreply.orioncode.xyz'),
      ]);
    }
    await execFileAsync('git', ['-C', gitRoot, 'add', '-A']);
    await execFileAsync('git', ['-C', gitRoot, 'commit', '-m', 'Initial commit']);
    return true;
  };

  const clearGithubImportTagRefs = async (gitRoot) => {
    let refs = [];
    try {
      const { stdout } = await execFileAsync('git', [
        '-C',
        gitRoot,
        'for-each-ref',
        '--format=%(refname)',
        'refs/orion-import/github-tags',
      ]);
      refs = stdout.split('\n').map((ref) => ref.trim()).filter(Boolean);
    } catch {
      return;
    }
    await Promise.allSettled(
      refs.map((ref) => execFileAsync('git', ['-C', gitRoot, 'update-ref', '-d', ref]))
    );
  };

  const readLocalNamedRefs = async (gitRoot, namespace, name) => {
    const { stdout } = await execFileAsync('git', [
      '-C', gitRoot, 'for-each-ref', '--format=%(refname)\t%(objectname)', namespace,
    ]);
    return parseNamedGitRefs({ stdout, namespace, field: name });
  };

  const createAvailableEmptyCloudRepo = async ({ gitRoot, name, defaultBranch, token }) => {
    const previousLink = await getCloudRepoLink(gitRoot);
    if (previousLink?.repoId) {
      const existing = await cloudGitApiRequest(
        `/api/git/repos/${encodeURIComponent(previousLink.repoId)}`
      );
      if (canReuseLinkedCloudRepo({ repo: existing?.repo, expectedName: name })) {
        return { repo: existing.repo, previousLink, created: false };
      }
    }

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const candidate = attempt === 0 ? name : `${name}-orion${attempt === 1 ? '' : `-${attempt}`}`;
      try {
        const repo = await createCloudRepo({
          gitRoot,
          name: candidate,
          defaultBranch,
          baseUrl: getDurangoWebUrl(),
          token,
        });
        return { repo, previousLink, created: true };
      } catch (error) {
        if (error?.status !== 409) throw error;
      }
    }
    throw new Error('Could not choose an available Durango Cloud repository name.');
  };

  const restoreCloudRepoLink = async (gitRoot, previousLink) => {
    if (previousLink?.repoId) await setCloudRepoLink(gitRoot, previousLink);
    else await clearCloudRepoLink(gitRoot);
  };

  const convertGithubSourceControl = async ({ projectPath, state, session }) => {
    const gitRoot = state.gitRoot;
    const current = await getCurrentGitBranch(gitRoot);
    if (!current) {
      throw new Error('Cannot switch source control from a detached HEAD. Check out a branch first.');
    }
    await ensureInitialSourceControlCommit(gitRoot, session);

    const [localBranches, localTags] = await Promise.all([
      readLocalNamedRefs(gitRoot, 'refs/heads', 'branch'),
      readLocalNamedRefs(gitRoot, 'refs/tags', 'tag'),
    ]);
    let githubDefaultBranch = current;
    try {
      await execFileAsync(
        'git',
        [
          '-C', gitRoot, 'fetch', '--prune', 'origin',
          '+refs/heads/*:refs/remotes/origin/*',
          '+refs/tags/*:refs/orion-import/github-tags/*',
        ],
        { timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }
      );
      const { stdout: remoteHead } = await execFileAsync(
        'git',
        ['-C', gitRoot, 'ls-remote', '--symref', 'origin', 'HEAD'],
        { timeout: 15_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }
      );
      githubDefaultBranch =
        remoteHead.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m)?.[1]?.trim() || current;
    } catch {
      throw new Error(
        'The GitHub remote could not be refreshed completely. Durango Code left the repository on GitHub.'
      );
    }

    const [githubBranches, githubTags] = await Promise.all([
      readLocalNamedRefs(gitRoot, 'refs/remotes/origin', 'branch'),
      readLocalNamedRefs(gitRoot, 'refs/orion-import/github-tags', 'tag'),
    ]);
    const filteredGithubBranches = githubBranches.filter(({ branch }) => branch !== 'HEAD');
    const { targetBranches, targetTags, branchPreservations, tagPreservations } =
      planGithubRefImport({
        localBranches,
        githubBranches: filteredGithubBranches,
        localTags,
        githubTags,
      });

    const repoName = sanitizeRepositoryName(state.origin.repo || path.basename(gitRoot));
    const provisioned = await createAvailableEmptyCloudRepo({
      gitRoot,
      name: repoName,
      defaultBranch: githubDefaultBranch,
      token: session.token,
    });
    const connection = await getCloudGitConnection({
      baseUrl: getDurangoWebUrl(), token: session.token,
    });
    const cloneUrl = expectedOrionGitRemote(connection?.gitHttpUrl, provisioned.repo.id);
    if (!connection?.gitHttpUrl || !isOrionRepoRemoteUrl(cloneUrl, provisioned.repo.id)) {
      await restoreCloudRepoLink(gitRoot, provisioned.previousLink);
      await clearGithubImportTagRefs(gitRoot);
      throw new Error('Durango Cloud did not return a valid Git repository endpoint.');
    }

    const refspecs = [
      ...[...targetBranches].map(([branch, oid]) => `${oid}:refs/heads/${branch}`),
      ...[...targetTags].map(([tag, oid]) => `${oid}:refs/tags/${tag}`),
    ];
    try {
      if (refspecs.length > 0) {
        await runAuthenticatedGit({
          gitRoot,
          token: session.token,
          args: ['push', '--atomic', cloneUrl, ...refspecs],
        });
      }
      if (shouldReconcileDefaultBranch({
        repo: provisioned.repo,
        authoritativeDefaultBranch: githubDefaultBranch,
      })) {
        const updated = await cloudGitApiRequest(
          `/api/git/repos/${encodeURIComponent(provisioned.repo.id)}`,
          { method: 'PATCH', body: { defaultBranch: githubDefaultBranch } }
        );
        provisioned.repo = updated.repo;
      }
    } catch (error) {
      await restoreCloudRepoLink(gitRoot, provisioned.previousLink);
      await clearGithubImportTagRefs(gitRoot);
      throw error;
    }

    const currentPreservation = branchPreservations.find((entry) => entry.original === current);
    const previousGithubUrl = state.remotes.find((remote) => remote.name === 'github')?.url ?? null;
    let localRefsChanged = false;
    let remotesMayHaveChanged = false;
    try {
      if (currentPreservation) {
        await execFileAsync('git', ['-C', gitRoot, 'branch', '-m', currentPreservation.preserved]);
        localRefsChanged = true;
        await execFileAsync('git', [
          '-C', gitRoot, 'update-ref', `refs/heads/${currentPreservation.original}`,
          currentPreservation.githubOid,
        ]);
      }
      for (const entry of branchPreservations) {
        if (entry === currentPreservation) continue;
        await execFileAsync('git', [
          '-C', gitRoot, 'update-ref', `refs/heads/${entry.preserved}`, entry.localOid,
        ]);
        localRefsChanged = true;
        await execFileAsync('git', [
          '-C', gitRoot, 'update-ref', `refs/heads/${entry.original}`, entry.githubOid,
        ]);
      }
      for (const entry of tagPreservations) {
        await execFileAsync('git', [
          '-C', gitRoot, 'update-ref', `refs/tags/${entry.preserved}`, entry.localOid,
        ]);
        localRefsChanged = true;
        await execFileAsync('git', [
          '-C', gitRoot, 'update-ref', `refs/tags/${entry.original}`, entry.githubOid,
        ]);
      }

      remotesMayHaveChanged = true;
      await configureOrionSourceControl({
        gitRoot,
        orionUrl: cloneUrl,
        repoId: provisioned.repo.id,
        repoName: provisioned.repo.name,
        orionHosts: [new URL(connection.gitHttpUrl).hostname],
      });
      for (const [branch, oid] of targetBranches) {
        await execFileAsync('git', ['-C', gitRoot, 'update-ref', `refs/remotes/origin/${branch}`, oid]);
      }
      for (const { branch, oid } of filteredGithubBranches) {
        await execFileAsync('git', ['-C', gitRoot, 'update-ref', `refs/remotes/github/${branch}`, oid]);
      }
      const activeBranch = currentPreservation?.preserved ?? current;
      await execFileAsync('git', ['-C', gitRoot, 'config', '--local', `branch.${activeBranch}.remote`, 'origin']);
      await execFileAsync('git', [
        '-C', gitRoot, 'config', '--local', `branch.${activeBranch}.merge`, `refs/heads/${activeBranch}`,
      ]);
    } catch (error) {
      if (remotesMayHaveChanged) {
        await execFileAsync('git', ['-C', gitRoot, 'remote', 'set-url', 'origin', state.originUrl]).catch(() => {});
        if (previousGithubUrl) {
          const hasGithubRemote = await execFileAsync('git', ['-C', gitRoot, 'remote', 'get-url', 'github'])
            .then(() => true, () => false);
          await execFileAsync('git', [
            '-C', gitRoot, 'remote', hasGithubRemote ? 'set-url' : 'add', 'github', previousGithubUrl,
          ]).catch(() => {});
        } else {
          await execFileAsync('git', ['-C', gitRoot, 'remote', 'remove', 'github']).catch(() => {});
        }
        for (const key of ['orion.sourcecontrol', 'orion.githubMirrorUrl', 'orion.githubMirrorDelivery']) {
          await execFileAsync('git', ['-C', gitRoot, 'config', '--local', '--unset-all', key]).catch(() => {});
        }
      }
      if (localRefsChanged) {
        if (currentPreservation && (await getCurrentGitBranch(gitRoot)) === currentPreservation.preserved) {
          await execFileAsync('git', ['-C', gitRoot, 'branch', '-m', current]).catch(() => {});
        }
        for (const entry of branchPreservations) {
          await execFileAsync('git', ['-C', gitRoot, 'update-ref', `refs/heads/${entry.original}`, entry.localOid]).catch(() => {});
          await execFileAsync('git', ['-C', gitRoot, 'update-ref', '-d', `refs/heads/${entry.preserved}`]).catch(() => {});
        }
        for (const entry of tagPreservations) {
          await execFileAsync('git', ['-C', gitRoot, 'update-ref', `refs/tags/${entry.original}`, entry.localOid]).catch(() => {});
          await execFileAsync('git', ['-C', gitRoot, 'update-ref', '-d', `refs/tags/${entry.preserved}`]).catch(() => {});
        }
      }
      await restoreCloudRepoLink(gitRoot, provisioned.previousLink);
      throw error;
    } finally {
      await clearGithubImportTagRefs(gitRoot);
    }

    let mirror = null;
    let mirrorConfigurationWarning = null;
    try {
      const configured = await cloudGitApiRequest(
        `/api/git/repos/${encodeURIComponent(provisioned.repo.id)}/github-mirror`,
        {
          method: 'PUT',
          body: {
            githubOwner: state.origin.owner,
            githubName: state.origin.repo,
            githubUrl: state.originUrl,
          },
        }
      );
      mirror = mirrorFromCloudResponse(configured);
      await persistGithubMirrorDelivery(gitRoot, mirror);
    } catch (error) {
      if (error?.status === 404) {
        await persistGithubMirrorDelivery(gitRoot, null);
      } else {
        mirrorConfigurationWarning =
          'Continuous GitHub mirroring could not be confirmed; Desktop will not mirror until Cloud status recovers.';
      }
    }

    let durangoTomlWarning = null;
    try {
      const activeBranch = currentPreservation?.preserved ?? current;
      const ensured = await ensureDurangoTomlCommitted(gitRoot, {
        authorName: session?.user?.name,
        authorEmail: session?.user?.email,
      });
      if (ensured.committed) {
        const pushed = await pushOrionSourceControl({
          gitRoot,
          branch: activeBranch,
          token: session.token,
        });
        if (pushed.mirrorWarning) durangoTomlWarning = pushed.mirrorWarning;
      }
    } catch (error) {
      durangoTomlWarning = `Added durango.toml locally, but could not push it to Durango Source: ${cloudErrorMessage(error)}`;
    }

    const preservedNames = [
      ...branchPreservations.map((entry) => entry.preserved),
      ...tagPreservations.map((entry) => `tag ${entry.preserved}`),
    ];
    const preservationMessage = preservedNames.length > 0
      ? `Differing local refs were preserved in Durango Cloud as ${preservedNames.join(', ')}.`
      : null;
    const warnings = [preservationMessage, mirrorConfigurationWarning, durangoTomlWarning].filter(Boolean);
    return {
      ok: true,
      createdRepository: provisioned.created,
      repo: provisioned.repo,
      originUrl: cloneUrl,
      githubMirrorUrl: state.originUrl,
      mirror,
      ...(warnings.length > 0 ? { mirrorWarning: warnings.join(' ') } : {}),
    };
  };

  ipcMain.handle('git:changeSourceControlToOrion', async (_event, input) => {
    try {
      const projectPath = input?.projectPath;
      if (!projectPath) return { ok: false, error: 'Missing project path.' };
      const session = await readRepositorySession();
      if (!session?.token) {
        return { ok: false, needsAuth: true, error: 'Sign in to your Durango account first.' };
      }

      const initialSource = await inspectSourceControl(projectPath);
      if (initialSource.origin.kind === 'github') {
        return await convertGithubSourceControl({ projectPath, state: initialSource, session });
      }

      const trustedOrionHosts = [];
      let createdRepository = false;
      const switched = await switchSourceControlToOrion({
        projectPath,
        orionHosts: trustedOrionHosts,
        provisionRepo: async ({ name, defaultBranch, gitRoot }) => {
          await ensureInitialSourceControlCommit(gitRoot, session);
          await ensureDurangoTomlCommitted(gitRoot, {
            authorName: session?.user?.name,
            authorEmail: session?.user?.email,
          });
          let link = await getCloudRepoLink(gitRoot);
          let repo = null;

          if (link?.repoId) {
            const pushed = await pushRepo({
              gitRoot,
              repoId: link.repoId,
              baseUrl: getDurangoWebUrl(),
              token: session.token,
            });
            if (!pushed.ok) throw new Error(pushed.error || 'Could not seed the Durango Cloud repository.');
            repo = pushed.repo ?? { id: link.repoId, name: link.repoName ?? name, defaultBranch };
          } else {
            try {
              const published = await publishRepo({
                gitRoot,
                name,
                baseUrl: getDurangoWebUrl(),
                token: session.token,
              });
              if (!published.ok) throw new Error(published.error || 'Could not seed the Durango Cloud repository.');
              repo = published.repo;
              createdRepository = true;
            } catch (error) {
              if (error?.status !== 409) throw error;
              repo = await findOwnedCloudRepo({
                baseUrl: getDurangoWebUrl(),
                token: session.token,
                name,
              });
              if (!repo) throw error;
              await setCloudRepoLink(gitRoot, { repoId: repo.id, repoName: repo.name });
              const pushed = await pushRepo({
                gitRoot,
                repoId: repo.id,
                baseUrl: getDurangoWebUrl(),
                token: session.token,
              });
              if (!pushed.ok) throw new Error(pushed.error || 'Could not update the Durango Cloud repository.');
            }
          }

          const connection = await getCloudGitConnection({
            baseUrl: getDurangoWebUrl(),
            token: session.token,
          });
          const gitHttpUrl = String(connection?.gitHttpUrl ?? '').replace(/\/+$/, '');
          const parsed = new URL(gitHttpUrl);
          trustedOrionHosts.push(parsed.hostname);
          return { repo, cloneUrl: `${gitHttpUrl}/r/${encodeURIComponent(repo.id)}.git` };
        },
      });

      await runVerifiedOrionGit({
        gitRoot: switched.gitRoot,
        token: session.token,
        args: ['push', 'origin', '--tags'],
      });
      const pushed = await pushOrionSourceControl({
        gitRoot: switched.gitRoot,
        token: session.token,
      });
      return {
        ok: true,
        createdRepository,
        repo: switched.repo,
        originUrl: switched.originUrl,
        githubMirrorUrl: switched.githubUrl,
        mirror: pushed.mirror ?? null,
        ...(pushed.mirrorWarning ? { mirrorWarning: pushed.mirrorWarning } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        ...(error?.needsAuth || error?.status === 401 ? { needsAuth: true } : {}),
        error: cloudErrorMessage(error),
      };
    }
  });

  ipcMain.handle('git:authorizeGithubMirror', async (_event, projectPath) => {
    try {
      if (!projectPath) return { ok: false, error: 'Missing project path.' };
      const session = await readRepositorySession();
      if (!session?.token) {
        return { ok: false, needsAuth: true, error: 'Sign in to your Durango account first.' };
      }
      const gitRoot = await getGitRoot(projectPath);
      const [link, state] = await Promise.all([
        getCloudRepoLink(gitRoot),
        getGitStateForPath(gitRoot),
      ]);
      if (!link?.repoId || !state.githubMirrorUrl) {
        return { ok: false, error: 'This repository does not have a preserved GitHub mirror.' };
      }
      await verifyOrionGitRemote({ gitRoot, token: session.token });
      const configured = await cloudGitApiRequest(
        `/api/git/repos/${encodeURIComponent(link.repoId)}/github-mirror`,
        { method: 'PUT', body: { githubUrl: state.githubMirrorUrl } }
      );
      return { ok: true, mirror: mirrorFromCloudResponse(configured) };
    } catch (error) {
      return {
        ok: false,
        ...(error?.needsAuth || error?.status === 401 ? { needsAuth: true } : {}),
        error: cloudErrorMessage(error),
      };
    }
  });

  ipcMain.handle('cloud:getState', async (_event, projectPath) => {
    try {
      if (!projectPath) return { ok: false, error: 'Missing project path.' };
      const session = await readRepositorySession();
      if (!session?.token) {
        return { ok: true, authenticated: false, linked: false };
      }
      const gitRoot = await getGitRoot(projectPath);
      const state = await getCloudState({
        gitRoot,
        baseUrl: getDurangoWebUrl(),
        token: session.token,
      });
      return {
        ok: true,
        authenticated: true,
        ...state,
        webUrl: state.linked ? cloudRepoWebUrl(state.repoId) : null,
      };
    } catch (error) {
      if (error?.needsAuth || error?.status === 401) {
        return { ok: true, authenticated: false, linked: false };
      }
      return { ok: false, error: cloudErrorMessage(error) };
    }
  });

  ipcMain.handle('cloud:publish', async (_event, input) => {
    try {
      const projectPath = input?.projectPath;
      if (!projectPath) return { ok: false, error: 'Missing project path.' };
      const session = await readRepositorySession();
      if (!session?.token) {
        return { ok: false, error: 'Sign in to your Durango account to publish.', needsAuth: true };
      }

      const consent = input.handoverSync;
      const changed = { ok: false, error: 'The repository changed. Try again.' };
      // Bind any initialization and upload to the folder shown in the modal.
      if (consent?.initialCommit && await fs.realpath(projectPath) === consent.root) {
        await ensureGitRepository(consent.root);
      }
      const gitRoot = await getGitRoot(projectPath);
      if (consent && gitRoot !== consent.root) return changed;
      const existing = await getCloudRepoLink(gitRoot);
      if (consent && existing) return changed;
      if (consent?.initialCommit) await ensureInitialSourceControlCommit(gitRoot, session);
      await ensureDurangoTomlCommitted(gitRoot, {
        authorName: session?.user?.name,
        authorEmail: session?.user?.email,
      });
      if (existing) {
        // Already linked — publishing again just means updating the cloud copy.
        try {
          const result = await pushRepo({
            gitRoot,
            repoId: existing.repoId,
            baseUrl: getDurangoWebUrl(),
            token: session.token,
          });
          return { ...result, alreadyLinked: true, webUrl: cloudRepoWebUrl(existing.repoId) };
        } catch (error) {
          if (error?.status !== 404) throw error;
          // The cloud repo is gone — drop the stale link and publish fresh.
          await clearCloudRepoLink(gitRoot);
        }
      }

      const name = sanitizeCloudRepoName(input?.name || path.basename(gitRoot));
      if (!name) return { ok: false, error: 'Invalid repository name.' };

      const result = await publishRepo({
        gitRoot,
        name,
        baseUrl: getDurangoWebUrl(),
        token: session.token,
      });
      return { ...result, webUrl: result.repo ? cloudRepoWebUrl(result.repo.id) : null };
    } catch (error) {
      return { ok: false, error: cloudErrorMessage(error) };
    }
  });

  ipcMain.handle('cloud:pull', async (_event, projectPath) => {
    try {
      if (!projectPath) return { ok: false, error: 'Missing project path.' };
      const session = await readRepositorySession();
      if (!session?.token) {
        return { ok: false, error: 'Sign in to your Durango account first.', needsAuth: true };
      }
      const gitRoot = await getGitRoot(projectPath);
      const link = await getCloudRepoLink(gitRoot);
      if (!link) return { ok: false, error: 'This repository is not linked to Durango Cloud yet.' };

      const pulled = await pullRepo({
        gitRoot,
        repoId: link.repoId,
        baseUrl: getDurangoWebUrl(),
        token: session.token,
      });
      const sourceState = await getGitStateForPath(gitRoot);
      if (
        pulled.ok &&
        sourceState.sourceProvider === 'orion' &&
        sourceState.currentBranch &&
        ['fast-forwarded', 'checked-out', 'up-to-date'].includes(pulled.merge?.status)
      ) {
        const mirrored = await pushOrionSourceControl({
          gitRoot,
          branch: sourceState.currentBranch,
          token: session.token,
        });
        if (mirrored.mirrorWarning) pulled.mirrorWarning = mirrored.mirrorWarning;
      }
      return pulled;
    } catch (error) {
      return { ok: false, error: cloudErrorMessage(error) };
    }
  });

  // --- Orion Cloud deploys ------------------------------------------------------

  const cloudAppFileExists = async (gitRoot, name) => {
    try {
      await fs.access(path.join(gitRoot, name));
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Can Railway's Railpack build this repo straight from its root, or does it
   * need someone to figure it out? "Simple" is the direct-deploy path; anything
   * else gets handed to the deployment agent with these reasons as context.
   */
  const cloudDeployPrecheck = async (gitRoot) => {
    const reasons = [];

    // A direct deploy can only push commits. If the working tree is dirty,
    // handing the deploy to the agent prevents a successful rebuild of stale
    // HEAD while the user's latest files remain local and uncommitted.
    const statusEntries = await readGitStatusEntries(gitRoot);
    if (statusEntries.length > 0) {
      reasons.push('uncommitted working tree changes');
    }

    // Explicit build config wins: whoever wrote it already answered the question.
    for (const name of ['railway.json', 'railway.toml', 'railpack.json']) {
      if (reasons.length === 0 && (await cloudAppFileExists(gitRoot, name))) {
        return { simple: true, reasons: [`${name} pins the build configuration`] };
      }
    }

    for (const name of ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']) {
      if (await cloudAppFileExists(gitRoot, name)) reasons.push(`${name} present (multi-service app)`);
    }
    if (await cloudAppFileExists(gitRoot, 'pnpm-workspace.yaml')) reasons.push('pnpm workspaces monorepo');
    if (await cloudAppFileExists(gitRoot, 'lerna.json')) reasons.push('Lerna monorepo');

    let packageJson = null;
    let packageJsonUnreadable = false;
    try {
      packageJson = JSON.parse(await fs.readFile(path.join(gitRoot, 'package.json'), 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') packageJsonUnreadable = true;
    }

    if (packageJsonUnreadable) {
      reasons.push('package.json could not be parsed');
    } else if (packageJson) {
      if (packageJson.workspaces) reasons.push('npm workspaces monorepo');
    } else if (!(await cloudAppFileExists(gitRoot, 'Dockerfile'))) {
      reasons.push('no package.json or Dockerfile at the repository root');
    }

    return { simple: reasons.length === 0, reasons };
  };

  ipcMain.handle('cloud:deployPrecheck', async (_event, projectPath) => {
    try {
      if (!projectPath) return { ok: false, error: 'Missing project path.' };
      const gitRoot = await getGitRoot(projectPath);
      return { ok: true, ...(await cloudDeployPrecheck(gitRoot)) };
    } catch (error) {
      return { ok: false, error: cloudErrorMessage(error) };
    }
  });

  ipcMain.handle('cloud:deploy', async (_event, projectPath) => {
    try {
      if (!projectPath) return { ok: false, error: 'Missing project path.' };
      const session = await readRepositorySession();
      if (!session?.token) {
        return { ok: false, error: 'Sign in to your Durango account first.', needsAuth: true };
      }
      const gitRoot = await getGitRoot(projectPath);
      const link = await getCloudRepoLink(gitRoot);
      if (!link) {
        return {
          ok: false,
          error: 'Publish this project to Durango Cloud first.',
          needsPublish: true,
        };
      }

      // The server builds whatever HEAD it has, so push before deploying. A
      // converted repository uses its real Orion origin (and downstream GitHub
      // mirror); legacy Cloud-linked repos retain the JSON pack-upload path.
      const sourceState = await getGitStateForPath(gitRoot);
      if (sourceState.sourceProvider === 'orion' && !sourceState.currentBranch) {
        return { ok: false, error: 'Cannot deploy from a detached HEAD.' };
      }
      const pushed = sourceState.sourceProvider === 'orion'
        ? await pushBranchToSourceControl(gitRoot, sourceState.currentBranch)
        : await pushRepo({
            gitRoot,
            repoId: link.repoId,
            baseUrl: getDurangoWebUrl(),
            token: session.token,
          });
      if (!pushed.ok) return pushed;

      const app = await deployApp({
        repoId: link.repoId,
        baseUrl: getDurangoWebUrl(),
        token: session.token,
      });
      return { ok: true, app };
    } catch (error) {
      if (error?.status === 402) {
        // Free plan's one-app limit. The server's message is the user-facing
        // copy; the flags let the renderer offer the upgrade path.
        return {
          ok: false,
          error: error?.data?.error ?? 'Your plan does not allow another Durango Cloud app.',
          limitReached: Boolean(error?.data?.limitReached),
          upgradeRequired: Boolean(error?.data?.upgradeRequired),
          appLimit: error?.data?.appLimit ?? null,
        };
      }
      return {
        ok: false,
        error: cloudErrorMessage(error),
        ...(error?.status === 401 ? { needsAuth: true } : {}),
      };
    }
  });

  ipcMain.handle('cloud:getAppState', async (_event, projectPath) => {
    try {
      if (!projectPath) return { ok: false, error: 'Missing project path.' };
      const session = await readRepositorySession();
      if (!session?.token) {
        return { ok: false, error: 'Sign in to your Durango account first.', needsAuth: true };
      }
      const gitRoot = await getGitRoot(projectPath);
      const link = await getCloudRepoLink(gitRoot);
      if (!link) return { ok: true, app: null };

      return {
        ok: true,
        app: await getAppState({
          repoId: link.repoId,
          baseUrl: getDurangoWebUrl(),
          token: session.token,
        }),
      };
    } catch (error) {
      return { ok: false, error: cloudErrorMessage(error) };
    }
  });

  ipcMain.handle('cloud:openAppInBrowser', async (_event, projectPath) => {
    try {
      if (!projectPath) return { ok: false, error: 'Missing project path.' };
      const session = await readRepositorySession();
      if (!session?.token) {
        return { ok: false, error: 'Sign in to your Durango account first.', needsAuth: true };
      }
      const gitRoot = await getGitRoot(projectPath);
      const link = await getCloudRepoLink(gitRoot);
      if (!link) return { ok: false, error: 'This repository is not linked to Durango Cloud yet.' };

      const app = await getAppState({
        repoId: link.repoId,
        baseUrl: getDurangoWebUrl(),
        token: session.token,
      });
      if (!app?.url) return { ok: false, error: 'This project has no deployed app yet.' };
      const safeUrl = externalWebUrl(app.url);
      if (!safeUrl || !safeUrl.startsWith('https://')) return { ok: false, error: 'Only https URLs can be opened.' };
      await shell.openExternal(safeUrl);
      return { ok: true, app };
    } catch (error) {
      return { ok: false, error: cloudErrorMessage(error) };
    }
  });


  return {
    cloudErrorMessage,
    pushOrionSourceControl,
  };
}
