import { runBundledCli } from './bundled-cli.js';
import { readDirectCliCredentials, resolveRepoWebPageUrl, validChangeId } from './durango-workspaces.js';
import { sourceCheckout, sourceRequest } from './source-branches.js';
import { isCommitOid, isSourceBranch, sourceCapabilities, targetCliError } from './source-target.js';

const isTip = (oid) => isCommitOid(oid) && oid !== '0'.repeat(40);
const validOperation = (op) => op === 'merge' || op === 'sync';
const isIntegration = (value) =>
  value && validOperation(value.operation) && isSourceBranch(value.source) && isTip(value.sourceOid) &&
  Array.isArray(value.requiredFastTargets) && value.requiredFastTargets.every((name) => typeof name === 'string' && name);

const repoPage = (repoId, { env, fetchImpl = globalThis.fetch }) => {
  const creds = readDirectCliCredentials(env);
  if (!creds) throw new Error('Sign in to Durango Code to use Source branches.');
  return resolveRepoWebPageUrl({ ...creds, repoId, fetchImpl });
};

// r<seq> is local to one branch. Always include branch on web links, even
// for the current default, so they continue to open the same revision.
const changeEntry = (item, branch, page, departing = false) => {
  if (!validChangeId(item?.changeId) || item.branch !== branch || !isTip(item.commitOid) ||
      (item.integration != null && !isIntegration(item.integration))) {
    throw new Error('Source returned an invalid change or a different branch. Refresh this view.');
  }
  const { status, title, commitOid, integration } = item;
  const changeId = validChangeId(item.changeId);
  const checks = (item.checks ?? []).filter((check) =>
    check.kind === 'fast' && check.oid === commitOid && (!check.changeId || check.changeId === changeId)
  );
  return {
    id: changeId, status, title, oid: commitOid, integration, departing,
    passed: checks.filter((check) => check.status === 'passed').map((check) => check.target),
    failed: checks.filter((check) => check.status === 'failed').map((check) => check.target),
    rejection: item.rejection?.message,
    url: `${page}/changes/${encodeURIComponent(changeId)}?branch=${encodeURIComponent(branch)}`,
  };
};

export const sourceActivity = async ({ projectPath, repoId, branch, view, cursor }, options = {}) => {
  if (!repoId || !isSourceBranch(branch) || !['changes', 'queue', 'history'].includes(view)) {
    throw new Error('Choose a branch to view.');
  }
  await sourceCheckout(projectPath, repoId);
  const params = new URLSearchParams({ branch });
  if (view !== 'queue') params.set('limit', '25');
  if (view === 'changes') params.set('kind', 'change');
  if (cursor && view !== 'queue') params.set(view === 'history' ? 'before' : 'cursor', String(cursor));
  const route = view === 'history' ? 'commits' : view === 'queue' ? 'train' : 'changes';
  const [data, page] = await Promise.all([
    sourceRequest(repoId, `${route}?${params}`, null, options),
    repoPage(repoId, options),
  ]);
  if (view === 'history' && Array.isArray(data.commits)) {
    const entries = data.commits.map((commit) => {
      if (commit.branch !== branch || !Number.isSafeInteger(commit.seq) || commit.seq < 1 || !isTip(commit.oid)) {
        throw new Error('Source returned an invalid commit or a different branch. Refresh this view.');
      }
      return {
        id: `r${commit.seq}`, title: commit.title, oid: commit.oid, status: 'landed', landedAt: commit.landedAt,
        url: `${page}/commit/r${commit.seq}?branch=${encodeURIComponent(branch)}`,
      };
    });
    return { ok: true, entries, next: data.nextBefore };
  }
  if (view === 'changes' && Array.isArray(data.changes)) {
    return { ok: true, entries: data.changes.map((item) => changeEntry(item, branch, page)), next: data.nextCursor };
  }
  if (view === 'queue' && data.train && Array.isArray(data.queued) && Array.isArray(data.departure)) {
    // A legacy train endpoint ignores ?branch and omits the branch from
    // its response. Even an empty queue needs a confirmed destination.
    const returned = data.branch === undefined
      ? (await sourceRequest(repoId, 'branches', null, options)).defaultBranch
      : data.branch;
    if (returned !== branch || typeof data.train.active !== 'boolean' ||
        (data.train.active && (typeof data.train.phase !== 'string' || !data.train.phase.trim()))) {
      throw new Error('Source returned an invalid train or a different branch. Refresh this view.');
    }
    // Departing changes can also appear in the queue until the train lands.
    const entries = data.departure.map((item) => changeEntry(item, branch, page, true));
    const departing = new Set(entries.map((entry) => entry.id));
    for (const item of data.queued) {
      const entry = changeEntry(item, branch, page);
      if (!departing.has(entry.id)) entries.push(entry);
    }
    return { ok: true, entries, phase: data.train.active ? data.train.phase : 'idle' };
  }
  throw new Error('Could not read branch activity from Source.');
};

const checkPair = async ({ projectPath, repoId, source, target }) => {
  if (!repoId || !isSourceBranch(source) || !isSourceBranch(target) || source === target) {
    throw new Error('Choose two different Source branches.');
  }
  return sourceCheckout(projectPath, repoId);
};

export const compareSourceBranches = async (input, options) => {
  await checkPair(input);
  const { repoId, source, target } = input;
  const result = await sourceRequest(repoId, `branches/compare?${new URLSearchParams({ source, target })}`, null, options);
  if (result.source?.name !== source || result.target?.name !== target ||
      !isTip(result.source.oid) || !isTip(result.target.oid) ||
      (result.mergeBaseOid !== null && !isTip(result.mergeBaseOid)) ||
      ![result.ahead, result.behind].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('Source returned a different or incomplete comparison. Refresh the branches.');
  }
  return { ok: true, comparison: result };
};

// The worker validates both displayed heads atomically. Never retry against
// newer heads, queue the proposal, or run code from either branch here.
export const integrateSourceBranches = async (input, options = {}) => {
  const { gitRoot } = await checkPair(input);
  const { repoId, source, target, expectedSourceOid, expectedTargetOid, operation, title, description, publicDescription = '' } = input;
  if (!validOperation(operation) || !isTip(expectedSourceOid) || !isTip(expectedTargetOid) ||
      ![title, description, publicDescription].every((s) => typeof s === 'string' && !s.includes('\0')) ||
      !title.trim() || !description.trim()) {
    throw new Error('Compare the branches and provide a title and description.');
  }
  const capabilities = await sourceCapabilities(options.cliRunner ?? runBundledCli, { cwd: gitRoot, env: options.env });
  if (capabilities.branchIntegrations !== true) throw new Error(targetCliError);
  const { change } = await sourceRequest(repoId, 'branches/integrate', {
    source, target, operation, expectedSourceOid, expectedTargetOid, title: title.trim(), description: description.trim(),
    ...(publicDescription.trim() ? { publicDescription: publicDescription.trim() } : {}),
  }, options);
  if (!validChangeId(change?.changeId) || change.status !== 'open' || change.kind !== 'change' || !isTip(change.commitOid) ||
      change.branch !== target || change.baseOid !== expectedTargetOid || !isIntegration(change.integration) ||
      change.integration.operation !== operation || change.integration.source !== source ||
      change.integration.sourceOid !== expectedSourceOid) {
    throw new Error('Could not verify the proposed change. Check Source before retrying.');
  }
  return { ok: true, entry: changeEntry(change, target, await repoPage(repoId, options)) };
};
