import { bundledCliError, runBundledCli } from './bundled-cli.js';
import {
  inspectDurangoWorkspaceProject,
  lookupWorkspaceDestination,
  readDirectCliCredentials,
  resolveCloudRepoId,
  sourceDefaultBranch,
} from './durango-workspaces.js';
import { checkedTarget, isCommitOid, isSourceBranch, sourceCapabilities, targetCliError } from './source-target.js';

// Resolve at the checkout on every write. A saved project path can since have
// been linked to another repository or replaced by another clone.
export const sourceCheckout = async (projectPath, expectedRepoId) => {
  const { gitRoot, eligible, reason } = await inspectDurangoWorkspaceProject(projectPath);
  if (!gitRoot || (!eligible && reason !== 'worktree' && reason !== 'no-config')) {
    throw new Error('Choose a local Durango Source checkout.');
  }
  const repoId = await resolveCloudRepoId({ workspacePath: gitRoot, bypassCache: true });
  if (!repoId || !/^[a-zA-Z0-9_-]+$/.test(repoId)) throw new Error('Link this checkout to Durango Source first.');
  if (expectedRepoId !== undefined && repoId !== expectedRepoId) {
    throw new Error('The checkout changed. Reopen the branch picker.');
  }
  return { gitRoot, repoId, eligible };
};

export const inspectSourceCheckout = async ({ projectPath, expectedRepoId, expectedBranch, createdAt }) => {
  const checkout = await sourceCheckout(projectPath, expectedRepoId);
  if (expectedBranch !== undefined) {
    const { entry, targetBranch } = lookupWorkspaceDestination(checkout.gitRoot);
    if (!entry || entry.createdAt !== createdAt || targetBranch !== expectedBranch || entry.targetBranch !== expectedBranch) {
      throw new Error('The workspace or its Source target changed. Check the workspace before continuing.');
    }
    if ((await sourceCapabilities(runBundledCli, { cwd: checkout.gitRoot })).targetBranch !== true) {
      throw new Error(targetCliError);
    }
  }
  return { ok: true, ...checkout };
};

