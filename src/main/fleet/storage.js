import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { JOB_ID } from './policy.js';

export const digest = value => createHash('sha256').update(value).digest('hex');

export async function privateDir(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export async function writePrivate(file, value) {
  const tmp = file + '.' + randomUUID();
  try {
    await fs.writeFile(tmp, value, { mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

export const save = (file, value) => writePrivate(file, JSON.stringify(value));
export const load = async file => JSON.parse(await fs.readFile(file, 'utf8'));

// Only read directories that could have been created by us. Never reissue a
// job based on a missing or unreadable receipt.
export async function readJobs(directory) {
  const entries = await fs.readdir(await privateDir(directory), { withFileTypes: true });
  const jobs = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory() || !JOB_ID.test(entry.name)) continue;
    const job = await load(path.join(directory, entry.name, 'job.json')).catch(() => null);
    if (job && job.id === entry.name) jobs.set(job.id, job);
  }
  return jobs;
}

export function serialize() {
  let queue = Promise.resolve();
  return fn => {
    const promise = queue.then(fn);
    queue = promise.catch(() => {});
    return promise;
  };
}

export async function checkedCwd(root, relative) {
  const dir = path.resolve(root, relative);
  if ((dir !== root && !dir.startsWith(root + path.sep)) ||
      await fs.realpath(dir) !== dir || !(await fs.stat(dir)).isDirectory()) {
    throw new Error('The working directory must be inside the snapshot.');
  }
  return dir;
}

export async function gitRootAndRepo(input) {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const read = async args => (await promisify(execFile)('git', args, {
    cwd: input, timeout: 10_000, windowsHide: true, maxBuffer: 32768,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  })).stdout.trim();
  const root = await fs.realpath(await read(['rev-parse', '--show-toplevel']));
  const repoId = await read(['config', '--local', '--get', 'orion.cloudrepoid']).catch(() => '');
  // Compare the remote privately for Git projects not using Source. Never send
  // an origin URL, which may contain credentials, in a job or capacity report.
  const origin = await read(['remote', 'get-url', 'origin']).catch(() => '');
  const clean = origin.replace(/^([a-z]+:\/\/)[^/]*@/i, '$1').replace(/[?#].*$/, '').replace(/\.git$/, '');
  return { root, repoId, key: repoId ? digest('source:' + repoId) : clean ? digest('origin:' + clean) : null };
}
