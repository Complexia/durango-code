import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_SNAPSHOT } from './policy.js';
import { captureFleetAgentPatch } from './snapshot.js';
import { digest } from './storage.js';

const result = size => ({
  status: 'succeeded', exitCode: 0,
  outputs: size ? [{ path: 'changes.patch', size }] : [],
});

async function readArtifact(file, max) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw new Error('Invalid Fleet agent artifact.');
  return fs.readFile(file);
}

async function published(dir, tree) {
  const stat = await fs.lstat(dir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return null;
  if (!stat.isDirectory()) throw new Error('Invalid Fleet agent receipt.');
  const receipt = JSON.parse(await readArtifact(path.join(dir, 'state.json'), 4096));
  const patch = receipt.outputs?.length ? await readArtifact(path.join(dir, 'output-0'), MAX_SNAPSHOT) : Buffer.alloc(0);
  const state = result(patch.length);
  if (receipt.originalTreeOid !== tree || receipt.status !== state.status || receipt.exitCode !== state.exitCode ||
      !Number.isSafeInteger(receipt.startedAt) || receipt.patchDigest !== digest(patch) ||
      JSON.stringify(receipt.outputs) !== JSON.stringify(state.outputs)) {
    throw new Error('Invalid Fleet agent patch receipt.');
  }
  return state;
}

// Publish bytes and receipt together. A retry after restart must serve the
// same artifact even if a later turn has already edited this workspace.
export async function saveAgentPatch(dir, workspace, originalTreeOid, startedAt) {
  const target = path.join(dir, 'process');
  const prior = await published(target, originalTreeOid);
  if (prior) return prior;
  if (!(await fs.lstat(workspace)).isDirectory() || path.dirname(await fs.realpath(workspace)) !== await fs.realpath(dir)) {
    throw new Error('Expected the agent workspace in its Fleet job directory.');
  }
  const patch = await captureFleetAgentPatch(workspace, originalTreeOid);
  const state = result(patch.length);
  const tmp = await fs.mkdtemp(path.join(dir, '.patch-'));
  try {
    const options = { mode: 0o600, flag: 'wx' };
    if (patch.length) await fs.writeFile(path.join(tmp, 'output-0'), patch, options);
    await fs.writeFile(path.join(tmp, 'state.json'), JSON.stringify({
      ...state, startedAt: Number.isSafeInteger(startedAt) ? startedAt : Date.now(), finishedAt: Date.now(),
      originalTreeOid, patchDigest: digest(patch),
    }), options);
    try {
      await fs.rename(tmp, target);
    } catch (error) {
      const winner = await published(target, originalTreeOid);
      if (winner) return winner;
      throw error;
    }
    return state;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}