export const sourceRequest = async (repoId, route, body, { env, fetchImpl = globalThis.fetch } = {}) => {
  const creds = readDirectCliCredentials(env);
  if (!creds) throw new Error('Sign in to Durango Code to use Source branches.');
  const response = await fetchImpl(`${creds.origin}/api/repos/${encodeURIComponent(repoId)}/${route}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${creds.token}`,
      accept: 'application/json',
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(route.startsWith('train?') ? { 'X-Durango-Train-Integrations': '1' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(body ? 125_000 : 15_000),
  }).catch((error) => {
    if (body) throw new Error('Could not confirm the request. Refresh Source before trying again.');
    throw error;
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const message = typeof data?.error === 'string' ? data.error : `Durango Source request failed (${response.status}).`;
    const conflicts = Array.isArray(data?.conflictFiles) ? data.conflictFiles.slice(0, 8).join(', ') : '';
    if (body && data?.code !== 'branch_operations_unavailable' && (response.status >= 500 || !data)) {
      throw new Error(`${message} Check Source before retrying. The request may still finish.`);
    }
    throw Object.assign(new Error(conflicts ? `${message} Conflicting files include ${conflicts}.` : message), {
      status: response.status,
    });
  }
  return data;
};

export const sourceBranches = async ({ projectPath, repoId: expectedRepoId, forWorkspace }, options = {}) => {
  const { gitRoot, repoId, eligible } = await sourceCheckout(projectPath, expectedRepoId);
  const [data, capabilities] = await Promise.all([
    sourceRequest(repoId, 'branches', null, options).catch(async (error) => {
      if (!forWorkspace || !eligible || error.status !== 404) throw error;
      // The old repository API also returns tags and secondary heads. Only
      // its verified default is safe for a workspace without branch support.
      const { name, oid, canWrite } = await sourceDefaultBranch(repoId, options);
      return { defaultBranch: name, branches: [{ name, oid }], canWrite };
    }),
    sourceCapabilities(options.cliRunner ?? runBundledCli, { cwd: gitRoot, env: options.env }),
  ]);
  if (!isSourceBranch(data.defaultBranch) || !Array.isArray(data.branches)) {
    throw new Error('This server does not support Source branch targets.');
  }
  const { targetBranch, local } = lookupWorkspaceDestination(gitRoot);
  const writable = data.canWrite !== false && data.branchOperations === true;
  const canTarget = writable && capabilities.targetBranch === true;
  const defaultOnly = Boolean(forWorkspace && eligible && data.canWrite !== false && !canTarget);
  const writeNotice = data.canWrite === false ? 'This repository is read-only.'
    : !writable ? 'Source branch writes are unavailable on this server.'
      : capabilities.targetBranch !== true || capabilities.branchIntegrations !== true ? targetCliError : undefined;
  return {
    ok: true, repoId, gitRoot, eligible,
    defaultBranch: data.defaultBranch,
    branches: data.branches.filter((ref) => isSourceBranch(ref?.name) && isCommitOid(ref.oid) &&
      (!defaultOnly || ref.name === data.defaultBranch)),
    targetBranch,
    changeId: local?.changeId || undefined,
    writeNotice,
    defaultOnly,
    canTarget,
    canIntegrate: writable && capabilities.branchIntegrations === true,
    canCheckout: capabilities.targetBranch === true,
  };
};

export const verifyPendingSourceTarget = async (projectPath, { branch, repoId }, options) => {
  const refs = await sourceBranches({ projectPath, repoId }, options);
  if (!refs.canCheckout) throw new Error(targetCliError);
  if (!refs.eligible || !refs.branches.some((item) => item.name === branch)) {
    throw new Error('The destination needs a workspace-enabled checkout with the selected Source branch.');
  }
};

export const createSourceBranch = async ({ projectPath, repoId, name, from, expectedFromOid }, options) => {
  if (!repoId || !isSourceBranch(name) || Buffer.byteLength(name) > 1024 ||
      name.split('/').some((part) => Buffer.byteLength(part) > 255) || !isSourceBranch(from) || !isCommitOid(expectedFromOid)) {
    throw new Error('Choose a branch and enter a valid short branch name.');
  }
  const { gitRoot } = await sourceCheckout(projectPath, repoId);
  const capabilities = await sourceCapabilities(options?.cliRunner ?? runBundledCli, { cwd: gitRoot, env: options?.env });
  if (capabilities.targetBranch !== true) throw new Error(targetCliError);
  const { branch } = await sourceRequest(repoId, 'branches', { name, from, expectedFromOid }, options);
  if (branch?.name !== name || branch.oid !== expectedFromOid) {
    throw new Error('Could not verify the created branch. Refresh before trying again.');
  }
  return { ok: true, branch };
};

const creating = new Set();

// Run the same fast checks the CLI uses, including the repository's public
// description requirements. Opening a review from this form never queues it.
export const createSourceChange = async (
  { projectPath, repoId, targetBranch, title, description, publicDescription = '' },
  { cliRunner = runBundledCli, env } = {}
) => {
  if (!repoId || !isSourceBranch(targetBranch) || ![title, description, publicDescription].every(
    (value) => typeof value === 'string' && !value.includes('\0')
  ) || !title.trim() || !description.trim()) throw new Error('Choose a target and enter a title and description.');
  const { gitRoot } = await sourceCheckout(projectPath, repoId);
  if (creating.has(gitRoot)) throw new Error('A change is already being created here.');
  creating.add(gitRoot);
  try {
    if ((await sourceCapabilities(cliRunner, { cwd: gitRoot, env })).targetBranch !== true) {
      throw new Error(targetCliError);
    }
    const { targetBranch: pinned, local } = lookupWorkspaceDestination(gitRoot);
    checkedTarget(pinned, targetBranch);
    if (local?.changeId) throw new Error(`This checkout already holds ${local.changeId}.`);
    const result = await cliRunner([
      'change', 'create', '--target-branch', targetBranch, '--no-auto-land', '--json',
      `--title=${title.trim()}`, `--description=${description.trim()}`,
      ...(publicDescription.trim() ? [`--public-description=${publicDescription.trim()}`] : []),
    ], { cwd: gitRoot, env, timeout: 3 * 60 * 60_000 });
    if (result.code !== 0 || !result.json?.ok) throw new Error(bundledCliError(result, 'Could not create the change.'));
    const { change, url } = result.json;
    if (!change?.changeId || change.branch !== targetBranch || result.json.repoId !== repoId) {
      throw new Error('Could not verify the change target. Check Durango Source before retrying.');
    }
    return { ok: true, changeId: change.changeId, branch: change.branch, url };
  } finally {
    creating.delete(gitRoot);
  }
};
